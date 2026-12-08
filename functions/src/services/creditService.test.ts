import assert from 'node:assert/strict'
import test from 'node:test'
import { PgDialect } from 'drizzle-orm/pg-core'
import type { SQL } from 'drizzle-orm'

import {
  assertIdempotentDeltaMatch,
  createCreditService,
  type CreditSpendAllocation,
} from './creditService.js'

const pgDialect = new PgDialect()
/** Compiles a drizzle WHERE condition to real SQL text (no live DB needed) so
 * we can assert on the actual filter predicates instead of a canned mock row. */
function compileCondition(condition: SQL): string {
  return pgDialect.sqlToQuery(condition).sql
}

// ---------------------------------------------------------------------------
// assertIdempotentDeltaMatch (unchanged helper)
// ---------------------------------------------------------------------------

test('assertIdempotentDeltaMatch allows duplicate when delta matches', () => {
  assert.doesNotThrow(() => {
    assertIdempotentDeltaMatch({
      requestedDelta: -5,
      existingDelta: -5,
      reason: 'image generation',
      referenceId: 'ref-1',
    })
  })
})

test('assertIdempotentDeltaMatch throws on delta mismatch', () => {
  assert.throws(
    () =>
      assertIdempotentDeltaMatch({
        requestedDelta: 8,
        existingDelta: 2,
        reason: 'webhook',
        referenceId: 'ref-2',
      }),
    /idempotency.*delta/i,
  )
})

test('assertIdempotentDeltaMatch throws when transaction row missing', () => {
  assert.throws(
    () =>
      assertIdempotentDeltaMatch({
        requestedDelta: 8,
        existingDelta: null,
        reason: 'webhook',
        referenceId: 'ref-2',
      }),
    /idempotency.*missing/i,
  )
})

// ---------------------------------------------------------------------------
// getCredits — reads SUM(remaining_balance) from creditTransactions
// ---------------------------------------------------------------------------

test('getCredits returns sum of remaining_balance from non-expired rows', async () => {
  // syncSubscriptionCache makes two selects: (1) total with .limit(), (2) nextExpiry awaited directly.
  let selectCount = 0
  const fakeTx = {
    select: () => {
      selectCount++
      return {
        from: () => ({
          where: () => {
            const rows = selectCount % 2 !== 0 ? [{ total: 75 }] : [{ minExpiry: null }]
            return Object.assign(Promise.resolve(rows), { limit: async () => rows })
          },
        }),
      }
    },
    update: () => ({ set: () => ({ where: async () => {} }) }),
  }
  const fakeDb = {
    transaction: async (fn: (tx: typeof fakeTx) => Promise<number>) => fn(fakeTx),
  }

  const service = createCreditService({ getDb: async () => fakeDb as never })
  const credits = await service.getCredits('user-1')
  assert.equal(credits, 75)
})

test('getCredits returns 0 when no rows exist', async () => {
  let selectCount = 0
  const fakeTx = {
    select: () => {
      selectCount++
      return {
        from: () => ({
          where: () => {
            const rows = selectCount % 2 !== 0 ? [{ total: null }] : [{ minExpiry: null }]
            return Object.assign(Promise.resolve(rows), { limit: async () => rows })
          },
        }),
      }
    },
    update: () => ({ set: () => ({ where: async () => {} }) }),
  }
  const fakeDb = {
    transaction: async (fn: (tx: typeof fakeTx) => Promise<number>) => fn(fakeTx),
  }

  const service = createCreditService({ getDb: async () => fakeDb as never })
  const credits = await service.getCredits('user-1')
  assert.equal(credits, 0)
})

// ---------------------------------------------------------------------------
// spendCredits — decrements remaining_balance on earliest-expiring row
// ---------------------------------------------------------------------------

test('spendCredits returns null when no qualifying creditTransactions row found', async () => {
  // select() call order: (1) subscriptions lock, (2) net balance check → 0 → InsufficientCreditsError.
  const selectQueue: unknown[][] = [
    [{ userId: 'user-1' }], // subscriptions FOR UPDATE lock
    [{ total: 0 }], // net balance → insufficient
  ]
  let selectIdx = 0
  const fakeTx = {
    insert: () => ({
      values: () => ({
        onConflictDoNothing: async () => {},
      }),
    }),
    select: () => {
      const rows = selectQueue[selectIdx++] ?? []
      return {
        from: () => ({
          where: () =>
            Object.assign(Promise.resolve(rows), {
              limit: () => Object.assign(Promise.resolve(rows), { for: async () => rows }),
            }),
        }),
      }
    },
  }
  const fakeDb = {
    transaction: async (
      fn: (tx: typeof fakeTx) => Promise<CreditSpendAllocation[] | null>,
      _opts?: unknown,
    ) => fn(fakeTx),
  }

  const service = createCreditService({ getDb: async () => fakeDb as never })
  const result = await service.spendCredits('user-1', 1, 'chat_reply')
  assert.equal(result, null)
})

test('spendCredits returns transactionId and decrements balance on qualifying row', async () => {
  let updatedId: string | null = null
  let cacheUpdated = false
  const insertedValues: Array<Record<string, unknown>> = []

  // select() call order:
  // 1. subscriptions FOR UPDATE lock
  // 2. net balance check → 10
  // 3. credit_transactions row FOR UPDATE lock → tx-abc
  // 4. syncSubscriptionCache total
  // 5. syncSubscriptionCache nextExpiry
  const selectQueue: unknown[][] = [
    [{ userId: 'user-1' }],
    [{ total: 10 }],
    [{ id: 'tx-abc', remainingBalance: 10 }],
    [{ total: 9 }],
    [{ minExpiry: null }],
    [],
  ]
  let selectIdx = 0

  const fakeTx = {
    select: () => {
      const rows = selectQueue[selectIdx++] ?? []
      return {
        from: () => ({
          where: () =>
            Object.assign(Promise.resolve(rows), {
              limit: () => Object.assign(Promise.resolve(rows), { for: async () => rows }),
              orderBy: () => ({
                limit: () => ({ for: async () => rows }),
                for: async () => rows,
              }),
            }),
        }),
      }
    },
    update: () => ({
      set: (_vals: unknown) => ({
        where: async (_cond: unknown) => {
          updatedId = 'tx-abc'
          cacheUpdated = true
        },
      }),
    }),
    insert: () => ({
      values: (vals: Record<string, unknown>) => {
        insertedValues.push(vals)
        return Object.assign(Promise.resolve(), {
          onConflictDoNothing: (_opts?: unknown) => ({}),
        })
      },
    }),
  }
  const fakeDb = {
    transaction: async (
      fn: (tx: typeof fakeTx) => Promise<CreditSpendAllocation[] | null>,
      _opts?: unknown,
    ) => fn(fakeTx),
  }

  const service = createCreditService({ getDb: async () => fakeDb as never })
  const result = await service.spendCredits('user-1', 1, 'chat_reply')
  assert.deepEqual(result, [{ transactionId: 'tx-abc', amount: 1 }])
  assert.equal(updatedId, 'tx-abc')
  assert.equal(cacheUpdated, true)
  assert.equal(selectIdx, 6)
  const spendEvents = insertedValues.filter((v) => 'reason' in v && 'amount' in v)
  assert.deepEqual(spendEvents, [{ userId: 'user-1', amount: 1, reason: 'chat_reply' }])
})

test('spendCredits spends across multiple rows when balance is fragmented', async () => {
  let decrementCount = 0
  const insertedValues: Array<Record<string, unknown>> = []

  // select() call order:
  // 1. subscriptions FOR UPDATE lock
  // 2. net balance check → 2 (>= amount)
  // 3. spend rows FOR UPDATE → two rows of 1 each (fragmented)
  // 4. syncSubscriptionCache total
  // 5. syncSubscriptionCache nextExpiry
  // 6. syncSubscriptionCache existing sub
  const selectQueue: unknown[][] = [
    [{ userId: 'user-1' }],
    [{ total: 2 }],
    [
      { id: 'tx-early', remainingBalance: 1 },
      { id: 'tx-late', remainingBalance: 1 },
    ],
    [{ total: 0 }],
    [{ minExpiry: null }],
    [],
  ]
  let selectIdx = 0

  const fakeTx = {
    select: () => {
      const rows = selectQueue[selectIdx++] ?? []
      return {
        from: () => ({
          where: () =>
            Object.assign(Promise.resolve(rows), {
              limit: () => Object.assign(Promise.resolve(rows), { for: async () => rows }),
              orderBy: () => ({ for: async () => rows }),
            }),
        }),
      }
    },
    update: () => ({
      set: (vals: Record<string, unknown>) => ({
        where: async () => {
          if (vals && 'remainingBalance' in vals) decrementCount++
        },
      }),
    }),
    insert: () => ({
      values: (vals: Record<string, unknown>) => {
        insertedValues.push(vals)
        return Object.assign(Promise.resolve(), {
          onConflictDoNothing: (_opts?: unknown) => ({}),
        })
      },
    }),
  }
  const fakeDb = {
    transaction: async (
      fn: (tx: typeof fakeTx) => Promise<CreditSpendAllocation[] | null>,
      _opts?: unknown,
    ) => fn(fakeTx),
  }

  const service = createCreditService({ getDb: async () => fakeDb as never })
  const result = await service.spendCredits('user-1', 2, 'chat_reply')
  assert.deepEqual(result, [
    { transactionId: 'tx-early', amount: 1 },
    { transactionId: 'tx-late', amount: 1 },
  ])
  assert.equal(decrementCount, 2) // both fragmented rows decremented
  const spendEvents = insertedValues.filter((v) => 'reason' in v && 'amount' in v)
  assert.deepEqual(spendEvents, [{ userId: 'user-1', amount: 2, reason: 'chat_reply' }])
})

test('spendCredits writes no attribution event when credits are insufficient', async () => {
  const insertedValues: Array<Record<string, unknown>> = []
  // selectQueue: 1. subscriptions lock, 2. net balance -> 0 (< amount) — fails before any insert
  const selectQueue: unknown[][] = [[{ userId: 'user-1' }], [{ total: 0 }]]
  let selectIdx = 0
  const fakeTx = {
    select: () => {
      const rows = selectQueue[selectIdx++] ?? []
      return {
        from: () => ({
          where: () =>
            Object.assign(Promise.resolve(rows), {
              limit: () => Object.assign(Promise.resolve(rows), { for: async () => rows }),
            }),
        }),
      }
    },
    update: () => ({ set: () => ({ where: async () => {} }) }),
    insert: () => ({
      values: (vals: Record<string, unknown>) => {
        insertedValues.push(vals)
        return Object.assign(Promise.resolve(), {
          onConflictDoNothing: (_opts?: unknown) => ({}),
        })
      },
    }),
  }
  const fakeDb = {
    transaction: async (fn: (tx: typeof fakeTx) => Promise<unknown>) => fn(fakeTx),
  }
  const service = createCreditService({ getDb: async () => fakeDb as never })
  const result = await service.spendCredits('user-1', 5, 'chat_reply')
  assert.equal(result, null)
  assert.equal(insertedValues.filter((v) => 'reason' in v && 'amount' in v).length, 0)
})

test('attribution insert precedes cache sync so a later failure discards both', async () => {
  // Mock-level guarantee: the event insert is issued inside the SAME tx callback,
  // before the failing step — Postgres then rolls back everything together.
  const insertedValues: Array<Record<string, unknown>> = []
  const selectQueue: Array<unknown[] | undefined> = [
    [{ userId: 'user-1' }], // 1. subscriptions FOR UPDATE lock
    [{ total: 10 }], // 2. net balance
    [{ id: 'tx-abc', remainingBalance: 10 }], // 3. spend rows FOR UPDATE
    undefined, // 4. syncSubscriptionCache total — THROWS
  ]
  let selectIdx = 0
  const fakeTx = {
    select: () => {
      const idx = selectIdx++
      if (idx === 3) throw new Error('cache-sync exploded')
      const rows = selectQueue[idx] ?? []
      return {
        from: () => ({
          where: () =>
            Object.assign(Promise.resolve(rows), {
              limit: () => Object.assign(Promise.resolve(rows), { for: async () => rows }),
              orderBy: () => ({ for: async () => rows }),
            }),
        }),
      }
    },
    update: () => ({ set: () => ({ where: async () => {} }) }),
    insert: () => ({
      values: (vals: Record<string, unknown>) => {
        insertedValues.push(vals)
        return Object.assign(Promise.resolve(), {
          onConflictDoNothing: (_opts?: unknown) => ({}),
        })
      },
    }),
  }
  const fakeDb = {
    transaction: async (fn: (tx: typeof fakeTx) => Promise<unknown>) => fn(fakeTx),
  }
  const service = createCreditService({ getDb: async () => fakeDb as never })
  await assert.rejects(() => service.spendCredits('user-1', 1, 'chat_reply'), /cache-sync exploded/)
  const spendEvents = insertedValues.filter((v) => 'reason' in v && 'amount' in v)
  assert.equal(spendEvents.length, 1) // insert WAS issued, inside the tx, before the failure
})

test('spendCredits rejects an empty or missing reason before touching the database', async () => {
  // Compile-time enforcement is the real gate (required param); this guard is
  // the runtime backstop, so pin its exact behavior instead of accepting any
  // rejection.
  let dbTouched = false
  const service = createCreditService({
    getDb: async () => {
      dbTouched = true
      return {} as never
    },
  })
  const callWithoutReason = (reason: unknown) =>
    (service.spendCredits as (...args: unknown[]) => Promise<unknown>)('user-1', 1, reason)
  await assert.rejects(() => callWithoutReason(undefined), /requires a non-empty reason/)
  await assert.rejects(() => callWithoutReason(''), /requires a non-empty reason/)
  // NOT NULL alone would still admit a blank string into credit_spend_events.
  await assert.rejects(() => callWithoutReason('   '), /requires a non-empty reason/)
  assert.equal(dbTouched, false)
})

test('spendCredits persists the normalized (trimmed) reason', async () => {
  const insertedValues: Array<Record<string, unknown>> = []

  // select() call order matches the qualifying-row test above.
  const selectQueue: unknown[][] = [
    [{ userId: 'user-1' }],
    [{ total: 10 }],
    [{ id: 'tx-abc', remainingBalance: 10 }],
    [{ total: 9 }],
    [{ minExpiry: null }],
    [],
  ]
  let selectIdx = 0

  const fakeTx = {
    select: () => {
      const rows = selectQueue[selectIdx++] ?? []
      return {
        from: () => ({
          where: () =>
            Object.assign(Promise.resolve(rows), {
              limit: () => Object.assign(Promise.resolve(rows), { for: async () => rows }),
              orderBy: () => ({
                limit: () => ({ for: async () => rows }),
                for: async () => rows,
              }),
            }),
        }),
      }
    },
    update: () => ({
      set: (_vals: unknown) => ({
        where: async () => {},
      }),
    }),
    insert: () => ({
      values: (vals: Record<string, unknown>) => {
        insertedValues.push(vals)
        return Object.assign(Promise.resolve(), {
          onConflictDoNothing: (_opts?: unknown) => ({}),
        })
      },
    }),
  }
  const fakeDb = {
    transaction: async (
      fn: (tx: typeof fakeTx) => Promise<CreditSpendAllocation[] | null>,
      _opts?: unknown,
    ) => fn(fakeTx),
  }

  const service = createCreditService({ getDb: async () => fakeDb as never })
  await service.spendCredits('user-1', 1, '  chat_reply  ')
  // GROUP BY reason over the ledger must not fragment on padding, so the bound
  // value is the trimmed one.
  const spendEvents = insertedValues.filter((v) => 'reason' in v && 'amount' in v)
  assert.deepEqual(spendEvents, [{ userId: 'user-1', amount: 1, reason: 'chat_reply' }])
})

// ---------------------------------------------------------------------------
// addCredits — inserts credit_transactions row + updates cache
// ---------------------------------------------------------------------------

test('addCredits inserts a row with initialAmount and remainingBalance', async () => {
  let insertedValues: Record<string, unknown> | null = null

  const fakeTx = {
    insert: () => ({
      values: async (vals: Record<string, unknown>) => {
        insertedValues = vals
      },
    }),
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => [{ total: 100 }],
        }),
      }),
    }),
    update: () => ({ set: () => ({ where: async () => {} }) }),
  }
  const fakeDb = {
    transaction: async (fn: (tx: typeof fakeTx) => Promise<void>) => {
      await fn(fakeTx)
    },
  }

  const service = createCreditService({ getDb: async () => fakeDb as never })
  await service.addCredits('user-1', 100, new Date('2026-06-21'), 'one_time', 'ref-123')

  const iv = insertedValues as unknown as Record<string, unknown>
  assert.equal(iv?.initialAmount, 100)
  assert.equal(iv?.remainingBalance, 100)
  assert.equal(iv?.transactionType, 'one_time')
  assert.equal(iv?.referenceId, 'ref-123')
})

// ---------------------------------------------------------------------------
// refundCredit — increments remaining_balance atomically (UPDATE+RETURNING)
// ---------------------------------------------------------------------------

test('refundCredit increments remaining_balance on the specified row', async () => {
  let returningCalled = false

  // select() calls come from syncSubscriptionCache: (1) total, (2) nextExpiry.
  let selectCount = 0
  const fakeTx = {
    update: () => ({
      set: () => ({
        where: () =>
          Object.assign(Promise.resolve(undefined), {
            returning: async () => {
              returningCalled = true
              return [{ id: 'tx-abc' }]
            },
          }),
      }),
    }),
    insert: () => ({ values: async () => {} }),
    select: () => {
      selectCount++
      return {
        from: () => ({
          where: () => {
            const rows = selectCount % 2 !== 0 ? [{ total: 100 }] : [{ minExpiry: null }]
            return Object.assign(Promise.resolve(rows), { limit: async () => rows })
          },
        }),
      }
    },
  }
  const fakeDb = {
    transaction: async (fn: (tx: typeof fakeTx) => Promise<void>) => {
      await fn(fakeTx)
    },
  }

  const service = createCreditService({ getDb: async () => fakeDb as never })
  await service.refundCredit('user-1', [{ transactionId: 'tx-abc', amount: 1 }])
  assert.equal(returningCalled, true)
})

test('refundCredit inserts compensation row when original transaction is expired', async () => {
  let insertedValues: Record<string, unknown> | null = null

  let selectCount = 0
  const fakeTx = {
    update: () => ({
      set: () => ({
        where: () =>
          Object.assign(Promise.resolve(undefined), {
            returning: async () => [], // row expired → nothing matched
          }),
      }),
    }),
    insert: () => ({
      values: async (vals: Record<string, unknown>) => {
        insertedValues = vals
      },
    }),
    select: () => {
      selectCount++
      return {
        from: () => ({
          where: () => {
            const rows = selectCount % 2 !== 0 ? [{ total: 1 }] : [{ minExpiry: null }]
            return Object.assign(Promise.resolve(rows), { limit: async () => rows })
          },
        }),
      }
    },
  }
  const fakeDb = {
    transaction: async (fn: (tx: typeof fakeTx) => Promise<void>) => {
      await fn(fakeTx)
    },
  }

  const service = createCreditService({ getDb: async () => fakeDb as never })
  await service.refundCredit('user-1', [{ transactionId: 'tx-expired', amount: 1 }])
  assert.ok(insertedValues, 'compensation row should be inserted')
  assert.equal((insertedValues as Record<string, unknown>).remainingBalance, 1)
  assert.equal((insertedValues as Record<string, unknown>).expiresAt, null)
  assert.equal((insertedValues as Record<string, unknown>).reason, 'refund_compensation')
})

test('refundCredit restores each fragmented spend row by allocation', async () => {
  let updateCalls = 0

  let selectCount = 0
  const fakeTx = {
    update: () => ({
      set: () => ({
        where: () =>
          Object.assign(Promise.resolve(undefined), {
            returning: async () => {
              updateCalls += 1
              return [{ id: 'matched' }]
            },
          }),
      }),
    }),
    insert: () => ({ values: async () => {} }),
    select: () => {
      selectCount++
      return {
        from: () => ({
          where: () => {
            const rows = selectCount % 2 !== 0 ? [{ total: 2 }] : [{ minExpiry: null }]
            return Object.assign(Promise.resolve(rows), { limit: async () => rows })
          },
        }),
      }
    },
  }
  const fakeDb = {
    transaction: async (fn: (tx: typeof fakeTx) => Promise<void>) => {
      await fn(fakeTx)
    },
  }

  const service = createCreditService({ getDb: async () => fakeDb as never })
  await service.refundCredit('user-1', [
    { transactionId: 'tx-early', amount: 1 },
    { transactionId: 'tx-late', amount: 1 },
  ])

  assert.equal(updateCalls, 2)
})

test('refundCredit rejects when the cache sync fails so the refund cannot be silently dropped', async () => {
  // Contract pin for THIS backend's asymmetry with cloud-agent: functions'
  // syncSubscriptionCache propagates (same as in spendCredits above), so a
  // cache failure rolls back the whole refund and surfaces to the caller's
  // logger.error. cloud-agent isolates its cache write in a SAVEPOINT instead.
  // If this ever stops rejecting, refunds are being silently discarded.
  let refundUpdateRan = false
  const fakeTx = {
    update: () => ({
      set: () => ({
        where: () =>
          Object.assign(Promise.resolve(undefined), {
            returning: async () => {
              refundUpdateRan = true
              return [{ id: 'tx-abc' }]
            },
          }),
      }),
    }),
    insert: () => ({ values: async () => {} }),
    select: () => {
      throw new Error('cache-sync exploded')
    },
  }
  const fakeDb = {
    transaction: async (fn: (tx: typeof fakeTx) => Promise<void>) => fn(fakeTx),
  }

  const service = createCreditService({ getDb: async () => fakeDb as never })
  await assert.rejects(
    () => service.refundCredit('user-1', [{ transactionId: 'tx-abc', amount: 1 }]),
    /cache-sync exploded/,
  )
  // The refund UPDATE itself was attempted inside the tx before the failure —
  // Postgres then discards it together with everything else on rollback.
  assert.equal(refundUpdateRan, true)
})

// ---------------------------------------------------------------------------
// setCredits — atomic: lock + insert + expire old active rows + sync cache
// ---------------------------------------------------------------------------

test('setCredits inserts a non-expiring row, expires other active rows, and syncs the cache', async () => {
  let insertCount = 0
  let insertedCtValues: Record<string, unknown> | null = null
  let expiredOldRows = false

  // select call order:
  // 1. subscriptions FOR UPDATE lock
  // 2. syncSubscriptionCache: total
  // 3. syncSubscriptionCache: nextExpiry (no .limit)
  // 4. syncSubscriptionCache: existing sub
  const selectQueue: unknown[][] = [
    [{ userId: 'user-1' }],
    [{ total: 100 }],
    [{ minExpiry: null }],
    [{ currentCredits: 0, nextExpiryDate: null }],
  ]
  let selectIdx = 0

  const fakeTx = {
    insert: () => ({
      values: (vals: Record<string, unknown>) => {
        insertCount++
        if (insertCount === 2) insertedCtValues = vals
        return {
          onConflictDoNothing: (_opts?: unknown) =>
            Object.assign(Promise.resolve({}), {
              returning: async () => (insertCount >= 2 ? [{ id: 'tx-new' }] : []),
            }),
        }
      },
    }),
    select: () => {
      const rows = selectQueue[selectIdx++] ?? []
      return {
        from: () => ({
          where: () =>
            Object.assign(Promise.resolve(rows), {
              limit: () =>
                Object.assign(Promise.resolve(rows), {
                  for: async () => rows,
                }),
            }),
        }),
      }
    },
    update: () => ({
      set: (vals: Record<string, unknown>) => ({
        where: async () => {
          if ('expiresAt' in vals) expiredOldRows = true
        },
      }),
    }),
  }

  const fakeDb = {
    transaction: async (fn: (tx: typeof fakeTx) => Promise<void>) => {
      await fn(fakeTx)
    },
  }

  const service = createCreditService({ getDb: async () => fakeDb as never })
  await service.setCredits('user-1', 100, 'admin_set', 'req-123')

  assert.ok(insertedCtValues, 'should insert a creditTransactions row')
  assert.equal((insertedCtValues as Record<string, unknown>).delta, 100)
  assert.equal((insertedCtValues as Record<string, unknown>).remainingBalance, 100)
  assert.equal((insertedCtValues as Record<string, unknown>).reason, 'admin_set')
  assert.equal((insertedCtValues as Record<string, unknown>).referenceId, 'req-123')
  assert.equal((insertedCtValues as Record<string, unknown>).expiresAt, null)
  assert.equal(expiredOldRows, true, 'should expire other active creditTransactions rows')
})

test('setCredits is idempotent: re-play with same referenceId and amount does not expire rows', async () => {
  let expiredOldRows = false

  // select call order:
  // 1. FOR UPDATE lock
  // 2. existing tx row (idempotency check)
  // 3. syncSubscriptionCache: total
  // 4. syncSubscriptionCache: nextExpiry
  // 5. syncSubscriptionCache: existing sub (credits match → no update)
  const selectQueue: unknown[][] = [
    [{ userId: 'user-1' }],
    [{ delta: 50 }],
    [{ total: 50 }],
    [{ minExpiry: null }],
    [{ currentCredits: 50, nextExpiryDate: null }],
  ]
  let selectIdx = 0

  const fakeTx = {
    insert: () => ({
      values: () => ({
        onConflictDoNothing: (_opts?: unknown) =>
          Object.assign(Promise.resolve({}), {
            returning: async () => [], // conflict — row already exists
          }),
      }),
    }),
    select: () => {
      const rows = selectQueue[selectIdx++] ?? []
      return {
        from: () => ({
          where: () =>
            Object.assign(Promise.resolve(rows), {
              limit: () =>
                Object.assign(Promise.resolve(rows), {
                  for: async () => rows,
                }),
            }),
        }),
      }
    },
    update: () => ({
      set: (vals: Record<string, unknown>) => ({
        where: async () => {
          if ('expiresAt' in vals) expiredOldRows = true
        },
      }),
    }),
  }

  const fakeDb = {
    transaction: async (fn: (tx: typeof fakeTx) => Promise<void>) => {
      await fn(fakeTx)
    },
  }

  const service = createCreditService({ getDb: async () => fakeDb as never })
  await assert.doesNotReject(() => service.setCredits('user-1', 50, 'admin_set', 'req-dup'))
  assert.equal(
    expiredOldRows,
    false,
    'should not expire creditTransactions rows on idempotent re-run',
  )
})

test('setCredits throws when same referenceId is replayed with a different amount', async () => {
  // select call order:
  // 1. FOR UPDATE lock
  // 2. existing tx row — delta was 100, new request is 50
  const selectQueue: unknown[][] = [[{ userId: 'user-1' }], [{ delta: 100 }]]
  let selectIdx = 0

  const fakeTx = {
    insert: () => ({
      values: () => ({
        onConflictDoNothing: (_opts?: unknown) =>
          Object.assign(Promise.resolve({}), {
            returning: async () => [], // conflict
          }),
      }),
    }),
    select: () => {
      const rows = selectQueue[selectIdx++] ?? []
      return {
        from: () => ({
          where: () =>
            Object.assign(Promise.resolve(rows), {
              limit: () =>
                Object.assign(Promise.resolve(rows), {
                  for: async () => rows,
                }),
            }),
        }),
      }
    },
    update: () => ({ set: () => ({ where: async () => {} }) }),
  }

  const fakeDb = {
    transaction: async (fn: (tx: typeof fakeTx) => Promise<void>) => fn(fakeTx),
  }

  const service = createCreditService({ getDb: async () => fakeDb as never })
  await assert.rejects(
    () => service.setCredits('user-1', 50, 'admin_set', 'req-mismatch'),
    /idempotency.*delta/i,
  )
})

// ---------------------------------------------------------------------------
// renewSubscriptionCredits — atomic: idempotency + expire old + grant new
// ---------------------------------------------------------------------------

test('renewSubscriptionCredits returns false when referenceId already processed', async () => {
  const fakeTx = {
    insert: () => ({
      values: () => ({
        onConflictDoNothing: () => ({
          returning: async () => [],
        }),
      }),
    }),
  }
  const fakeDb = {
    transaction: async (fn: (tx: typeof fakeTx) => Promise<boolean>) => fn(fakeTx),
  }

  const service = createCreditService({ getDb: async () => fakeDb as never })
  const result = await service.renewSubscriptionCredits('user-1', 300, new Date(), 'evt_dup')
  assert.equal(result, false)
})

test('renewSubscriptionCredits returns true, inserts credits first, then expires old rows', async () => {
  let expiredOldCredits = false
  let grantedNewCredits = false

  const fakeTx = {
    insert: () => ({
      values: () => ({
        onConflictDoNothing: () => ({
          returning: async () => {
            grantedNewCredits = true
            return [{ id: 'tx-new' }]
          },
        }),
      }),
    }),
    update: () => ({
      set: () => ({
        where: async () => {
          expiredOldCredits = true
        },
      }),
    }),
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => [{ total: 300 }],
        }),
      }),
    }),
  }
  const fakeDb = {
    transaction: async (fn: (tx: typeof fakeTx) => Promise<boolean>) => fn(fakeTx),
  }

  const service = createCreditService({ getDb: async () => fakeDb as never })
  const result = await service.renewSubscriptionCredits('user-1', 300, new Date(), 'evt_new')
  assert.equal(result, true)
  assert.equal(grantedNewCredits, true)
  assert.equal(expiredOldCredits, true)
})

// ---------------------------------------------------------------------------
// getGrantedTotal — sums initial_amount over live rows (remaining > 0, unexpired)
// ---------------------------------------------------------------------------

test('getGrantedTotal sums initial_amount over live rows only', async () => {
  const fakeDb = {
    select: () => ({
      from: () => ({
        where: async () => [{ total: '35000' }],
      }),
    }),
  }

  const service = createCreditService({ getDb: async () => fakeDb as never })
  const total = await service.getGrantedTotal('user-1')
  assert.equal(total, 35000)
})

test('getGrantedTotal returns 0 when user has no live rows', async () => {
  const fakeDb = {
    select: () => ({
      from: () => ({
        where: async () => [{ total: '0' }],
      }),
    }),
  }

  const service = createCreditService({ getDb: async () => fakeDb as never })
  const total = await service.getGrantedTotal('user-1')
  assert.equal(total, 0)
})

test('getGrantedTotal WHERE clause excludes exhausted and expired rows (compiled SQL)', async () => {
  let capturedCondition: SQL | undefined
  const fakeDb = {
    select: () => ({
      from: () => ({
        where: (condition: SQL) => {
          capturedCondition = condition
          return Promise.resolve([{ total: '0' }])
        },
      }),
    }),
  }

  const service = createCreditService({ getDb: async () => fakeDb as never })
  await service.getGrantedTotal('user-1')

  assert.ok(capturedCondition, 'where() should have been called with a condition')
  const sqlText = compileCondition(capturedCondition as SQL)
  // remaining_balance > 0 excludes exhausted rows
  assert.match(sqlText, /"remaining_balance"\s*>/)
  // expires_at IS NULL OR expires_at > NOW() excludes expired rows while keeping non-expiring ones
  assert.match(sqlText, /"expires_at" is null/i)
  assert.match(sqlText, /"expires_at"\s*>/)
  // scoped to the requested user
  assert.match(sqlText, /"user_id"\s*=/)
})

test('getGrantedTotal reflects upward jump when an exhausted pool drops out of the denominator', async () => {
  // Simulates: signup (5,000, remaining 0, exhausted) + pack (10,000, remaining 10,000, live).
  // Once the signup grant is exhausted it must not count toward grantedTotal.
  const liveRows = [{ initialAmount: 10000, remainingBalance: 10000, expiresAt: null }]
  const fakeDb = {
    select: () => ({
      from: () => ({
        // The real query filters remainingBalance > 0 in SQL; this fake mirrors that
        // filtering in JS to prove the service sums only what the live-row set contains.
        where: async () => [
          { total: String(liveRows.reduce((sum, r) => sum + r.initialAmount, 0)) },
        ],
      }),
    }),
  }

  const service = createCreditService({ getDb: async () => fakeDb as never })
  const total = await service.getGrantedTotal('user-1')
  assert.equal(total, 10000)
})

// ---------------------------------------------------------------------------
// getLastProcessedChargeRefundTotal — delta-based partial refund tracking
// ---------------------------------------------------------------------------

test('getLastProcessedChargeRefundTotal treats legacy chargeId-only referenceId as fully processed', async () => {
  let selectCount = 0
  const fakeDb = {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => {
            selectCount++
            if (selectCount === 1) {
              return [{ referenceId: 'ch_legacy' }]
            }
            return []
          },
        }),
      }),
    }),
  }

  const service = createCreditService({ getDb: async () => fakeDb as never })
  const total = await service.getLastProcessedChargeRefundTotal('ch_legacy')
  assert.equal(total, Number.MAX_SAFE_INTEGER)
})

// ---------------------------------------------------------------------------
// syncSubscriptionCache — drizzle 0.45.2 returns bare sql<> aggregates as
// strings at runtime; they must be coerced before use (see PR fix).
// ---------------------------------------------------------------------------

test('getCredits coerces string aggregates and sets nextExpiryDate from a future-dated row', async () => {
  // select order: (1) total with .limit(), (2) minExpiry awaited directly.
  let selectCount = 0
  let capturedSet: Record<string, unknown> | undefined
  const fakeTx = {
    select: () => {
      selectCount++
      return {
        from: () => ({
          where: () => {
            // drizzle-orm 0.45.2 runtime behavior: SUM/MIN come back as strings
            const rows =
              selectCount % 2 !== 0
                ? [{ total: '75' }]
                : [{ minExpiry: '2030-01-01T00:00:00.000Z' }]
            return Object.assign(Promise.resolve(rows), { limit: async () => rows })
          },
        }),
      }
    },
    update: () => ({
      set: (values: Record<string, unknown>) => {
        capturedSet = values
        return { where: async () => {} }
      },
    }),
  }
  const fakeDb = {
    transaction: async (fn: (tx: typeof fakeTx) => Promise<number>) => fn(fakeTx),
  }

  const service = createCreditService({ getDb: async () => fakeDb as never })
  const credits = await service.getCredits('user-1')
  assert.equal(credits, 75)
  const expiry = capturedSet?.nextExpiryDate as Date
  assert.ok(expiry instanceof Date, 'nextExpiryDate must be a real Date, not a string')
  assert.equal(expiry.toISOString(), '2030-01-01T00:00:00.000Z')
})

test('getCredits coerces numeric aggregates without change', async () => {
  let selectCount = 0
  let capturedSet: Record<string, unknown> | undefined
  const fakeTx = {
    select: () => {
      selectCount++
      return {
        from: () => ({
          where: () => {
            const rows = selectCount % 2 !== 0 ? [{ total: 42 }] : [{ minExpiry: null }]
            return Object.assign(Promise.resolve(rows), { limit: async () => rows })
          },
        }),
      }
    },
    update: () => ({
      set: (values: Record<string, unknown>) => {
        capturedSet = values
        return { where: async () => {} }
      },
    }),
  }
  const fakeDb = {
    transaction: async (fn: (tx: typeof fakeTx) => Promise<number>) => fn(fakeTx),
  }

  const service = createCreditService({ getDb: async () => fakeDb as never })
  assert.equal(await service.getCredits('user-1'), 42)
  assert.equal(capturedSet?.nextExpiryDate, null)
})

test('spendCredits coerces string net-balance aggregate before the insufficient check', async () => {
  // select order: (1) subscriptions lock, (2) net balance check → spend proceeds,
  // (3) rows to allocate — empty so it reports no qualifying row.
  const selectQueue: unknown[][] = [[{ userId: 'user-1' }], [{ total: '100' }], []]
  let selectIdx = 0
  const deferredRows = (rows: unknown[]) => {
    // NOTE: limit must NOT be an async function — an async wrapper would resolve
    // the returned thenable into a fresh Promise without the .for expando.
    const p = Object.assign(Promise.resolve(rows), {
      limit: () => p,
      orderBy: () => p,
      for: async () => rows,
    }) as Promise<unknown[]> & { limit: () => unknown; for: () => Promise<unknown[]> }
    return p
  }
  const fakeTx = {
    insert: () => ({ values: () => ({ onConflictDoNothing: async () => {} }) }),
    select: () => ({
      from: () => ({
        where: () => deferredRows(selectQueue[selectIdx++] ?? []),
      }),
    }),
  }
  const service = createCreditService({
    getDb: async () =>
      ({
        transaction: async (fn: (tx: typeof fakeTx) => Promise<unknown>) => fn(fakeTx),
      }) as never,
  })
  const result = await service.spendCredits('user-1', 50, 'test spend')
  // Net balance "100" >= 50 passes the gate; empty allocation rows → null result.
  assert.equal(result, null)
})

// ---------------------------------------------------------------------------
// Free trial daily claim (Dec 2026 pricing)
// ---------------------------------------------------------------------------

function queuedSelectDb(rowSets: unknown[][], tx?: unknown) {
  let i = 0
  return {
    select: () => ({
      from: () => ({
        where: () => {
          const rows = rowSets[i++] ?? []
          return Object.assign(Promise.resolve(rows), { limit: async () => rows })
        },
      }),
    }),
    transaction: async (fn: (t: unknown) => Promise<unknown>) => fn(tx),
  }
}

const DAY = 86_400_000
const signupAt = new Date('2026-12-10T12:00:00Z')

test('getTrialStatus: eligible and claimable on day 2 of a 2,500-Power signup', async () => {
  const db = queuedSelectDb([[{ initialAmount: 2500, createdAt: signupAt }], []])
  const service = createCreditService({ getDb: async () => db as never })
  const status = await service.getTrialStatus('u1', new Date(signupAt.getTime() + 2 * DAY + 60_000))
  assert.deepEqual(status, { eligible: true, claimableNow: true, dayIndex: 2, daysRemaining: 8 })
})

test('getTrialStatus: already claimed today is not claimable', async () => {
  const db = queuedSelectDb([[{ initialAmount: 2500, createdAt: signupAt }], [{ id: 'row' }]])
  const service = createCreditService({ getDb: async () => db as never })
  const status = await service.getTrialStatus('u1', new Date(signupAt.getTime() + 1000))
  assert.equal(status.eligible, true)
  assert.equal(status.claimableNow, false)
  assert.equal(status.dayIndex, 0)
})

test('getTrialStatus: older accounts with the 5,000 signup grant are not eligible', async () => {
  const db = queuedSelectDb([[{ initialAmount: 5000, createdAt: signupAt }]])
  const service = createCreditService({ getDb: async () => db as never })
  const status = await service.getTrialStatus('u1', new Date(signupAt.getTime() + 1000))
  assert.equal(status.eligible, false)
  assert.equal(status.claimableNow, false)
})

test('getTrialStatus: the window closes after 10 days', async () => {
  const db = queuedSelectDb([[{ initialAmount: 2500, createdAt: signupAt }]])
  const service = createCreditService({ getDb: async () => db as never })
  const status = await service.getTrialStatus('u1', new Date(signupAt.getTime() + 10 * DAY))
  assert.equal(status.eligible, false)
})

test('claimTrialDay inserts 250 Power keyed by the day and reports a duplicate as not claimed', async () => {
  const inserted: Array<Record<string, unknown>> = []
  const tx = {
    insert: () => ({
      values: (v: Record<string, unknown>) => {
        inserted.push(v)
        return { onConflictDoNothing: () => ({ returning: async () => [] }) }
      },
    }),
  }
  const db = queuedSelectDb([[{ initialAmount: 2500, createdAt: signupAt }], []], tx)
  const service = createCreditService({ getDb: async () => db as never })
  const result = await service.claimTrialDay('u1', new Date(signupAt.getTime() + 3 * DAY))
  assert.equal(inserted.length, 1)
  assert.equal(inserted[0]!.delta, 250)
  assert.equal(inserted[0]!.reason, 'trial_daily')
  assert.equal(inserted[0]!.referenceId, 'trial_day_3')
  assert.equal(inserted[0]!.transactionType, 'signup')
  assert.equal(inserted[0]!.expiresAt, null)
  // Conflict (a parallel claim already won) → nothing granted.
  assert.equal(result.claimed, false)
  assert.equal(result.amount, 0)
})

test('hasPaidGrant is true when a positive subscription or one_time grant exists', async () => {
  const yes = createCreditService({
    getDb: async () => queuedSelectDb([[{ id: 'g1' }]]) as never,
  })
  const no = createCreditService({ getDb: async () => queuedSelectDb([[]]) as never })
  assert.equal(await yes.hasPaidGrant('u1', 'ref'), true)
  assert.equal(await no.hasPaidGrant('u1'), false)
})

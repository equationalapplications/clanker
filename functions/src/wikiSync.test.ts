import assert from 'node:assert/strict'
import test from 'node:test'
import { HttpsError, CallableRequest } from 'firebase-functions/v2/https'

import {
  wikiSyncHandler,
  MemoryDump,
  hollowDeletedForStorage,
  parseCapabilities,
  dedupeEventsById,
  liveIdsInDump,
} from './wikiSync.js'
import { userRepository } from './services/userRepository.js'
type UserRecord = NonNullable<Awaited<ReturnType<typeof userRepository.findUserByFirebaseUid>>>

let authCounter = 0

function buildAuth() {
  authCounter += 1
  const uid = `firebase-uid-${authCounter}`
  return {
    uid,
    token: {
      uid,
      email: `person-${authCounter}@example.com`,
    },
  }
}

function buildUser(auth: ReturnType<typeof buildAuth>): UserRecord {
  return {
    id: `user-${auth.uid}`,
    firebaseUid: auth.uid,
    email: auth.token.email,
    displayName: null,
    expoPushToken: null,
    proactivePushReady: false,
    avatarUrl: null,
    isProfilePublic: false,
    defaultCharacterId: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  }
}

const defaultCreditService = {
  spendCredits: async () => [{ transactionId: 'tx-123', amount: 1 }],
  refundCredit: async () => {},
}

const TEST_ENTITY_UUID = '00000000-0000-0000-0000-000000000001'

function buildDump() {
  return {
    generatedAt: Date.now(),
    entities: {
      [TEST_ENTITY_UUID]: {
        facts: [
          {
            id: 'fact-1',
            entity_id: TEST_ENTITY_UUID,
            title: 'Test Fact',
            body: 'Some body',
            confidence: 'inferred',
            tags: ['a', 'b'],
            source_ref: null,
            source_hash: null,
            created_at: 1000000,
            updated_at: 1000001,
          },
        ],
        tasks: [
          {
            id: 'task-1',
            entity_id: TEST_ENTITY_UUID,
            description: 'Do something',
            status: 'pending',
            priority: 1,
            created_at: 1000000,
            updated_at: 1000001,
            resolved_at: null,
          },
        ],
        events: [
          {
            id: 'event-1',
            entity_id: TEST_ENTITY_UUID,
            event_type: 'observation',
            summary: 'Something happened',
            created_at: 1000000,
          },
        ],
      },
    },
  }
}

test('wikiSync: rejects unauthenticated requests', async () => {
  const request = { auth: null, data: { dump: buildDump() } }
  await assert.rejects(
    () => wikiSyncHandler(request as unknown as CallableRequest),
    (err: HttpsError) => {
      assert.equal(err.code, 'unauthenticated')
      return true
    },
  )
})

test('wikiSync: rejects missing dump', async () => {
  const auth = buildAuth()
  const user = buildUser(auth)

  const request = { auth, data: {} }
  await assert.rejects(
    () =>
      wikiSyncHandler(request as unknown as CallableRequest, {
        getUser: async () => user,
        creditService: defaultCreditService,
      }),
    (err: HttpsError) => {
      assert.equal(err.code, 'invalid-argument')
      return true
    },
  )
})

test('wikiSync: rejects missing dump.generatedAt', async () => {
  const auth = buildAuth()
  const user = buildUser(auth)
  const request = { auth, data: { dump: { entities: {} } } }
  await assert.rejects(
    () =>
      wikiSyncHandler(request as unknown as CallableRequest, {
        getUser: async () => user,
        creditService: defaultCreditService,
      }),
    (err: HttpsError) => {
      assert.equal(err.code, 'invalid-argument')
      assert.match(err.message, /dump\.generatedAt must be a finite number/)
      return true
    },
  )
})

test('wikiSync: rejects NaN dump.generatedAt', async () => {
  const auth = buildAuth()
  const user = buildUser(auth)
  const request = { auth, data: { dump: { generatedAt: NaN, entities: {} } } }
  await assert.rejects(
    () =>
      wikiSyncHandler(request as unknown as CallableRequest, {
        getUser: async () => user,
        creditService: defaultCreditService,
      }),
    (err: HttpsError) => {
      assert.equal(err.code, 'invalid-argument')
      assert.match(err.message, /dump\.generatedAt must be a finite number/)
      return true
    },
  )
})

test('wikiSync: rejects Infinity dump.generatedAt', async () => {
  const auth = buildAuth()
  const user = buildUser(auth)
  const request = { auth, data: { dump: { generatedAt: Infinity, entities: {} } } }
  await assert.rejects(
    () =>
      wikiSyncHandler(request as unknown as CallableRequest, {
        getUser: async () => user,
        creditService: defaultCreditService,
      }),
    (err: HttpsError) => {
      assert.equal(err.code, 'invalid-argument')
      assert.match(err.message, /dump\.generatedAt must be a finite number/)
      return true
    },
  )
})

test('wikiSync: rejects non-string tag element', async () => {
  const auth = buildAuth()
  const user = buildUser(auth)

  const badDump = {
    generatedAt: Date.now(),
    entities: {
      [TEST_ENTITY_UUID]: {
        facts: [
          {
            id: 'f1',
            entity_id: TEST_ENTITY_UUID,
            title: 'T',
            body: 'B',
            confidence: 'inferred',
            tags: ['ok', 42], // 42 is not a string
            source_ref: null,
            source_hash: null,
            created_at: 1000,
            updated_at: 1001,
          },
        ],
        tasks: [],
        events: [],
      },
    },
  }
  const request = { auth, data: { dump: badDump } }
  await assert.rejects(
    () =>
      wikiSyncHandler(request as unknown as CallableRequest, {
        getUser: async () => user,
        creditService: defaultCreditService,
      }),
    (err: HttpsError) => {
      assert.equal(err.code, 'invalid-argument')
      assert.match(err.message, /tags\[1\] must be a string/)
      return true
    },
  )
})

test('wikiSync: rejects non-string source_ref', async () => {
  const auth = buildAuth()
  const user = buildUser(auth)

  const badDump = {
    generatedAt: Date.now(),
    entities: {
      [TEST_ENTITY_UUID]: {
        facts: [
          {
            id: 'f1',
            entity_id: TEST_ENTITY_UUID,
            title: 'T',
            body: 'B',
            confidence: 'inferred',
            tags: [],
            source_ref: 123, // should be string or null
            source_hash: null,
            created_at: 1000,
            updated_at: 1001,
          },
        ],
        tasks: [],
        events: [],
      },
    },
  }
  const request = { auth, data: { dump: badDump } }
  await assert.rejects(
    () =>
      wikiSyncHandler(request as unknown as CallableRequest, {
        getUser: async () => user,
        creditService: defaultCreditService,
      }),
    (err: HttpsError) => {
      assert.equal(err.code, 'invalid-argument')
      assert.match(err.message, /source_ref must be a string or null/)
      return true
    },
  )
})

test('wikiSync: rejects non-UUID entity keys', async () => {
  const auth = buildAuth()
  const user = buildUser(auth)

  const badDump = {
    generatedAt: Date.now(),
    entities: {
      'not-a-uuid': { facts: [], tasks: [], events: [] },
    },
  }
  const request = { auth, data: { dump: badDump } }
  await assert.rejects(
    () =>
      wikiSyncHandler(request as unknown as CallableRequest, {
        getUser: async () => user,
        creditService: defaultCreditService,
      }),
    (err: HttpsError) => {
      assert.equal(err.code, 'invalid-argument')
      assert.equal(err.message, `Entity key "not-a-uuid" is not a valid UUID.`)
      return true
    },
  )
})

test('wikiSync: rejects malformed fact (missing required field)', async () => {
  const auth = buildAuth()
  const user = buildUser(auth)

  const badDump = {
    generatedAt: Date.now(),
    entities: {
      [TEST_ENTITY_UUID]: {
        facts: [{ id: 'f1', entity_id: TEST_ENTITY_UUID /* missing title, body, etc */ }],
        tasks: [],
        events: [],
      },
    },
  }
  const request = { auth, data: { dump: badDump } }
  await assert.rejects(
    () =>
      wikiSyncHandler(request as unknown as CallableRequest, {
        getUser: async () => user,
        creditService: defaultCreditService,
      }),
    (err: HttpsError) => {
      assert.equal(err.code, 'invalid-argument')
      assert.match(err.message, /facts\[0\]\.title must be a non-empty string/)
      return true
    },
  )
})

test('wikiSync: rejects malformed task (non-numeric priority)', async () => {
  const auth = buildAuth()
  const user = buildUser(auth)

  const badDump = {
    generatedAt: Date.now(),
    entities: {
      [TEST_ENTITY_UUID]: {
        facts: [],
        tasks: [
          {
            id: 't1',
            entity_id: TEST_ENTITY_UUID,
            description: 'Do it',
            status: 'pending',
            priority: 'high', // should be number
            created_at: 1000,
            updated_at: 1001,
          },
        ],
        events: [],
      },
    },
  }
  const request = { auth, data: { dump: badDump } }
  await assert.rejects(
    () =>
      wikiSyncHandler(request as unknown as CallableRequest, {
        getUser: async () => user,
        creditService: defaultCreditService,
      }),
    (err: HttpsError) => {
      assert.equal(err.code, 'invalid-argument')
      assert.match(err.message, /tasks\[0\]\.priority must be a finite number/)
      return true
    },
  )
})

test('wikiSync: rejects too many facts per entity', async () => {
  const auth = buildAuth()
  const user = buildUser(auth)

  const tooManyFacts = Array.from({ length: 501 }, (_, i) => ({
    id: `fact-${i}`,
    entity_id: TEST_ENTITY_UUID,
    title: `Fact ${i}`,
    body: 'body',
    confidence: 'inferred',
    tags: [],
    source_ref: null,
    source_hash: null,
    created_at: 1000,
    updated_at: 1001,
  }))
  const badDump = {
    generatedAt: Date.now(),
    entities: {
      [TEST_ENTITY_UUID]: { facts: tooManyFacts, tasks: [], events: [] },
    },
  }
  const request = { auth, data: { dump: badDump } }
  await assert.rejects(
    () =>
      wikiSyncHandler(request as unknown as CallableRequest, {
        getUser: async () => user,
        creditService: defaultCreditService,
      }),
    (err: HttpsError) => {
      assert.equal(err.code, 'invalid-argument')
      assert.match(err.message, /more than 500 facts/)
      return true
    },
  )
})

test('wikiSync: rejects when insufficient credits', async () => {
  const auth = buildAuth()
  const user = buildUser(auth)

  const request = { auth, data: { dump: buildDump() } }
  await assert.rejects(
    () =>
      wikiSyncHandler(request as unknown as CallableRequest, {
        getUser: async () => user,
        validateEntityOwnership: async () => {},
        creditService: {
          spendCredits: async () => null,
          refundCredit: async () => {},
        },
      }),
    (err: HttpsError) => {
      assert.equal(err.code, 'failed-precondition')
      return true
    },
  )
})

test('wikiSync: accepts valid dump for premium user', async () => {
  const auth = buildAuth()
  const user = buildUser(auth)

  const upserted: unknown[] = []
  const upsertEntries = async (entries: unknown[]) => {
    upserted.push(...entries)
  }
  const validateEntityOwnership = async () => {
    /* ownership validated by test setup */
  }
  const fetchMergedDump = async () => ({ generatedAt: Date.now(), entities: {} })

  const request = { auth, data: { dump: buildDump() } }
  const result = await wikiSyncHandler(request as CallableRequest, {
    upsertEntries,
    validateEntityOwnership,
    fetchMergedDump,
    getUser: async () => user,
    creditService: defaultCreditService,
  })

  assert.ok(result.remoteDump, 'should return remoteDump')
  assert.equal(upserted.length, 1)
})

test('wikiSync: refunds credits on upsert failure', async () => {
  const auth = buildAuth()
  const user = buildUser(auth)
  const request = { auth, data: { dump: buildDump() } }
  let refunded = false

  await assert.rejects(
    () =>
      wikiSyncHandler(request as unknown as CallableRequest, {
        getUser: async () => user,
        upsertEntries: async () => {
          throw new Error('upsert failed')
        },
        validateEntityOwnership: async () => {},
        fetchMergedDump: async () => ({ generatedAt: Date.now(), entities: {} }),
        creditService: {
          spendCredits: async () => [{ transactionId: 'tx-123', amount: 1 }],
          refundCredit: async () => {
            refunded = true
          },
        },
      }),
    (err: HttpsError) => {
      assert.equal(err.code, 'internal')
      assert.ok(refunded, 'refundCredit should be called when wiki sync upsert fails')
      return true
    },
  )
})

test('wikiSync: rejects fact with mismatched entity_id', async () => {
  const auth = buildAuth()
  const user = buildUser(auth)

  const OTHER_UUID = '00000000-0000-0000-0000-000000000002'
  const badDump = {
    generatedAt: Date.now(),
    entities: {
      [TEST_ENTITY_UUID]: {
        facts: [
          {
            id: 'f1',
            entity_id: OTHER_UUID, // doesn't match entity key
            title: 'T',
            body: 'B',
            confidence: 'inferred',
            tags: [],
            source_ref: null,
            source_hash: null,
            created_at: 1000,
            updated_at: 1001,
          },
        ],
        tasks: [],
        events: [],
      },
    },
  }
  const request = { auth, data: { dump: badDump } }
  await assert.rejects(
    () =>
      wikiSyncHandler(request as unknown as CallableRequest, {
        getUser: async () => user,
        creditService: defaultCreditService,
      }),
    (err: HttpsError) => {
      assert.equal(err.code, 'invalid-argument')
      assert.match(err.message, /entity_id must match the entity key/)
      return true
    },
  )
})

test('wikiSync: accepts cancelled subscription when credits are available', async () => {
  const auth = buildAuth()
  const user = buildUser(auth)

  const upserted: unknown[] = []
  const upsertEntries = async (entries: unknown[]) => {
    upserted.push(...entries)
  }
  const validateEntityOwnership = async () => {}
  const fetchMergedDump = async () => ({ generatedAt: Date.now(), entities: {} })

  const request = { auth, data: { dump: buildDump() } }
  const result = await wikiSyncHandler(request as CallableRequest, {
    upsertEntries,
    validateEntityOwnership,
    fetchMergedDump,
    getUser: async () => user,
    creditService: defaultCreditService,
  })

  assert.ok(result.remoteDump, 'should return remoteDump')
  assert.equal(upserted.length, 1)
})

test('wikiSync: rejects non-numeric resolved_at on task', async () => {
  const auth = buildAuth()
  const user = buildUser(auth)

  const badDump = {
    generatedAt: Date.now(),
    entities: {
      [TEST_ENTITY_UUID]: {
        facts: [],
        tasks: [
          {
            id: 't1',
            entity_id: TEST_ENTITY_UUID,
            description: 'Do it',
            status: 'done',
            priority: 0,
            created_at: 1000,
            updated_at: 1001,
            resolved_at: 'not-a-number', // must be number or null
          },
        ],
        events: [],
      },
    },
  }
  const request = { auth, data: { dump: badDump } }
  await assert.rejects(
    () =>
      wikiSyncHandler(request as unknown as CallableRequest, {
        getUser: async () => user,
        creditService: defaultCreditService,
      }),
    (err: HttpsError) => {
      assert.equal(err.code, 'invalid-argument')
      assert.match(err.message, /resolved_at must be a number or null/)
      return true
    },
  )
})

// LWW: verify that the upsertData injection receives the full dump and that an
// in-memory implementation correctly keeps the newer version of a conflicting fact.
test('wikiSync: last-write-wins semantics via upsertData injection', async () => {
  const auth = buildAuth()
  const user = buildUser(auth)

  // In-memory store keyed by fact id — simulates the cloud SQL LWW behaviour.
  const store = new Map<string, { body: string; updated_at: number }>()

  const upsertData = async (dump: MemoryDump) => {
    for (const bundle of Object.values(dump.entities)) {
      for (const fact of bundle.facts ?? []) {
        const existing = store.get(fact.id)
        // Only overwrite if incoming updated_at is strictly newer (LWW rule).
        if (!existing || fact.updated_at > existing.updated_at) {
          store.set(fact.id, { body: fact.body, updated_at: fact.updated_at })
        }
      }
    }
  }
  const validateEntityOwnership = async () => {}
  const fetchMergedDump = async () => ({ generatedAt: Date.now(), entities: {} })

  const baseFact = {
    id: 'lww-fact',
    entity_id: TEST_ENTITY_UUID,
    title: 'T',
    confidence: 'inferred',
    tags: [],
    source_ref: null,
    source_hash: null,
  }

  // First sync: newer version (updated_at=200).
  const newerDump = {
    generatedAt: Date.now(),
    entities: {
      [TEST_ENTITY_UUID]: {
        facts: [{ ...baseFact, body: 'newer body', created_at: 100, updated_at: 200 }],
        tasks: [],
        events: [],
      },
    },
  }
  await wikiSyncHandler({ auth, data: { dump: newerDump } } as unknown as CallableRequest, {
    upsertData,
    validateEntityOwnership,
    fetchMergedDump,
    getUser: async () => user,
    creditService: defaultCreditService,
  })
  assert.equal(store.get('lww-fact')?.body, 'newer body')

  // Second sync: older version (updated_at=50) — should NOT overwrite.
  const olderDump = {
    generatedAt: Date.now(),
    entities: {
      [TEST_ENTITY_UUID]: {
        facts: [{ ...baseFact, body: 'older body', created_at: 100, updated_at: 50 }],
        tasks: [],
        events: [],
      },
    },
  }
  await wikiSyncHandler({ auth, data: { dump: olderDump } } as unknown as CallableRequest, {
    upsertData,
    validateEntityOwnership,
    fetchMergedDump,
    getUser: async () => user,
    creditService: defaultCreditService,
  })
  // LWW: newer version (body="newer body") must survive the stale update.
  assert.equal(
    store.get('lww-fact')?.body,
    'newer body',
    'stale update must not overwrite newer version',
  )
})

test('wikiSync: propagates tombstones (deleted_at) for cross-device deletion', async () => {
  const auth = buildAuth()
  const user = buildUser(auth)

  const baseFact = {
    id: 'deletion-fact',
    entity_id: TEST_ENTITY_UUID,
    title: 'T',
    body: 'content',
    confidence: 'inferred',
    tags: [],
    source_ref: null,
    source_hash: null,
    created_at: 100,
  }

  // Client imports a normal (non-deleted) fact.
  const importDump = {
    generatedAt: Date.now(),
    entities: {
      [TEST_ENTITY_UUID]: {
        facts: [{ ...baseFact, updated_at: 100 }],
        tasks: [],
        events: [],
      },
    },
  }

  // Cloud SQL state: the same fact but with deleted_at set on another device.
  // fetchMergedDump returns this tombstone so deletion propagates.
  const remoteDumpWithTombstone = {
    generatedAt: Date.now(),
    entities: {
      [TEST_ENTITY_UUID]: {
        facts: [{ ...baseFact, updated_at: 200, deleted_at: 200 }],
        tasks: [],
        events: [],
      },
    },
  }

  let upsertCalled = false
  const upsertData = async (dump: MemoryDump) => {
    upsertCalled = true
    // Verify that upsertData receives the client's importDump (non-deleted).
    const fact = dump.entities[TEST_ENTITY_UUID]?.facts?.[0]
    assert(fact, 'importDump must be passed to upsertData')
  }

  const validateEntityOwnership = async () => {}
  const fetchMergedDump = async () => remoteDumpWithTombstone

  const result = await wikiSyncHandler(
    { auth, data: { dump: importDump } } as unknown as CallableRequest,
    {
      upsertData,
      validateEntityOwnership,
      fetchMergedDump,
      getUser: async () => user,
      creditService: defaultCreditService,
    },
  )

  assert(upsertCalled, 'upsertData must be called')

  // Verify that remoteDump includes the tombstone for client merge.
  const remoteFact = result.remoteDump.entities[TEST_ENTITY_UUID]?.facts?.[0]
  assert(remoteFact, 'remoteDump must include the fact')
  assert.equal(remoteFact.deleted_at, 200, 'tombstone deleted_at must be included in remoteDump')
  assert.equal(remoteFact.updated_at, 200, 'tombstone updated_at must be included in remoteDump')
})

/** Helper: build a minimal valid fact for a given entityId. */
function buildFact(
  entityId: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: 'f1',
    entity_id: entityId,
    title: 'T',
    body: 'B',
    confidence: 'inferred',
    tags: [],
    source_ref: null,
    source_hash: null,
    created_at: 1000,
    updated_at: 1001,
    ...overrides,
  }
}

function buildDumpWithFact(fact: Record<string, unknown>): object {
  return {
    generatedAt: Date.now(),
    entities: {
      [TEST_ENTITY_UUID]: { facts: [fact], tasks: [], events: [] },
    },
  }
}

async function rejectsFact(
  user: ReturnType<typeof buildUser>,
  auth: ReturnType<typeof buildAuth>,
  fact: Record<string, unknown>,
  messagePattern: RegExp,
): Promise<void> {
  const request = { auth, data: { dump: buildDumpWithFact(fact) } }
  await assert.rejects(
    () =>
      wikiSyncHandler(request as unknown as CallableRequest, {
        getUser: async () => user,
        creditService: defaultCreditService,
      }),
    (err: HttpsError) => {
      assert.equal(err.code, 'invalid-argument')
      assert.match(err.message, messagePattern)
      return true
    },
  )
}

test('wikiSync: rejects invalid confidence value', async () => {
  const auth = buildAuth()
  const user = buildUser(auth)
  await rejectsFact(
    user,
    auth,
    buildFact(TEST_ENTITY_UUID, { confidence: 'unknown' }),
    /confidence must be one of/,
  )
})

test('wikiSync: rejects invalid source_type value', async () => {
  const auth = buildAuth()
  const user = buildUser(auth)
  await rejectsFact(
    user,
    auth,
    buildFact(TEST_ENTITY_UUID, { source_type: 'bad_type' }),
    /source_type must be one of/,
  )
})

test('wikiSync: accepts v4 source_type values', async () => {
  const auth = buildAuth()
  const user = buildUser(auth)
  const fact = buildFact(TEST_ENTITY_UUID, { source_type: 'librarian_inferred' })
  const request = { auth, data: { dump: buildDumpWithFact(fact) } }
  const validateEntityOwnership = async () => {}
  const fetchMergedDump = async () => ({ generatedAt: Date.now(), entities: {} })
  const upsertData = async () => {}
  const result = await wikiSyncHandler(request as unknown as CallableRequest, {
    upsertData,
    validateEntityOwnership,
    fetchMergedDump,
    getUser: async () => user,
    creditService: defaultCreditService,
  })
  assert.ok(result.remoteDump, 'should return remoteDump')
})

test('wikiSync: rejects float last_accessed_at', async () => {
  const auth = buildAuth()
  const user = buildUser(auth)
  await rejectsFact(
    user,
    auth,
    buildFact(TEST_ENTITY_UUID, { last_accessed_at: 1.5 }),
    /last_accessed_at must be an integer/,
  )
})

test('wikiSync: rejects NaN last_accessed_at', async () => {
  const auth = buildAuth()
  const user = buildUser(auth)
  await rejectsFact(
    user,
    auth,
    buildFact(TEST_ENTITY_UUID, { last_accessed_at: NaN }),
    /last_accessed_at must be an integer/,
  )
})

test('wikiSync: rejects Infinity last_accessed_at', async () => {
  const auth = buildAuth()
  const user = buildUser(auth)
  await rejectsFact(
    user,
    auth,
    buildFact(TEST_ENTITY_UUID, { last_accessed_at: Infinity }),
    /last_accessed_at must be an integer/,
  )
})

test('wikiSync: rejects float access_count', async () => {
  const auth = buildAuth()
  const user = buildUser(auth)
  await rejectsFact(
    user,
    auth,
    buildFact(TEST_ENTITY_UUID, { access_count: 1.5 }),
    /access_count must be a non-negative integer/,
  )
})

test('wikiSync: rejects negative access_count', async () => {
  const auth = buildAuth()
  const user = buildUser(auth)
  await rejectsFact(
    user,
    auth,
    buildFact(TEST_ENTITY_UUID, { access_count: -1 }),
    /access_count must be a non-negative integer/,
  )
})

test('wikiSync: accepts fact with null optional fields', async () => {
  const auth = buildAuth()
  const user = buildUser(auth)
  const fact = buildFact(TEST_ENTITY_UUID, {
    source_type: null,
    last_accessed_at: null,
    access_count: null,
    deleted_at: null,
  })
  const request = { auth, data: { dump: buildDumpWithFact(fact) } }
  const validateEntityOwnership = async () => {}
  const fetchMergedDump = async () => ({ generatedAt: Date.now(), entities: {} })
  const upsertData = async () => {}
  const result = await wikiSyncHandler(request as unknown as CallableRequest, {
    upsertData,
    validateEntityOwnership,
    fetchMergedDump,
    getUser: async () => user,
    creditService: defaultCreditService,
  })
  assert.ok(result.remoteDump, 'should return remoteDump')
})

test('wikiSync: accepts fact with valid optional fields set', async () => {
  const auth = buildAuth()
  const user = buildUser(auth)
  const fact = buildFact(TEST_ENTITY_UUID, {
    source_type: 'user_stated',
    last_accessed_at: 1000000,
    access_count: 5,
  })
  const request = { auth, data: { dump: buildDumpWithFact(fact) } }
  const validateEntityOwnership = async () => {}
  const fetchMergedDump = async () => ({ generatedAt: Date.now(), entities: {} })
  const upsertData = async () => {}
  const result = await wikiSyncHandler(request as unknown as CallableRequest, {
    upsertData,
    validateEntityOwnership,
    fetchMergedDump,
    getUser: async () => user,
    creditService: defaultCreditService,
  })
  assert.ok(result.remoteDump, 'should return remoteDump')
})

const ENTITY_A = '00000000-0000-0000-0000-000000000010'
const ENTITY_B = '00000000-0000-0000-0000-000000000011'

// These tests verify that wikiSyncHandler correctly passes through multi-entity
// fetchMergedDump results (including tombstones) in the remoteDump.  The injected
// fetchMergedDump simulates what the real window-function SQL queries would return.
test('wikiSync: remoteDump includes tombstones from multiple entities', async () => {
  const auth = buildAuth()
  const user = buildUser(auth)

  const multiEntityDump = {
    generatedAt: Date.now(),
    entities: {
      [ENTITY_A]: {
        facts: [
          {
            id: 'fa1',
            entity_id: ENTITY_A,
            title: 'Deleted Fact',
            body: 'was here',
            confidence: 'inferred',
            tags: [],
            source_ref: null,
            source_hash: null,
            created_at: 100,
            updated_at: 200,
            deleted_at: 200, // tombstone
          },
        ],
        tasks: [],
        events: [],
      },
      [ENTITY_B]: {
        facts: [
          {
            id: 'fb1',
            entity_id: ENTITY_B,
            title: 'Live Fact',
            body: 'still here',
            confidence: 'certain',
            tags: [],
            source_ref: null,
            source_hash: null,
            created_at: 100,
            updated_at: 150,
            deleted_at: null,
          },
        ],
        tasks: [],
        events: [],
      },
    },
  }

  const importDump = {
    generatedAt: Date.now(),
    entities: {
      [ENTITY_A]: { facts: [], tasks: [], events: [] },
      [ENTITY_B]: { facts: [], tasks: [], events: [] },
    },
  }

  const result = await wikiSyncHandler(
    { auth, data: { dump: importDump } } as unknown as CallableRequest,
    {
      upsertData: async () => {},
      validateEntityOwnership: async () => {},
      fetchMergedDump: async () => multiEntityDump,
      getUser: async () => user,
      creditService: defaultCreditService,
    },
  )

  // Both entities must be in remoteDump
  assert.ok(result.remoteDump.entities[ENTITY_A], 'entity A must be in remoteDump')
  assert.ok(result.remoteDump.entities[ENTITY_B], 'entity B must be in remoteDump')

  // Tombstone must be propagated for entity A
  const tombstone = result.remoteDump.entities[ENTITY_A]?.facts?.[0]
  assert.ok(tombstone, 'tombstone fact must be included')
  assert.equal(tombstone.deleted_at, 200, 'tombstone deleted_at must be preserved')

  // Live fact from entity B must be present
  const liveFact = result.remoteDump.entities[ENTITY_B]?.facts?.[0]
  assert.ok(liveFact, 'live fact must be included')
  assert.equal(liveFact.deleted_at, null, 'live fact must not be deleted')
})

test('wikiSync: fetchMergedDump is called with all entity ids from the dump', async () => {
  const auth = buildAuth()
  const user = buildUser(auth)

  const calledWith: string[][] = []
  const fakeFetchMergedDump = async (entityIds: string[]) => {
    calledWith.push([...entityIds])
    return { generatedAt: Date.now(), entities: {} }
  }

  const importDump = {
    generatedAt: Date.now(),
    entities: {
      [ENTITY_A]: { facts: [], tasks: [], events: [] },
      [ENTITY_B]: { facts: [], tasks: [], events: [] },
    },
  }

  await wikiSyncHandler({ auth, data: { dump: importDump } } as unknown as CallableRequest, {
    upsertData: async () => {},
    validateEntityOwnership: async () => {},
    fetchMergedDump: fakeFetchMergedDump,
    getUser: async () => user,
    creditService: defaultCreditService,
  })

  assert.equal(calledWith.length, 1, 'fetchMergedDump must be called exactly once')
  const passedIds = calledWith[0]
  assert.ok(passedIds.includes(ENTITY_A), 'entity A must be passed to fetchMergedDump')
  assert.ok(passedIds.includes(ENTITY_B), 'entity B must be passed to fetchMergedDump')
})

test('wikiSync: rejects malformed edge (missing required field)', async () => {
  const auth = buildAuth()
  const user = buildUser(auth)

  const badDump = {
    generatedAt: Date.now(),
    entities: {
      [TEST_ENTITY_UUID]: {
        facts: [],
        tasks: [],
        events: [],
        edges: [
          {
            id: 'e1',
            entity_id: TEST_ENTITY_UUID /* missing source_id, target_id, edge_type, created_at */,
          },
        ],
      },
    },
  }
  const request = { auth, data: { dump: badDump } }
  await assert.rejects(
    () =>
      wikiSyncHandler(request as unknown as CallableRequest, {
        getUser: async () => user,
        creditService: defaultCreditService,
      }),
    (err: HttpsError) => {
      assert.equal(err.code, 'invalid-argument')
      assert.match(err.message, /edges\[0\]\.source_id must be a non-empty string/)
      return true
    },
  )
})

test('wikiSync: rejects edge with mismatched entity_id', async () => {
  const auth = buildAuth()
  const user = buildUser(auth)

  const badDump = {
    generatedAt: Date.now(),
    entities: {
      [TEST_ENTITY_UUID]: {
        facts: [],
        tasks: [],
        events: [],
        edges: [
          {
            id: 'e1',
            entity_id: '00000000-0000-0000-0000-000000000099',
            source_id: 'fact-1',
            target_id: 'fact-2',
            edge_type: 'relates_to',
            created_at: 1000,
          },
        ],
      },
    },
  }
  const request = { auth, data: { dump: badDump } }
  await assert.rejects(
    () =>
      wikiSyncHandler(request as unknown as CallableRequest, {
        getUser: async () => user,
        creditService: defaultCreditService,
      }),
    (err: HttpsError) => {
      assert.equal(err.code, 'invalid-argument')
      assert.match(err.message, /edges\[0\]\.entity_id must match the entity key/)
      return true
    },
  )
})

test('wikiSync: rejects too many edges per entity', async () => {
  const auth = buildAuth()
  const user = buildUser(auth)

  const tooManyEdges = Array.from({ length: 501 }, (_, i) => ({
    id: `edge-${i}`,
    entity_id: TEST_ENTITY_UUID,
    source_id: 'fact-1',
    target_id: 'fact-2',
    edge_type: 'relates_to',
    created_at: 1000,
  }))
  const badDump = {
    generatedAt: Date.now(),
    entities: {
      [TEST_ENTITY_UUID]: { facts: [], tasks: [], events: [], edges: tooManyEdges },
    },
  }
  const request = { auth, data: { dump: badDump } }
  await assert.rejects(
    () =>
      wikiSyncHandler(request as unknown as CallableRequest, {
        getUser: async () => user,
        creditService: defaultCreditService,
      }),
    (err: HttpsError) => {
      assert.equal(err.code, 'invalid-argument')
      assert.match(err.message, /more than 500 edges/)
      return true
    },
  )
})

test('wikiSync: accepts valid dump with edges and forwards them to upsertData', async () => {
  const auth = buildAuth()
  const user = buildUser(auth)

  let capturedDump: MemoryDump | null = null
  const upsertData = async (dump: MemoryDump) => {
    capturedDump = dump
  }
  const validateEntityOwnership = async () => {
    /* ownership validated by test setup */
  }
  const fetchMergedDump = async () => ({ generatedAt: Date.now(), entities: {} })

  const dump = buildDump() as MemoryDump
  ;(dump.entities[TEST_ENTITY_UUID] as unknown as Record<string, unknown>).edges = [
    {
      id: 'edge-1',
      entity_id: TEST_ENTITY_UUID,
      source_id: 'fact-1',
      target_id: 'fact-2',
      edge_type: 'relates_to',
      created_at: 1000000,
    },
  ]

  await wikiSyncHandler({ auth, data: { dump } } as unknown as CallableRequest, {
    upsertData,
    validateEntityOwnership,
    fetchMergedDump,
    getUser: async () => user,
    creditService: defaultCreditService,
  })

  assert.equal(capturedDump!.entities[TEST_ENTITY_UUID].edges?.length, 1)
  assert.equal(capturedDump!.entities[TEST_ENTITY_UUID].edges?.[0].id, 'edge-1')
})

test('wikiSync: accepts dump without edges field (backward compatible)', async () => {
  const auth = buildAuth()
  const user = buildUser(auth)
  const upserted: unknown[] = []
  const upsertEntries = async (entries: unknown[]) => {
    upserted.push(...entries)
  }
  const validateEntityOwnership = async () => {}
  const fetchMergedDump = async () => ({ generatedAt: Date.now(), entities: {} })

  await wikiSyncHandler({ auth, data: { dump: buildDump() } } as unknown as CallableRequest, {
    upsertEntries,
    validateEntityOwnership,
    fetchMergedDump,
    getUser: async () => user,
    creditService: defaultCreditService,
  })
  assert.equal(upserted.length, 1)
})

test('wikiSync: ontology bundle round-trips through upsertData/fetchMergedDump unchanged', async () => {
  const auth = buildAuth()
  const user = buildUser(auth)

  const dumpWithOntology: MemoryDump = {
    generatedAt: Date.now(),
    entities: {
      [TEST_ENTITY_UUID]: {
        facts: [],
        tasks: [],
        events: [],
        ontology: { mode: 'emergent', manifest: { node_types: [], edge_types: [] } },
      },
    },
  }

  let receivedOntology: unknown
  const upsertData = async (dump: MemoryDump) => {
    receivedOntology = dump.entities[TEST_ENTITY_UUID]?.ontology
  }
  const validateEntityOwnership = async () => {}
  const fetchMergedDump = async () => dumpWithOntology

  const request = { auth, data: { dump: dumpWithOntology } }
  const result = await wikiSyncHandler(request as unknown as CallableRequest, {
    upsertData,
    validateEntityOwnership,
    fetchMergedDump,
    getUser: async () => user,
    creditService: defaultCreditService,
  })

  assert.deepEqual(receivedOntology, {
    mode: 'emergent',
    manifest: { node_types: [], edge_types: [] },
  })
  assert.deepEqual(result.remoteDump.entities[TEST_ENTITY_UUID]?.ontology, {
    mode: 'emergent',
    manifest: { node_types: [], edge_types: [] },
  })
})

test('wikiSync: ontology mode off with null manifest round-trips unchanged', async () => {
  const auth = buildAuth()
  const user = buildUser(auth)

  const dumpWithOffOntology: MemoryDump = {
    generatedAt: Date.now(),
    entities: {
      [TEST_ENTITY_UUID]: {
        facts: [],
        tasks: [],
        events: [],
        ontology: { mode: 'off', manifest: null },
      },
    },
  }

  let receivedOntology: unknown
  const upsertData = async (dump: MemoryDump) => {
    receivedOntology = dump.entities[TEST_ENTITY_UUID]?.ontology
  }
  const validateEntityOwnership = async () => {}
  const fetchMergedDump = async () => dumpWithOffOntology

  const request = { auth, data: { dump: dumpWithOffOntology } }
  const result = await wikiSyncHandler(request as unknown as CallableRequest, {
    upsertData,
    validateEntityOwnership,
    fetchMergedDump,
    getUser: async () => user,
    creditService: defaultCreditService,
  })

  assert.deepEqual(receivedOntology, { mode: 'off', manifest: null })
  assert.deepEqual(result.remoteDump.entities[TEST_ENTITY_UUID]?.ontology, {
    mode: 'off',
    manifest: null,
  })
})

test('wikiSync: rejects ontology bundles with malformed manifest entries', async () => {
  const auth = buildAuth()
  const user = buildUser(auth)

  const dumpWithBadNodeType = {
    generatedAt: Date.now(),
    entities: {
      [TEST_ENTITY_UUID]: {
        facts: [],
        tasks: [],
        events: [],
        ontology: { mode: 'emergent', manifest: { node_types: [null], edge_types: [] } },
      },
    },
  }

  const request = { auth, data: { dump: dumpWithBadNodeType } }
  await assert.rejects(
    () =>
      wikiSyncHandler(request as unknown as CallableRequest, {
        validateEntityOwnership: async () => {},
        fetchMergedDump: async () => ({ generatedAt: Date.now(), entities: {} }),
        getUser: async () => user,
        creditService: defaultCreditService,
      }),
    (err: HttpsError) => {
      assert.equal(err.code, 'invalid-argument')
      assert.match(err.message, /node_types\[0\]/)
      return true
    },
  )
})

test('wikiSync: rejects an ontology bundle with an invalid mode', async () => {
  const auth = buildAuth()
  const user = buildUser(auth)

  const dumpWithBadOntology = {
    generatedAt: Date.now(),
    entities: {
      [TEST_ENTITY_UUID]: {
        facts: [],
        tasks: [],
        events: [],
        ontology: { mode: 'not-a-real-mode', manifest: { node_types: [], edge_types: [] } },
      },
    },
  }

  const request = { auth, data: { dump: dumpWithBadOntology } }
  await assert.rejects(
    () =>
      wikiSyncHandler(request as unknown as CallableRequest, {
        validateEntityOwnership: async () => {},
        fetchMergedDump: async () => ({ generatedAt: Date.now(), entities: {} }),
        getUser: async () => user,
        creditService: defaultCreditService,
      }),
    (err: HttpsError) => {
      assert.equal(err.code, 'invalid-argument')
      return true
    },
  )
})

// ---------------------------------------------------------------------------
// Deletion propagation (#955): docs/superpowers/specs/2026-12-07-wiki-deletion-propagation-design.md
// ---------------------------------------------------------------------------

type Row = Record<string, unknown>
type MutableBundle = { facts: Row[]; tasks: Row[]; events: Row[] }

function deletionDump() {
  const dump = buildDump()
  const bundle = dump.entities[TEST_ENTITY_UUID] as unknown as MutableBundle
  bundle.facts.push({
    id: 'fact-dead',
    entity_id: TEST_ENTITY_UUID,
    title: '',
    body: '',
    confidence: 'inferred',
    tags: [],
    source_ref: null,
    source_hash: null,
    created_at: 1000000,
    updated_at: 1000005,
    deleted_at: 1000005,
  })
  bundle.tasks.push({
    id: 'task-dead',
    entity_id: TEST_ENTITY_UUID,
    description: '',
    status: 'pending',
    priority: 1,
    created_at: 1000000,
    updated_at: 1000005,
    resolved_at: null,
    deleted_at: 1000005,
  })
  bundle.events.push({
    id: 'event-forgotten',
    entity_id: TEST_ENTITY_UUID,
    event_type: 'observation',
    summary: '',
    created_at: 1000000,
    forgotten_at: 1000005,
  })
  return dump
}

async function runSync(data: unknown) {
  const auth = buildAuth()
  const user = buildUser(auth)
  let stored: MemoryDump | undefined
  const fetchCalls: unknown[][] = []
  await wikiSyncHandler({ auth, data } as CallableRequest, {
    upsertData: async (dump) => {
      stored = dump
    },
    validateEntityOwnership: async () => {},
    fetchMergedDump: async (...args) => {
      fetchCalls.push(args)
      return { generatedAt: Date.now(), entities: {} }
    },
    getUser: async () => user,
    creditService: defaultCreditService,
  })
  return { stored: stored!, fetchCalls }
}

test('wikiSync: accepts hollow tombstones and forgotten events (blank text allowed)', async () => {
  const { stored } = await runSync({ dump: deletionDump() })
  const bundle = stored.entities[TEST_ENTITY_UUID]
  assert.equal(bundle.facts.find((f) => f.id === 'fact-dead')?.deleted_at, 1000005)
  assert.equal(bundle.events.find((e) => e.id === 'event-forgotten')?.forgotten_at, 1000005)
})

test('wikiSync: still rejects blank text on live rows', async () => {
  const dump = buildDump()
  ;(dump.entities[TEST_ENTITY_UUID].facts[0] as Record<string, unknown>).title = ''
  await assert.rejects(runSync({ dump }), (err: unknown) => err instanceof HttpsError)
  const dump2 = buildDump()
  ;(dump2.entities[TEST_ENTITY_UUID].events[0] as Record<string, unknown>).summary = ''
  await assert.rejects(runSync({ dump: dump2 }), (err: unknown) => err instanceof HttpsError)
})

test('wikiSync: rejects a non-integer forgotten_at', async () => {
  const dump = deletionDump()
  ;(dump.entities[TEST_ENTITY_UUID].events[1] as Record<string, unknown>).forgotten_at = 1.5
  await assert.rejects(runSync({ dump }), /forgotten_at must be an integer or null/)
})

test('wikiSync: hollows tombstone text server-side even when a client sends it', async () => {
  const dump = deletionDump()
  const bundle = dump.entities[TEST_ENTITY_UUID] as unknown as MutableBundle
  Object.assign(bundle.facts[1], {
    title: 'secret',
    body: 'secret',
    tags: ['x'],
    source_ref: 'doc',
  })
  bundle.tasks[1].description = 'secret'
  bundle.events[1].summary = 'secret'
  const { stored } = await runSync({ dump })
  const out = stored.entities[TEST_ENTITY_UUID]
  const dead = out.facts.find((f) => f.id === 'fact-dead')!
  assert.deepEqual([dead.title, dead.body, dead.tags, dead.source_ref], ['', '', [], null])
  assert.equal(out.tasks.find((t) => t.id === 'task-dead')?.description, '')
  assert.equal(out.events.find((e) => e.id === 'event-forgotten')?.summary, '')
  // Live rows are untouched.
  assert.equal(out.facts.find((f) => f.id === 'fact-1')?.body, 'Some body')
  assert.ok(!JSON.stringify(stored).includes('secret'))
})

test('wikiSync: caps live rows and tombstones separately', async () => {
  const fact = (i: number, deleted: boolean) => ({
    id: `f-${deleted ? 'd' : 'l'}-${i}`,
    entity_id: TEST_ENTITY_UUID,
    title: deleted ? '' : 'T',
    body: deleted ? '' : 'B',
    confidence: 'inferred',
    tags: [],
    created_at: 1,
    updated_at: 2,
    deleted_at: deleted ? 2 : null,
  })
  const withFacts = (facts: unknown[]) => ({
    dump: {
      generatedAt: Date.now(),
      entities: { [TEST_ENTITY_UUID]: { facts, tasks: [], events: [] } },
    },
  })
  const live500 = Array.from({ length: 500 }, (_, i) => fact(i, false))
  // A burst of deletes (e.g. a document re-ingest) must not wedge sync: tombstones get a
  // much larger cap than live rows.
  const dead5000 = Array.from({ length: 5000 }, (_, i) => fact(i, true))
  await runSync(withFacts([...live500, ...dead5000]))
  await assert.rejects(runSync(withFacts([...live500, fact(999, false)])), /more than 500 facts/)
  await assert.rejects(
    runSync(withFacts([...dead5000, fact(9999, true)])),
    /more than 5000 deleted facts/,
  )
})

test('wikiSync: forgotten events are returned only to forgottenEvents clients', async () => {
  const legacy = await runSync({ dump: buildDump() })
  assert.equal(
    (legacy.fetchCalls[0][2] as { includeForgottenEvents?: boolean }).includeForgottenEvents,
    false,
  )
  const capable = await runSync({ dump: buildDump(), capabilities: { forgottenEvents: true } })
  assert.equal(
    (capable.fetchCalls[0][2] as { includeForgottenEvents?: boolean }).includeForgottenEvents,
    true,
  )
  // Live uploads are passed through so their tombstones come back outside the cap.
  assert.deepEqual(capable.fetchCalls[0][2], {
    includeForgottenEvents: true,
    ...liveIdsInDump(buildDump() as unknown as MemoryDump),
  })
})

test('parseCapabilities: anything but forgottenEvents === true is a legacy client', () => {
  assert.deepEqual(parseCapabilities({}), { forgottenEvents: false })
  assert.deepEqual(parseCapabilities({ capabilities: { forgottenEvents: 'yes' } }), {
    forgottenEvents: false,
  })
  assert.deepEqual(parseCapabilities(null), { forgottenEvents: false })
  assert.deepEqual(parseCapabilities({ capabilities: { forgottenEvents: true } }), {
    forgottenEvents: true,
  })
})

test('hollowDeletedForStorage: leaves live rows and other bundle fields as they are', () => {
  const dump = buildDump() as unknown as MemoryDump
  const out = hollowDeletedForStorage(dump)
  assert.deepEqual(out, dump)
})

test('dedupeEventsById: one row per id, a forgotten copy wins over a live one', () => {
  const live = { id: 'e1', summary: 's', forgotten_at: null }
  const forgotten = { id: 'e1', summary: '', forgotten_at: 9 }
  const other = { id: 'e2', summary: 't' }
  assert.deepEqual(dedupeEventsById([live, forgotten, other]), [forgotten, other])
  assert.deepEqual(dedupeEventsById([forgotten, live]), [forgotten])
  assert.deepEqual(dedupeEventsById([other, other]), [other])
})

test('liveIdsInDump: collects live fact and task ids across entities, skipping tombstones', () => {
  const dump = {
    generatedAt: 1,
    entities: {
      a: {
        facts: [
          { id: 'f1', deleted_at: null },
          { id: 'f2', deleted_at: 5 },
        ],
        tasks: [{ id: 't1' }],
        events: [{ id: 'e1' }, { id: 'e2', forgotten_at: 3 }],
      },
      b: { facts: [{ id: 'f3' }], tasks: [{ id: 't2', deleted_at: 7 }], events: [] },
    },
  } as unknown as MemoryDump
  assert.deepEqual(liveIdsInDump(dump), {
    liveFactIds: ['f1', 'f3'],
    liveTaskIds: ['t1'],
    liveEventIds: ['e1'],
  })
})

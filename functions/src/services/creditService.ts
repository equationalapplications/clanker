import { eq, sql, and, or, isNull, gt, ne, like, inArray } from 'drizzle-orm'
import * as logger from 'firebase-functions/logger'
import type { NodePgDatabase } from 'drizzle-orm/node-postgres'
import { getDb } from '../db/cloudSql.js'
import { subscriptions, creditTransactions, creditSpendEvents } from '../db/schema.js'
import type { TransactionType } from '../db/schema.js'
import type * as schema from '../db/schema.js'
import {
  FIRST_PURCHASE_MULTIPLIER,
  TRIAL_ELIGIBLE_SIGNUP_AMOUNT,
  TRIAL_CLAIM_DAYS,
  TRIAL_DAILY_CLAIM_AMOUNT,
} from '../constants/credits.js'

type DbTx = NodePgDatabase<typeof schema>

export type CreditSpendAllocation = {
  transactionId: string
  amount: number
}

const UNIQUE_VIOLATION_CODE = '23505'

class InsufficientCreditsError extends Error {
  constructor() {
    super('Insufficient credits')
    this.name = 'InsufficientCreditsError'
  }
}

function isUniqueViolation(error: unknown): error is { code: string } {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: string }).code === UNIQUE_VIOLATION_CODE
  )
}

export function assertIdempotentDeltaMatch(params: {
  requestedDelta: number
  existingDelta: number | null
  reason: string
  referenceId: string
}): void {
  const { requestedDelta, existingDelta, reason, referenceId } = params
  if (existingDelta === null) {
    throw new Error(
      `Idempotency validation missing transaction for reason "${reason}" and referenceId "${referenceId}".`,
    )
  }
  if (existingDelta !== requestedDelta) {
    throw new Error(
      `Idempotency delta mismatch for reason "${reason}" and referenceId "${referenceId}".`,
    )
  }
}

// drizzle-orm 0.45.2 returns bare sql<> aggregates (SUM/MIN) as strings at runtime
// even when typed as number/Date, so every aggregate read must be coerced before
// use. A string-coerced nextExpiryDate fails the instanceof Date gate below,
// which makes .set({nextExpiryDate}) throw and roll back the whole transaction.
function coerceAggregateNumber(value: unknown): number {
  if (value === null || value === undefined) return 0
  const n = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(n) ? n : 0
}

function coerceAggregateDate(value: unknown): Date | null {
  if (value === null || value === undefined) return null
  const d = value instanceof Date ? value : new Date(String(value))
  return Number.isNaN(d.getTime()) ? null : d
}

async function syncSubscriptionCache(tx: DbTx, userId: string): Promise<number> {
  const totalResult = await tx
    .select({
      total: sql<number>`GREATEST(COALESCE(SUM(${creditTransactions.remainingBalance}), 0), 0)`,
    })
    .from(creditTransactions)
    .where(
      and(
        eq(creditTransactions.userId, userId),
        or(isNull(creditTransactions.expiresAt), gt(creditTransactions.expiresAt, sql`NOW()`)),
      ),
    )
    .limit(1)

  const nextExpiryResult = await tx
    .select({ minExpiry: sql<Date | null>`MIN(${creditTransactions.expiresAt})` })
    .from(creditTransactions)
    .where(
      and(
        eq(creditTransactions.userId, userId),
        gt(creditTransactions.remainingBalance, 0),
        gt(creditTransactions.expiresAt, sql`NOW()`),
      ),
    )

  const total = coerceAggregateNumber(totalResult[0]?.total)
  const nextExpiry = coerceAggregateDate(nextExpiryResult[0]?.minExpiry)

  const existingSubscription = await tx
    .select({
      currentCredits: subscriptions.currentCredits,
      nextExpiryDate: subscriptions.nextExpiryDate,
    })
    .from(subscriptions)
    .where(eq(subscriptions.userId, userId))
    .limit(1)

  const cached = existingSubscription[0] ?? null
  const expiryMatches =
    (cached?.nextExpiryDate === null && nextExpiry === null) ||
    (cached?.nextExpiryDate instanceof Date &&
      nextExpiry instanceof Date &&
      cached.nextExpiryDate.getTime() === nextExpiry.getTime())

  if (!cached) {
    await tx
      .insert(subscriptions)
      .values({ userId })
      .onConflictDoNothing({ target: subscriptions.userId })
  }

  if (!cached || cached.currentCredits !== total || !expiryMatches) {
    await tx
      .update(subscriptions)
      .set({
        currentCredits: total,
        nextExpiryDate: nextExpiry,
        updatedAt: new Date(),
      })
      .where(eq(subscriptions.userId, userId))
  }

  return total
}

interface CreditServiceDeps {
  getDb: typeof getDb
}

export const TRIAL_DAILY_REASON = 'trial_daily'
const trialDayReference = (dayIndex: number) => `trial_day_${dayIndex}`

export type TrialStatus = {
  /** Account is inside its daily-claim window. */
  eligible: boolean
  /** Today's claim has not been taken yet. */
  claimableNow: boolean
  /** 0-based day since signup, or null when not eligible. */
  dayIndex: number | null
  /** Claim days left including today. */
  daysRemaining: number
}

export const createCreditService = (deps: CreditServiceDeps = { getDb }) => {
  const service = {
    async getCredits(userId: string): Promise<number> {
      const db = await deps.getDb()
      return await db.transaction(async (tx: DbTx) => {
        return syncSubscriptionCache(tx, userId)
      })
    },

    async getGrantedTotal(userId: string): Promise<number> {
      const db = await deps.getDb()
      const rows = await db
        .select({ total: sql<string>`COALESCE(SUM(${creditTransactions.initialAmount}), 0)` })
        .from(creditTransactions)
        .where(
          and(
            eq(creditTransactions.userId, userId),
            gt(creditTransactions.remainingBalance, 0),
            or(isNull(creditTransactions.expiresAt), gt(creditTransactions.expiresAt, sql`NOW()`)),
          ),
        )
      return Number(rows[0]?.total ?? 0)
    },

    async spendCredits(
      userId: string,
      amount: number,
      reason: string,
    ): Promise<CreditSpendAllocation[] | null> {
      // Runtime backstop for the compile-time required param — a JS caller or a
      // future refactor dropping the arg must fail loudly, never write an
      // unattributed spend. NOT NULL alone would still admit a blank string, so
      // whitespace-only counts as missing, and the ledger gets the trimmed value.
      const normalizedReason = typeof reason === 'string' ? reason.trim() : ''
      if (!normalizedReason) {
        throw new Error('spendCredits requires a non-empty reason')
      }
      const db = await deps.getDb()
      try {
        return await db.transaction(
          async (tx: DbTx) => {
            // Ensure a subscriptions row exists and lock it to serialize concurrent spends.
            // Without the row, a SELECT FOR UPDATE returns no rows and no lock is taken.
            await tx
              .insert(subscriptions)
              .values({ userId })
              .onConflictDoNothing({ target: subscriptions.userId })

            await tx
              .select({ userId: subscriptions.userId })
              .from(subscriptions)
              .where(eq(subscriptions.userId, userId))
              .limit(1)
              .for('update')

            // Check net active balance — accounts for negative adjustCredits rows (e.g. Stripe refunds).
            const netResult = await tx
              .select({
                total: sql<number>`GREATEST(COALESCE(SUM(${creditTransactions.remainingBalance}), 0), 0)`,
              })
              .from(creditTransactions)
              .where(
                and(
                  eq(creditTransactions.userId, userId),
                  or(
                    isNull(creditTransactions.expiresAt),
                    gt(creditTransactions.expiresAt, sql`NOW()`),
                  ),
                ),
              )
              .limit(1)

            if (coerceAggregateNumber(netResult[0]?.total) < amount) {
              throw new InsufficientCreditsError()
            }

            const rows = await tx
              .select({
                id: creditTransactions.id,
                remainingBalance: creditTransactions.remainingBalance,
              })
              .from(creditTransactions)
              .where(
                and(
                  eq(creditTransactions.userId, userId),
                  gt(creditTransactions.remainingBalance, 0),
                  or(
                    isNull(creditTransactions.expiresAt),
                    gt(creditTransactions.expiresAt, sql`NOW()`),
                  ),
                ),
              )
              .orderBy(sql`${creditTransactions.expiresAt} NULLS LAST`, creditTransactions.id)
              .for('update')

            let remaining = amount
            const allocations: CreditSpendAllocation[] = []
            for (const row of rows) {
              if (remaining <= 0) break
              const take = Math.min(Number(row.remainingBalance), remaining)
              await tx
                .update(creditTransactions)
                .set({ remainingBalance: sql`${creditTransactions.remainingBalance} - ${take}` })
                .where(eq(creditTransactions.id, row.id))
              allocations.push({ transactionId: row.id, amount: take })
              remaining -= take
            }

            if (remaining > 0 || allocations.length === 0) {
              // Net balance passed under lock but rows could not cover it — should be unreachable.
              logger.warn('spendCredits: net balance sufficient but rows could not cover amount', {
                userId,
                amount,
                net: netResult[0]?.total,
              })
              throw new InsufficientCreditsError()
            }

            // Attribution ledger — written inside the same transaction so it
            // commits, and rolls back, atomically with the spend itself.
            await tx.insert(creditSpendEvents).values({ userId, amount, reason: normalizedReason })

            await syncSubscriptionCache(tx, userId)

            return allocations
          },
          { isolationLevel: 'read committed' },
        )
      } catch (error) {
        if (error instanceof InsufficientCreditsError) {
          return null
        }
        throw error
      }
    },

    async addCredits(
      userId: string,
      amount: number,
      expiresAt: Date | null,
      transactionType: TransactionType,
      referenceId?: string,
    ): Promise<void> {
      const db = await deps.getDb()
      await db.transaction(async (tx: DbTx) => {
        if (referenceId) {
          try {
            await tx.insert(creditTransactions).values({
              userId,
              delta: amount,
              reason: transactionType,
              referenceId,
              initialAmount: amount,
              remainingBalance: amount,
              transactionType,
              expiresAt,
            })
          } catch (error) {
            if (isUniqueViolation(error)) {
              const existing = await tx
                .select({ delta: creditTransactions.delta })
                .from(creditTransactions)
                .where(
                  and(
                    eq(creditTransactions.userId, userId),
                    eq(creditTransactions.reason, transactionType),
                    eq(creditTransactions.referenceId, referenceId),
                  ),
                )
                .limit(1)

              assertIdempotentDeltaMatch({
                requestedDelta: amount,
                existingDelta: existing[0]?.delta ?? null,
                reason: transactionType,
                referenceId,
              })

              await syncSubscriptionCache(tx, userId)
              return
            }
            throw error
          }
        } else {
          await tx.insert(creditTransactions).values({
            userId,
            delta: amount,
            reason: transactionType,
            initialAmount: amount,
            remainingBalance: amount,
            transactionType,
            expiresAt,
          })
        }

        await syncSubscriptionCache(tx, userId)
      })
    },

    async setCredits(
      userId: string,
      amount: number,
      reason: string,
      referenceId: string,
    ): Promise<void> {
      const db = await deps.getDb()
      await db.transaction(async (tx: DbTx) => {
        // Serialize against concurrent setCredits and spendCredits calls for this user.
        await tx
          .insert(subscriptions)
          .values({ userId })
          .onConflictDoNothing({ target: subscriptions.userId })

        await tx
          .select({ userId: subscriptions.userId })
          .from(subscriptions)
          .where(eq(subscriptions.userId, userId))
          .limit(1)
          .for('update')

        const inserted = await tx
          .insert(creditTransactions)
          .values({
            userId,
            delta: amount,
            reason,
            referenceId,
            initialAmount: amount,
            remainingBalance: amount,
            transactionType: 'legacy',
            expiresAt: null,
          })
          .onConflictDoNothing()
          .returning({ id: creditTransactions.id })

        if (inserted.length === 0) {
          const existing = await tx
            .select({ delta: creditTransactions.delta })
            .from(creditTransactions)
            .where(
              and(
                eq(creditTransactions.userId, userId),
                eq(creditTransactions.reason, reason),
                eq(creditTransactions.referenceId, referenceId),
              ),
            )
            .limit(1)

          assertIdempotentDeltaMatch({
            requestedDelta: amount,
            existingDelta: existing[0]?.delta ?? null,
            reason,
            referenceId,
          })

          await syncSubscriptionCache(tx, userId)
          return
        }

        await tx
          .update(creditTransactions)
          .set({ expiresAt: sql`NOW()` })
          .where(
            and(
              eq(creditTransactions.userId, userId),
              or(
                isNull(creditTransactions.expiresAt),
                gt(creditTransactions.expiresAt, sql`NOW()`),
              ),
              ne(creditTransactions.id, inserted[0].id),
            ),
          )

        await syncSubscriptionCache(tx, userId)
      })
    },

    async refundCredit(userId: string, allocations: CreditSpendAllocation[]): Promise<void> {
      if (allocations.length === 0) {
        return
      }

      const db = await deps.getDb()
      await db.transaction(async (tx: DbTx) => {
        for (const { transactionId, amount } of allocations) {
          // Single atomic UPDATE: expiry guard lives in the WHERE clause so the
          // SELECT-then-UPDATE race (a concurrent renewal expiring the row between the two ops) cannot occur.
          const updated = await tx
            .update(creditTransactions)
            .set({ remainingBalance: sql`${creditTransactions.remainingBalance} + ${amount}` })
            .where(
              and(
                eq(creditTransactions.id, transactionId),
                eq(creditTransactions.userId, userId),
                or(
                  isNull(creditTransactions.expiresAt),
                  gt(creditTransactions.expiresAt, sql`NOW()`),
                ),
              ),
            )
            .returning({ id: creditTransactions.id })

          if (updated.length === 0) {
            // Original row expired between spend and refund (e.g. subscription renewal expired the pool).
            // Insert a non-expiring compensation so credits remain accessible to the user.
            await tx.insert(creditTransactions).values({
              userId,
              delta: amount,
              reason: 'refund_compensation',
              initialAmount: amount,
              remainingBalance: amount,
              transactionType: 'legacy',
              expiresAt: null,
            })
          }
        }

        await syncSubscriptionCache(tx, userId)
      })
    },

    async renewSubscriptionCredits(
      userId: string,
      amount: number,
      expiresAt: Date,
      referenceId: string,
    ): Promise<boolean> {
      const db = await deps.getDb()
      return await db.transaction(async (tx: DbTx) => {
        // Insert first — this is the atomic idempotency guard (spec: check before any writes).
        const inserted = await tx
          .insert(creditTransactions)
          .values({
            userId,
            delta: amount,
            reason: 'subscription',
            referenceId,
            initialAmount: amount,
            remainingBalance: amount,
            transactionType: 'subscription',
            expiresAt,
          })
          .onConflictDoNothing()
          .returning({ id: creditTransactions.id })

        if (inserted.length === 0) {
          return false
        }

        // Expire previous subscription credits using DB clock, excluding the row just inserted.
        await tx
          .update(creditTransactions)
          .set({ expiresAt: sql`NOW()` })
          .where(
            and(
              eq(creditTransactions.userId, userId),
              eq(creditTransactions.transactionType, 'subscription'),
              gt(creditTransactions.expiresAt, sql`NOW()`),
              ne(creditTransactions.id, inserted[0].id),
            ),
          )

        await syncSubscriptionCache(tx, userId)
        return true
      })
    },

    /**
     * Grants a paid purchase (subscription cycle or pack), doubling it when it
     * is the user's first paid grant. The bonus decision and the insert run in
     * one transaction under a lock on the user's subscriptions row, so two
     * first purchases processed at once can't both be doubled.
     *
     * Idempotent per (userId, kind, referenceId): a retry returns the stored
     * amount instead of recomputing the bonus. Lookup errors throw so the
     * provider retries rather than granting a silently reduced amount.
     */
    async grantPaidCredits(params: {
      userId: string
      baseAmount: number
      expiresAt: Date
      kind: 'subscription' | 'one_time'
      referenceId: string
    }): Promise<{ granted: boolean; amount: number }> {
      const { userId, baseAmount, expiresAt, kind, referenceId } = params
      const db = await deps.getDb()
      return await db.transaction(async (tx: DbTx) => {
        await tx
          .insert(subscriptions)
          .values({ userId })
          .onConflictDoNothing({ target: subscriptions.userId })
        await tx
          .select({ userId: subscriptions.userId })
          .from(subscriptions)
          .where(eq(subscriptions.userId, userId))
          .limit(1)
          .for('update')

        const existing = await tx
          .select({ initialAmount: creditTransactions.initialAmount })
          .from(creditTransactions)
          .where(
            and(
              eq(creditTransactions.userId, userId),
              eq(creditTransactions.reason, kind),
              eq(creditTransactions.referenceId, referenceId),
            ),
          )
          .limit(1)
        if (existing.length > 0) {
          return { granted: false, amount: existing[0].initialAmount ?? baseAmount }
        }

        const prior = await tx
          .select({ id: creditTransactions.id })
          .from(creditTransactions)
          .where(
            and(
              eq(creditTransactions.userId, userId),
              inArray(creditTransactions.transactionType, ['subscription', 'one_time']),
              gt(creditTransactions.delta, 0),
            ),
          )
          .limit(1)
        const amount = prior.length > 0 ? baseAmount : baseAmount * FIRST_PURCHASE_MULTIPLIER

        const inserted = await tx
          .insert(creditTransactions)
          .values({
            userId,
            delta: amount,
            reason: kind,
            referenceId,
            initialAmount: amount,
            remainingBalance: amount,
            transactionType: kind,
            expiresAt,
          })
          .returning({ id: creditTransactions.id })

        if (kind === 'subscription') {
          // A new cycle replaces the previous cycle's Power (same as renewSubscriptionCredits).
          await tx
            .update(creditTransactions)
            .set({ expiresAt: sql`NOW()` })
            .where(
              and(
                eq(creditTransactions.userId, userId),
                eq(creditTransactions.transactionType, 'subscription'),
                gt(creditTransactions.expiresAt, sql`NOW()`),
                ne(creditTransactions.id, inserted[0].id),
              ),
            )
        }

        await syncSubscriptionCache(tx, userId)
        return { granted: true, amount }
      })
    },

    /**
     * True when the user already holds a paid grant (subscription cycle or pack).
     * `excludeReferenceId` ignores the grant being written right now, so a
     * webhook retry computes the same first-purchase bonus as the original try
     * (addCredits rejects a retry whose delta differs from the stored row).
     */
    async hasPaidGrant(userId: string, excludeReferenceId?: string): Promise<boolean> {
      const db = await deps.getDb()
      const conditions = [
        eq(creditTransactions.userId, userId),
        inArray(creditTransactions.transactionType, ['subscription', 'one_time']),
        gt(creditTransactions.delta, 0),
      ]
      if (excludeReferenceId) {
        conditions.push(
          or(
            isNull(creditTransactions.referenceId),
            ne(creditTransactions.referenceId, excludeReferenceId),
          )!,
        )
      }
      const rows = await db
        .select({ id: creditTransactions.id })
        .from(creditTransactions)
        .where(and(...conditions))
        .limit(1)
      return rows.length > 0
    },

    /** Power actually granted for a referenceId (used to claw back refunds exactly). */
    async getGrantAmount(userId: string, referenceId: string): Promise<number | null> {
      const db = await deps.getDb()
      const rows = await db
        .select({ initialAmount: creditTransactions.initialAmount })
        .from(creditTransactions)
        .where(
          and(
            eq(creditTransactions.userId, userId),
            eq(creditTransactions.referenceId, referenceId),
            gt(creditTransactions.delta, 0),
          ),
        )
        .limit(1)
      return rows[0]?.initialAmount ?? null
    },

    /**
     * Daily free-trial claim. Eligible only for accounts whose signup grant is
     * TRIAL_ELIGIBLE_SIGNUP_AMOUNT (older accounts got the larger one-time
     * grant), on days 0..TRIAL_CLAIM_DAYS-1 counted from that grant. One claim
     * per day, enforced by the (user_id, reason, reference_id) unique index.
     */
    async getTrialStatus(userId: string, now: Date = new Date()): Promise<TrialStatus> {
      const db = await deps.getDb()
      const signup = await db
        .select({
          initialAmount: creditTransactions.initialAmount,
          createdAt: creditTransactions.createdAt,
        })
        .from(creditTransactions)
        .where(
          and(
            eq(creditTransactions.userId, userId),
            eq(creditTransactions.reason, 'signup'),
            eq(creditTransactions.referenceId, 'signup'),
          ),
        )
        .limit(1)
      const grant = signup[0]
      if (!grant || grant.initialAmount !== TRIAL_ELIGIBLE_SIGNUP_AMOUNT || !grant.createdAt) {
        return { eligible: false, claimableNow: false, dayIndex: null, daysRemaining: 0 }
      }
      const createdAt =
        grant.createdAt instanceof Date ? grant.createdAt : new Date(grant.createdAt)
      const dayIndex = Math.floor((now.getTime() - createdAt.getTime()) / 86_400_000)
      if (!Number.isFinite(dayIndex) || dayIndex < 0 || dayIndex >= TRIAL_CLAIM_DAYS) {
        return { eligible: false, claimableNow: false, dayIndex: null, daysRemaining: 0 }
      }
      const claimed = await db
        .select({ id: creditTransactions.id })
        .from(creditTransactions)
        .where(
          and(
            eq(creditTransactions.userId, userId),
            eq(creditTransactions.reason, TRIAL_DAILY_REASON),
            eq(creditTransactions.referenceId, trialDayReference(dayIndex)),
          ),
        )
        .limit(1)
      return {
        eligible: true,
        claimableNow: claimed.length === 0,
        dayIndex,
        daysRemaining: TRIAL_CLAIM_DAYS - dayIndex,
      }
    },

    async claimTrialDay(
      userId: string,
      now: Date = new Date(),
    ): Promise<{ claimed: boolean; amount: number; status: TrialStatus }> {
      const status = await service.getTrialStatus(userId, now)
      if (!status.eligible || !status.claimableNow || status.dayIndex === null) {
        return { claimed: false, amount: 0, status }
      }
      const db = await deps.getDb()
      const claimed = await db.transaction(async (tx: DbTx) => {
        const inserted = await tx
          .insert(creditTransactions)
          .values({
            userId,
            delta: TRIAL_DAILY_CLAIM_AMOUNT,
            reason: TRIAL_DAILY_REASON,
            referenceId: trialDayReference(status.dayIndex!),
            initialAmount: TRIAL_DAILY_CLAIM_AMOUNT,
            remainingBalance: TRIAL_DAILY_CLAIM_AMOUNT,
            transactionType: 'signup',
            expiresAt: null,
          })
          .onConflictDoNothing()
          .returning({ id: creditTransactions.id })
        if (inserted.length === 0) return false
        await syncSubscriptionCache(tx, userId)
        return true
      })
      return {
        claimed,
        amount: claimed ? TRIAL_DAILY_CLAIM_AMOUNT : 0,
        status: { ...status, claimableNow: false },
      }
    },

    async getLastProcessedChargeRefundTotal(chargeId: string): Promise<number> {
      const db = await deps.getDb()

      const legacyRows = await db
        .select({ referenceId: creditTransactions.referenceId })
        .from(creditTransactions)
        .where(
          and(
            eq(creditTransactions.reason, 'stripe_refund'),
            eq(creditTransactions.referenceId, chargeId),
          ),
        )
        .limit(1)
      if (legacyRows.length > 0) {
        return Number.MAX_SAFE_INTEGER
      }

      const prefix = `${chargeId}_`
      const rows = await db
        .select({ referenceId: creditTransactions.referenceId })
        .from(creditTransactions)
        .where(
          and(
            eq(creditTransactions.reason, 'stripe_refund'),
            like(creditTransactions.referenceId, `${chargeId}_%`),
          ),
        )

      let maxRefunded = 0
      for (const row of rows) {
        if (!row.referenceId?.startsWith(prefix)) {
          continue
        }
        const refundedAmount = Number(row.referenceId.slice(prefix.length))
        if (Number.isFinite(refundedAmount) && refundedAmount > maxRefunded) {
          maxRefunded = refundedAmount
        }
      }
      return maxRefunded
    },

    async adjustCredits(
      userId: string,
      delta: number,
      reason: string,
      referenceId?: string,
    ): Promise<number> {
      const db = await deps.getDb()
      return await db.transaction(async (tx: DbTx) => {
        if (referenceId) {
          try {
            await tx.insert(creditTransactions).values({
              userId,
              delta,
              reason,
              referenceId,
              initialAmount: Math.abs(delta),
              remainingBalance: delta,
              transactionType: 'legacy',
              expiresAt: null,
            })
          } catch (error) {
            if (isUniqueViolation(error)) {
              const existing = await tx
                .select({ delta: creditTransactions.delta })
                .from(creditTransactions)
                .where(
                  and(
                    eq(creditTransactions.userId, userId),
                    eq(creditTransactions.reason, reason),
                    eq(creditTransactions.referenceId, referenceId),
                  ),
                )
                .limit(1)

              assertIdempotentDeltaMatch({
                requestedDelta: delta,
                existingDelta: existing[0]?.delta ?? null,
                reason,
                referenceId,
              })

              return syncSubscriptionCache(tx, userId)
            }
            throw error
          }
        } else {
          await tx.insert(creditTransactions).values({
            userId,
            delta,
            reason,
            initialAmount: Math.abs(delta),
            remainingBalance: delta,
            transactionType: 'legacy',
            expiresAt: null,
          })
        }

        // Ensure subscription row exists for new users, then sync both currentCredits and nextExpiryDate.
        const startingCredits = Math.max(0, delta)
        await tx
          .insert(subscriptions)
          .values({ userId, currentCredits: startingCredits })
          .onConflictDoNothing({ target: subscriptions.userId })

        return syncSubscriptionCache(tx, userId)
      })
    },
  }

  return service
}

export const creditService = createCreditService()

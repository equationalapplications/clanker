import assert from 'node:assert/strict'
import test from 'node:test'

process.env.NODE_ENV = 'test'

import { HttpsError } from 'firebase-functions/v2/https'
import { powerOffersHandler } from './powerOffers.js'
import type { TrialStatus } from './services/creditService.js'

const user = { id: 'user-1' }
const openStatus: TrialStatus = {
  eligible: true,
  claimableNow: true,
  dayIndex: 2,
  daysRemaining: 8,
}

function makeDeps(overrides: Partial<Parameters<typeof powerOffersHandler>[1]> = {}) {
  const calls = { claim: 0, status: 0 }
  const deps = {
    findUserByFirebaseUid: async () => user,
    getTrialStatus: async () => {
      calls.status += 1
      return openStatus
    },
    claimTrialDay: async () => {
      calls.claim += 1
      return { claimed: true, amount: 250, status: { ...openStatus, claimableNow: false } }
    },
    hasPaidGrant: async () => false,
    ...overrides,
  }
  return { deps, calls }
}

test('rejects unauthenticated requests', async () => {
  const { deps } = makeDeps()
  await assert.rejects(
    () => powerOffersHandler({ auth: null, data: {} } as never, deps),
    (err: unknown) => err instanceof HttpsError && err.code === 'unauthenticated',
  )
})

test('status call reports trial and first-purchase bonus without claiming', async () => {
  const { deps, calls } = makeDeps()
  const res = await powerOffersHandler({ auth: { uid: 'fb-1' }, data: {} } as never, deps)
  assert.equal(calls.claim, 0)
  assert.deepEqual(res, {
    claimed: false,
    claimedAmount: 0,
    trial: { ...openStatus, claimAmount: 250 },
    firstPurchaseBonus: { eligible: true, multiplier: 2 },
  })
})

test('claim call grants the daily trial Power once', async () => {
  const { deps, calls } = makeDeps()
  const res = await powerOffersHandler(
    { auth: { uid: 'fb-1' }, data: { claimDaily: true } } as never,
    deps,
  )
  assert.equal(calls.claim, 1)
  assert.equal(res.claimed, true)
  assert.equal(res.claimedAmount, 250)
  assert.equal(res.trial.claimableNow, false)
})

test('first-purchase bonus is not offered after a paid grant', async () => {
  const { deps } = makeDeps({ hasPaidGrant: async () => true })
  const res = await powerOffersHandler({ auth: { uid: 'fb-1' }, data: {} } as never, deps)
  assert.equal(res.firstPurchaseBonus.eligible, false)
})

test('unknown Cloud SQL user is a failed-precondition', async () => {
  const { deps } = makeDeps({ findUserByFirebaseUid: async () => null })
  await assert.rejects(
    () => powerOffersHandler({ auth: { uid: 'fb-1' }, data: {} } as never, deps),
    (err: unknown) => err instanceof HttpsError && err.code === 'failed-precondition',
  )
})

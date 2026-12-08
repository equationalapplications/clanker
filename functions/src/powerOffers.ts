import { onCall, HttpsError, type CallableRequest } from 'firebase-functions/v2/https'
import * as logger from 'firebase-functions/logger'
import { CLOUD_SQL_SECRETS } from './cloudSqlSecrets.js'
import { userRepository } from './services/userRepository.js'
import { creditService, type TrialStatus } from './services/creditService.js'
import { FIRST_PURCHASE_MULTIPLIER, TRIAL_DAILY_CLAIM_AMOUNT } from './constants/credits.js'

export type PowerOffersResponse = {
  claimed: boolean
  claimedAmount: number
  trial: TrialStatus & { claimAmount: number }
  firstPurchaseBonus: { eligible: boolean; multiplier: number }
}

type PowerOffersDeps = {
  findUserByFirebaseUid: (firebaseUid: string) => Promise<{ id: string } | null>
  getTrialStatus: (userId: string) => Promise<TrialStatus>
  claimTrialDay: (
    userId: string,
  ) => Promise<{ claimed: boolean; amount: number; status: TrialStatus }>
  hasPaidGrant: (userId: string) => Promise<boolean>
}

const defaultDeps: PowerOffersDeps = {
  async findUserByFirebaseUid(firebaseUid) {
    const user = await userRepository.findUserByFirebaseUid(firebaseUid)
    return user ? { id: user.id } : null
  },
  getTrialStatus: (userId) => creditService.getTrialStatus(userId),
  claimTrialDay: (userId) => creditService.claimTrialDay(userId),
  hasPaidGrant: (userId) => creditService.hasPaidGrant(userId),
}

/**
 * Reports the caller's free-trial daily claim and first-purchase bonus, and
 * claims today's trial Power when `{ claimDaily: true }` is sent.
 */
export async function powerOffersHandler(
  request: CallableRequest<unknown>,
  deps: PowerOffersDeps = defaultDeps,
): Promise<PowerOffersResponse> {
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'Authentication required.')
  }
  const data = request.data
  const claimDaily =
    typeof data === 'object' &&
    data !== null &&
    (data as { claimDaily?: unknown }).claimDaily === true

  const user = await deps.findUserByFirebaseUid(request.auth.uid)
  if (!user) {
    throw new HttpsError('failed-precondition', 'User account is not ready yet.')
  }

  let claimed = false
  let claimedAmount = 0
  let trial: TrialStatus
  if (claimDaily) {
    const result = await deps.claimTrialDay(user.id)
    claimed = result.claimed
    claimedAmount = result.amount
    trial = result.status
    if (claimed) logger.info('powerOffers: daily trial Power claimed', { userId: user.id })
  } else {
    trial = await deps.getTrialStatus(user.id)
  }

  const hasPaid = await deps.hasPaidGrant(user.id)

  return {
    claimed,
    claimedAmount,
    trial: { ...trial, claimAmount: TRIAL_DAILY_CLAIM_AMOUNT },
    firstPurchaseBonus: { eligible: !hasPaid, multiplier: FIRST_PURCHASE_MULTIPLIER },
  }
}

export const powerOffers = onCall(
  {
    region: 'us-central1',
    enforceAppCheck: true,
    invoker: 'public',
    secrets: [...CLOUD_SQL_SECRETS],
  },
  (request) => powerOffersHandler(request),
)

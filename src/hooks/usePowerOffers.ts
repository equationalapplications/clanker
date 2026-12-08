import { useCallback, useEffect, useRef, useState } from 'react'
import { powerOffersFn } from '~/config/firebaseConfig'

export type TrialOffer = {
  eligible: boolean
  claimableNow: boolean
  dayIndex: number | null
  daysRemaining: number
  claimAmount: number
}

export type PowerOffersState = {
  trial: TrialOffer | null
  firstPurchaseBonus: { eligible: boolean; multiplier: number } | null
  isClaiming: boolean
  /** Claims today's free trial Power. Resolves to the amount granted (0 if none). */
  claimDaily: () => Promise<number>
}

type PowerOffersResponse = {
  claimed: boolean
  claimedAmount: number
  trial: TrialOffer
  firstPurchaseBonus: { eligible: boolean; multiplier: number }
}

/**
 * Free-trial daily claim and first-purchase bonus status from the `powerOffers`
 * callable. Failures are swallowed: offers simply don't show.
 */
export function usePowerOffers(): PowerOffersState {
  const [data, setData] = useState<PowerOffersResponse | null>(null)
  const [isClaiming, setIsClaiming] = useState(false)
  const mounted = useRef(true)

  useEffect(() => {
    mounted.current = true
    void (async () => {
      try {
        const res = await powerOffersFn({})
        if (mounted.current) setData(res.data as PowerOffersResponse)
      } catch (err) {
        console.warn('powerOffers status unavailable:', err)
      }
    })()
    return () => {
      mounted.current = false
    }
  }, [])

  const claimDaily = useCallback(async () => {
    setIsClaiming(true)
    try {
      const res = await powerOffersFn({ claimDaily: true })
      const next = res.data as PowerOffersResponse
      if (mounted.current) setData(next)
      return next.claimed ? next.claimedAmount : 0
    } finally {
      if (mounted.current) setIsClaiming(false)
    }
  }, [])

  return {
    trial: data?.trial ?? null,
    firstPurchaseBonus: data?.firstPurchaseBonus ?? null,
    isClaiming,
    claimDaily,
  }
}

import { useFocusEffect } from 'expo-router'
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
  /** Re-reads offer status, e.g. after a purchase. */
  refresh: () => Promise<void>
}

type PowerOffersResponse = {
  claimed: boolean
  claimedAmount: number
  trial: TrialOffer
  firstPurchaseBonus: { eligible: boolean; multiplier: number }
}

/**
 * Free-trial daily claim and first-purchase bonus status from the `powerOffers`
 * callable. Status is re-read each time the screen gains focus so the daily
 * card and bonus chip stay current. Status failures are logged and the offers
 * simply don't show. When `enabled` is false nothing is fetched.
 */
export function usePowerOffers({ enabled = true }: { enabled?: boolean } = {}): PowerOffersState {
  const [data, setData] = useState<PowerOffersResponse | null>(null)
  const [isClaiming, setIsClaiming] = useState(false)
  const mounted = useRef(true)
  // Only the newest request may write state, so a slow status read can't
  // overwrite the result of a later claim.
  const requestSeq = useRef(0)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const refresh = useCallback(async () => {
    if (!enabled) return
    const seq = ++requestSeq.current
    try {
      const res = await powerOffersFn({})
      if (mounted.current && seq === requestSeq.current) {
        setData(res.data as PowerOffersResponse)
      }
    } catch (err) {
      console.warn('powerOffers status unavailable:', err)
    }
  }, [enabled])

  useFocusEffect(
    useCallback(() => {
      if (!enabled) {
        setData(null)
        return
      }
      void refresh()
    }, [enabled, refresh]),
  )

  const claimDaily = useCallback(async () => {
    const seq = ++requestSeq.current
    setIsClaiming(true)
    try {
      const res = await powerOffersFn({ claimDaily: true })
      const next = res.data as PowerOffersResponse
      if (mounted.current && seq === requestSeq.current) setData(next)
      return next.claimed ? next.claimedAmount : 0
    } finally {
      if (mounted.current) setIsClaiming(false)
    }
  }, [])

  return {
    trial: enabled ? (data?.trial ?? null) : null,
    firstPurchaseBonus: enabled ? (data?.firstPurchaseBonus ?? null) : null,
    isClaiming,
    claimDaily,
    refresh,
  }
}

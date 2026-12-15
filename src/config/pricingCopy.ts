import { NEW_OFFERS_ENABLED } from './constants'

/**
 * Customer-facing pricing facts. Everything switches together with
 * EXPO_PUBLIC_ENABLE_NEW_OFFERS so the app never advertises the new lineup
 * before the backend that grants it is deployed.
 */
export type PricingCopy = {
  proPower: number
  packPower: number
  /** Pack validity, phrased for the middle of a sentence ("12 months"). */
  packValidity: string
  signupPower: number
  /** Free line for the plan comparison. */
  freeLine: string
  showTrialAndBonus: boolean
}

export function getPricingCopy(newOffersEnabled: boolean = NEW_OFFERS_ENABLED): PricingCopy {
  return newOffersEnabled
    ? {
        proPower: 40000,
        packPower: 10000,
        packValidity: '12 months',
        signupPower: 2500,
        freeLine:
          'Free — signup Power, plus free daily Power for the first 10 days on new accounts',
        showTrialAndBonus: true,
      }
    : {
        proPower: 30000,
        packPower: 10000,
        packValidity: '31 days',
        signupPower: 5000,
        freeLine: 'Free — signup Power to get started',
        showTrialAndBonus: false,
      }
}

export const PRICING_COPY = getPricingCopy()

import { Platform } from 'react-native'
import { NEW_OFFERS_ENABLED } from './constants'
import type { ProductType } from '~/utilities/makePackagePurchase'

export type OfferProductType = Extract<
  ProductType,
  'starter' | 'payg' | 'monthly_10' | 'monthly_20'
>

export type PowerOffer = {
  productType: OfferProductType
  kind: 'pack' | 'subscription'
  name: string
  power: number
  /** Display price. Web uses Stripe prices; stores use their price tiers. */
  price: string
  /** Concrete value line ("up to …"). */
  value: string
  highlight?: string
}

// Value lines assume a 100-Power text reply and 200-Power-per-minute live voice.
// "up to" because grounded replies (300) and images (200) cost more.
const REPLY_POWER = 100
const VOICE_MINUTE_POWER = 200

export function describeValue(power: number): string {
  const replies = Math.floor(power / REPLY_POWER).toLocaleString()
  const minutes = Math.floor(power / VOICE_MINUTE_POWER).toLocaleString()
  return `Up to ${replies} replies or ${minutes} voice minutes`
}

const isWeb = Platform.OS === 'web'

const ALL_OFFERS: PowerOffer[] = [
  {
    productType: 'starter',
    kind: 'pack',
    name: 'Starter',
    power: 4000,
    price: '$4.99',
    value: describeValue(4000),
  },
  {
    productType: 'payg',
    kind: 'pack',
    name: 'Power Pack',
    power: 10000,
    price: isWeb ? '$10' : '$9.99',
    value: describeValue(10000),
  },
  {
    productType: 'monthly_10',
    kind: 'subscription',
    name: 'Plus',
    power: 15000,
    price: '$9.99/mo',
    value: describeValue(15000),
  },
  {
    productType: 'monthly_20',
    kind: 'subscription',
    name: 'Pro',
    power: 40000,
    price: isWeb ? '$20/mo' : '$19.99/mo',
    value: describeValue(40000),
    highlight: 'Best value',
  },
]

const GATED: ReadonlySet<OfferProductType> = new Set(['starter', 'monthly_10'])

/** Offers to show. Subscriptions are hidden for current subscribers. */
export function getPowerOffers(options: {
  isPremium: boolean
  newOffersEnabled?: boolean
}): PowerOffer[] {
  const enabled = options.newOffersEnabled ?? NEW_OFFERS_ENABLED
  return ALL_OFFERS.filter((offer) => {
    if (!enabled && GATED.has(offer.productType)) return false
    if (options.isPremium && offer.kind === 'subscription') return false
    return true
  })
}

export function offerButtonLabel(offer: PowerOffer): string {
  const unit = offer.kind === 'subscription' ? ' / month' : ''
  return `${offer.name} · ${offer.power.toLocaleString()} Power${unit} · ${offer.price}`
}

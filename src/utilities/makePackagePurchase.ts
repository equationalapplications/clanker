import { Linking, Platform } from 'react-native'
import { randomUUID } from 'expo-crypto'
import {
  stripeMonthly10PriceId,
  stripeMonthly20PriceId,
  stripeCreditPackPriceId,
  stripeStarterPackPriceId,
  REVENUECAT_PRODUCTS,
} from '../config/constants'
import { getCurrentUser, purchasePackageStripe } from '../config/firebaseConfig'
import { purchaseProduct } from '../config/revenueCatConfig'
import { logEvent } from '../services/analyticsService'
import { createCheckoutChannel } from './checkoutChannel'
import {
  CHECKOUT_SCHEMA_VERSION,
  type CheckoutAttemptRecord,
  upsertCheckoutAttempt,
} from './checkoutStateStore'

export type ProductType = 'monthly_10' | 'monthly_20' | 'monthly_50' | 'payg' | 'starter'

type ActiveProductType = Exclude<ProductType, 'monthly_50'>

const STRIPE_PRICE_MAP: Record<ActiveProductType, string> = {
  monthly_10: stripeMonthly10PriceId,
  monthly_20: stripeMonthly20PriceId,
  payg: stripeCreditPackPriceId,
  starter: stripeStarterPackPriceId,
}

const REVENUECAT_PRODUCT_MAP: Record<ActiveProductType, string> = {
  monthly_10: REVENUECAT_PRODUCTS.MONTHLY_10,
  monthly_20: REVENUECAT_PRODUCTS.MONTHLY_20,
  payg: REVENUECAT_PRODUCTS.CREDIT_PACK,
  starter: REVENUECAT_PRODUCTS.STARTER_PACK,
}

/** List price in USD, used as the GA4 `value` for checkout funnel events. */
// Web (Stripe) and store list prices differ slightly; analytics `value` uses the
// price for the platform the purchase runs on. Store prices are USD list prices.
const isWebPlatform = Platform.OS === 'web'
const PRODUCT_PRICE_USD: Record<ActiveProductType, number> = {
  monthly_10: 9.99,
  monthly_20: isWebPlatform ? 20 : 19.99,
  payg: isWebPlatform ? 10 : 9.99,
  starter: 4.99,
}

// Stripe web purchases report item_id 'credit_pack' for packs and the tier for
// subscriptions (functions/src/services/ga4MeasurementService.ts).
const WEB_ANALYTICS_ITEM_ID: Record<ActiveProductType, string> = {
  monthly_10: 'monthly_10',
  monthly_20: 'monthly_20',
  payg: 'credit_pack',
  starter: 'credit_pack',
}

/**
 * item_id matching the server-side GA4 `purchase` event for the same product,
 * so checkout and purchase join per item. Native purchases are reported by
 * RevenueCat under the store product id (without an Android base-plan suffix).
 */
function analyticsItemId(productType: ActiveProductType): string {
  if (Platform.OS === 'web') return WEB_ANALYTICS_ITEM_ID[productType]
  const storeId = REVENUECAT_PRODUCT_MAP[productType]
  const sep = storeId.indexOf(':')
  return sep === -1 ? storeId : storeId.slice(0, sep)
}

/** GA4-style params shared by the checkout funnel events. */
function checkoutEventParams(productType: ActiveProductType, attemptId?: string) {
  return {
    product_type: productType,
    platform: Platform.OS,
    currency: 'USD',
    value: PRODUCT_PRICE_USD[productType],
    items: [
      {
        item_id: analyticsItemId(productType),
        item_name: productType,
        price: PRODUCT_PRICE_USD[productType],
        quantity: 1,
      },
    ],
    // Web only: joins begin_checkout to checkout_cancelled on the Stripe return page.
    ...(attemptId ? { attempt_id: attemptId } : {}),
  }
}

/**
 * Low-cardinality, non-identifying failure reason for analytics. Raw error
 * messages can echo server text or product IDs, so only codes are sent.
 */
function checkoutErrorCode(error: unknown): string {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code
    if (typeof code === 'string' || typeof code === 'number') return String(code).slice(0, 40)
  }
  if (error instanceof Error && error.message.startsWith('No checkout URL'))
    return 'no_checkout_url'
  return 'unknown'
}

const CHECKOUT_SOURCE_TAB_STORAGE_KEY = 'checkout:source-tab-id'

function getCheckoutSourceTabId(fallbackTabId: string): string {
  if (typeof window === 'undefined') {
    return fallbackTabId
  }

  try {
    const storage = globalThis.sessionStorage ?? window.sessionStorage
    const existingTabId = storage?.getItem(CHECKOUT_SOURCE_TAB_STORAGE_KEY)

    if (existingTabId) {
      return existingTabId
    }

    storage?.setItem(CHECKOUT_SOURCE_TAB_STORAGE_KEY, fallbackTabId)
  } catch {
    return fallbackTabId
  }

  return fallbackTabId
}

export async function makePackagePurchase(productType: ProductType = 'monthly_20') {
  let eventParams: ReturnType<typeof checkoutEventParams> | null = null
  try {
    if (productType === 'monthly_50') {
      throw new Error('monthly_50 purchase is disabled until RevenueCat product setup is complete.')
    }

    const activeProductType = productType
    const isNative = Platform.OS === 'ios' || Platform.OS === 'android'
    const attemptId = isNative ? undefined : randomUUID()
    eventParams = checkoutEventParams(activeProductType, attemptId)
    // Fires when a buy button is tapped, before any store sheet or Stripe redirect.
    logEvent('begin_checkout', eventParams)

    if (isNative) {
      // Native: use RevenueCat for in-app purchases
      const productIdentifier = REVENUECAT_PRODUCT_MAP[activeProductType]
      const customerInfo = await purchaseProduct(productIdentifier)
      if (customerInfo == null) {
        // purchaseProduct returns null when the user dismisses the store sheet.
        logEvent('checkout_cancelled', eventParams)
      }
      // Callers handle native post-purchase refresh for credits and subscription UI state.
      return customerInfo
    } else if (Platform.OS === 'web' && attemptId) {
      // Web: use Stripe checkout via Firebase Cloud Function
      const priceId = STRIPE_PRICE_MAP[activeProductType]
      const checkoutUrlData = await purchasePackageStripe({ priceId, attemptId })
      const checkoutUrl = (checkoutUrlData as any)?.data || ''

      if (checkoutUrl) {
        const uid = getCurrentUser()?.uid ?? null

        if (uid) {
          const pendingAttempt: CheckoutAttemptRecord = {
            attemptId,
            productType: activeProductType,
            status: 'pending',
            at: new Date().toISOString(),
            sourceTabId: getCheckoutSourceTabId(attemptId),
            schemaVersion: CHECKOUT_SCHEMA_VERSION,
          }
          const { record } = upsertCheckoutAttempt(uid, pendingAttempt)
          const channel = createCheckoutChannel({ uid })

          try {
            channel.publish({
              type: 'CHECKOUT_STARTED',
              payload: record ?? pendingAttempt,
            })
          } finally {
            channel.close()
          }
        }

        if (typeof window !== 'undefined' && window.location) {
          window.location.href = checkoutUrl
        } else {
          await Linking.openURL(checkoutUrl)
        }
      } else {
        throw new Error('No checkout URL returned from Stripe. Please try again.')
      }
    }
  } catch (error) {
    console.error('Purchase error:', error)
    if (eventParams) {
      logEvent('checkout_failed', {
        ...eventParams,
        error_code: checkoutErrorCode(error),
      })
    }
    throw error
  }
}

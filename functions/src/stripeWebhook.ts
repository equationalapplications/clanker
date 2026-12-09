import { onRequest } from 'firebase-functions/v2/https'
import * as logger from 'firebase-functions/logger'
import { services } from './firebaseAdmin.js'
import Stripe from 'stripe'
import type { Request, Response } from 'express'
import { getStripePriceIds } from './runtimeConfig.js'
import { validateAndNormalizeStripeSecretKey } from './stripeConfig.js'
import { userRepository } from './services/userRepository.js'
import { subscriptionService } from './services/subscriptionService.js'
import { creditService } from './services/creditService.js'
import { CLOUD_SQL_SECRETS } from './cloudSqlSecrets.js'
import type { UpsertSubscriptionParams } from './services/subscriptionService.js'
import { stripeEventDedupeService } from './services/stripeEventDedupeService.js'
import {
  CREDIT_PACK_AMOUNT,
  CREDIT_PACK_EXPIRY_MS,
  STARTER_PACK_AMOUNT,
  SUBSCRIPTION_CREDITS_BY_TIER,
  type SubscriptionTier,
} from './constants/credits.js'
import {
  sendPurchaseEvent as sendGa4PurchaseEvent,
  sendRefundEvent as sendGa4RefundEvent,
} from './services/ga4MeasurementService.js'

// Access services to trigger lazy Admin SDK initialization.
void services.auth

type UserLookup = {
  id: string
  email: string
  firebaseUid?: string
}

interface StripeWebhookDeps {
  findUserByEmail: (email: string) => Promise<UserLookup | null>
  findUserByFirebaseUid: (firebaseUid: string) => Promise<UserLookup | null>
  findUserByStripeCustomerId: (customerId: string) => Promise<UserLookup | null>
  upsertSubscription: (params: UpsertSubscriptionParams) => Promise<void>
  renewSubscriptionCredits: (
    userId: string,
    amount: number,
    expiresAt: Date,
    referenceId: string,
  ) => Promise<boolean>
  addCredits: (
    userId: string,
    amount: number,
    expiresAt: Date | null,
    transactionType: 'one_time' | 'signup' | 'legacy',
    referenceId?: string,
  ) => Promise<void>
  adjustCredits: (
    userId: string,
    delta: number,
    reason: string,
    referenceId?: string,
  ) => Promise<void>
  sendPurchaseEvent: (params: {
    firebaseUid: string
    transactionId: string
    valueMinorUnits: number
    currency: string
    paymentProvider: 'stripe'
    items?: Array<{ item_id: string; item_name: string }>
  }) => Promise<void>
  sendRefundEvent: (params: {
    firebaseUid: string
    transactionId: string
    valueMinorUnits: number
    currency: string
    paymentProvider: 'stripe'
  }) => Promise<void>
  isEventProcessed: (eventId: string) => Promise<boolean>
  markEventProcessed: (eventId: string) => Promise<boolean>
  completeEventProcessed: (eventId: string) => Promise<void>
  unmarkEventProcessed: (eventId: string) => Promise<void>
  expireProcessingClaim: (eventId: string) => Promise<void>
  getLastProcessedChargeRefundTotal: (chargeId: string) => Promise<number>
  /**
   * Grants a paid purchase, doubling the user's first paid grant atomically
   * (see creditService.grantPaidCredits). When absent (unit tests), the base
   * amount is granted through addCredits/renewSubscriptionCredits.
   */
  grantPaidCredits?: (params: {
    userId: string
    baseAmount: number
    expiresAt: Date
    kind: 'subscription' | 'one_time'
    referenceId: string
  }) => Promise<{ granted: boolean; amount: number }>
  /** Power actually granted under `referenceId`, for exact refund clawbacks. */
  getGrantAmount?: (userId: string, referenceId: string) => Promise<number | null>
}

const defaultDeps: StripeWebhookDeps = {
  async findUserByEmail(email: string) {
    const user = await userRepository.findUserByEmail(email)
    if (!user) {
      return null
    }
    return { id: user.id, email: user.email, firebaseUid: user.firebaseUid }
  },
  async findUserByFirebaseUid(firebaseUid: string) {
    const user = await userRepository.findUserByFirebaseUid(firebaseUid)
    if (!user) {
      return null
    }
    return { id: user.id, email: user.email, firebaseUid: user.firebaseUid }
  },
  async findUserByStripeCustomerId(customerId: string) {
    const userId = await subscriptionService.findUserIdByStripeCustomerId(customerId)
    if (!userId) {
      return null
    }
    const user = await userRepository.findUserById(userId)
    if (!user) {
      return null
    }
    return { id: user.id, email: user.email, firebaseUid: user.firebaseUid }
  },
  async upsertSubscription(params: UpsertSubscriptionParams) {
    await subscriptionService.upsertSubscription(params)
  },
  async renewSubscriptionCredits(
    userId: string,
    amount: number,
    expiresAt: Date,
    referenceId: string,
  ) {
    return creditService.renewSubscriptionCredits(userId, amount, expiresAt, referenceId)
  },
  async addCredits(
    userId: string,
    amount: number,
    expiresAt: Date | null,
    transactionType: 'one_time' | 'signup' | 'legacy',
    referenceId?: string,
  ) {
    await creditService.addCredits(userId, amount, expiresAt, transactionType, referenceId)
  },
  async adjustCredits(userId: string, delta: number, reason: string, referenceId?: string) {
    await creditService.adjustCredits(userId, delta, reason, referenceId)
  },
  async sendPurchaseEvent(params: {
    firebaseUid: string
    transactionId: string
    valueMinorUnits: number
    currency: string
    paymentProvider: 'stripe'
    items?: Array<{ item_id: string; item_name: string }>
  }) {
    await sendGa4PurchaseEvent(params)
  },
  async sendRefundEvent(params: {
    firebaseUid: string
    transactionId: string
    valueMinorUnits: number
    currency: string
    paymentProvider: 'stripe'
  }) {
    await sendGa4RefundEvent(params)
  },
  async isEventProcessed(eventId: string) {
    return stripeEventDedupeService.isEventProcessed(eventId)
  },
  async markEventProcessed(eventId: string) {
    return stripeEventDedupeService.markEventProcessed(eventId)
  },
  async completeEventProcessed(eventId: string) {
    await stripeEventDedupeService.completeEventProcessed(eventId)
  },
  async unmarkEventProcessed(eventId: string) {
    await stripeEventDedupeService.unmarkEventProcessed(eventId)
  },
  async expireProcessingClaim(eventId: string) {
    await stripeEventDedupeService.expireProcessingClaim(eventId)
  },
  async getLastProcessedChargeRefundTotal(chargeId: string) {
    return creditService.getLastProcessedChargeRefundTotal(chargeId)
  },
  async grantPaidCredits(params: {
    userId: string
    baseAmount: number
    expiresAt: Date
    kind: 'subscription' | 'one_time'
    referenceId: string
  }) {
    return creditService.grantPaidCredits(params)
  },
  async getGrantAmount(userId: string, referenceId: string) {
    return creditService.getGrantAmount(userId, referenceId)
  },
}

/** Grants a paid purchase with the first-purchase bonus applied atomically. */
async function grantPaid(
  deps: StripeWebhookDeps,
  params: {
    userId: string
    baseAmount: number
    expiresAt: Date
    kind: 'subscription' | 'one_time'
    referenceId: string
  },
): Promise<{ granted: boolean; amount: number }> {
  if (deps.grantPaidCredits) return deps.grantPaidCredits(params)
  const { userId, baseAmount, expiresAt, kind, referenceId } = params
  if (kind === 'subscription') {
    const granted = await deps.renewSubscriptionCredits(userId, baseAmount, expiresAt, referenceId)
    return { granted, amount: baseAmount }
  }
  await deps.addCredits(userId, baseAmount, expiresAt, 'one_time', referenceId)
  return { granted: true, amount: baseAmount }
}

type StripeExpandableId = string | { id?: string } | null | undefined
type StripePriceIds = {
  monthly10?: string
  monthly20: string
  monthly50: string
  creditPack: string
  starterPack?: string
}

type StripeWebhookRequest = Request & { rawBody: Buffer }

// Stripe SDK v22 removed current_period_end from its types (present at runtime).
type StripeSubRuntime = { deleted?: boolean; current_period_end?: number }

function getStripeId(value: StripeExpandableId): string | null {
  if (!value) return null
  if (typeof value === 'string') return value
  if (typeof value === 'object' && typeof value.id === 'string') return value.id
  return null
}

function getRequiredStripePriceIds(): StripePriceIds {
  const { monthly10, monthly20, monthly50, creditPack, starterPack } = getStripePriceIds()
  const missing: string[] = []

  if (!monthly20) missing.push('STRIPE_MONTHLY_20_PRICE_ID')
  if (!monthly50) missing.push('STRIPE_MONTHLY_50_PRICE_ID')
  if (!creditPack) missing.push('STRIPE_CREDIT_PACK_PRICE_ID')

  if (missing.length > 0) {
    logger.error('Missing Stripe price ID configuration', { missing })
    throw new Error(`Missing required Stripe price IDs: ${missing.join(', ')}`)
  }

  return {
    // Optional: Plus tier and starter pack are matched only once configured.
    ...(monthly10 ? { monthly10 } : {}),
    monthly20: monthly20 as string,
    monthly50: monthly50 as string,
    creditPack: creditPack as string,
    ...(starterPack ? { starterPack } : {}),
  }
}

function getTierByPriceId(priceId: string, priceIds: StripePriceIds): SubscriptionTier | undefined {
  const { monthly10, monthly20, monthly50 } = priceIds
  if (monthly10 && priceId === monthly10) return 'monthly_10'
  if (priceId === monthly20) return 'monthly_20'
  if (priceId === monthly50) return 'monthly_50'
  return undefined
}

/** Power per unit for a one-time pack price, or 0 when the price is not a pack. */
export function getPackPowerByPriceId(
  priceId: string | undefined,
  priceIds: StripePriceIds,
): number {
  if (!priceId) return 0
  if (priceId === priceIds.creditPack) return CREDIT_PACK_AMOUNT
  if (priceIds.starterPack && priceId === priceIds.starterPack) return STARTER_PACK_AMOUNT
  return 0
}

function isCreditPackPriceId(priceId: string | undefined, priceIds: StripePriceIds): boolean {
  return getPackPowerByPriceId(priceId, priceIds) > 0
}

export function getInvoiceLineItemPriceId(item: Stripe.InvoiceLineItem): string | undefined {
  const priceRef = item.pricing?.price_details?.price
  if (typeof priceRef === 'string') {
    return priceRef
  }
  return priceRef?.id
}

export function getCreditPackQuantityFromInvoice(
  invoice: Stripe.Invoice,
  priceIds: StripePriceIds,
): number {
  let quantity = 0
  for (const item of invoice.lines.data) {
    const priceId = getInvoiceLineItemPriceId(item)
    if (isCreditPackPriceId(priceId, priceIds)) {
      quantity += item.quantity ?? 1
    }
  }
  return quantity
}

/** Total base pack Power on an invoice (pack and starter lines, times quantity). */
export function getPackPowerFromInvoice(invoice: Stripe.Invoice, priceIds: StripePriceIds): number {
  let power = 0
  for (const item of invoice.lines.data) {
    power += getPackPowerByPriceId(getInvoiceLineItemPriceId(item), priceIds) * (item.quantity ?? 1)
  }
  return power
}

function getStripeClient(): Stripe {
  if (stripeClientFactoryForTests) {
    return stripeClientFactoryForTests()
  }
  const secretKey = validateAndNormalizeStripeSecretKey(process.env.STRIPE_SECRET_KEY)

  return new Stripe(secretKey)
}

let stripeClientFactoryForTests: (() => Stripe) | null = null

export function setStripeClientFactoryForTests(factory: (() => Stripe) | null): void {
  stripeClientFactoryForTests = factory
}

export function mapStripeSubscriptionStatus(
  status: Stripe.Subscription.Status,
): 'active' | 'cancelled' | 'expired' {
  switch (status) {
    case 'active':
    case 'trialing':
    case 'past_due':
    case 'unpaid':
    case 'incomplete':
      return 'active'
    case 'canceled':
      return 'cancelled'
    case 'incomplete_expired':
    case 'paused':
      return 'expired'
    default:
      logger.warn('customer.subscription.updated: unknown Stripe status', { status })
      return 'active'
  }
}

// Fire a GA4 purchase event from Stripe data. Never throws (isolation) and never guesses revenue.
async function emitStripePurchase(
  deps: StripeWebhookDeps,
  params: {
    firebaseUid?: string
    transactionId: string
    valueMinorUnits: number
    currency: string
    items: Array<{ item_id: string; item_name: string }>
  },
): Promise<void> {
  if (!params.firebaseUid) {
    logger.warn('Stripe: missing firebaseUid, skipping GA4 purchase event', {
      transactionId: params.transactionId,
    })
    return
  }
  try {
    await deps.sendPurchaseEvent({
      firebaseUid: params.firebaseUid,
      transactionId: params.transactionId,
      valueMinorUnits: params.valueMinorUnits,
      currency: params.currency,
      paymentProvider: 'stripe',
      items: params.items,
    })
  } catch (err) {
    logger.error('Stripe: GA4 purchase emission failed (ignored)', {
      err,
      transactionId: params.transactionId,
    })
  }
}

// Fire a GA4 refund event from Stripe data. Never throws (isolation) and never guesses revenue.
async function emitStripeRefund(
  deps: StripeWebhookDeps,
  params: {
    firebaseUid?: string
    transactionId: string
    valueMinorUnits: number
    currency: string
  },
): Promise<void> {
  if (!params.firebaseUid) {
    logger.warn('Stripe: missing firebaseUid, skipping GA4 refund event', {
      transactionId: params.transactionId,
    })
    return
  }
  try {
    await deps.sendRefundEvent({
      firebaseUid: params.firebaseUid,
      transactionId: params.transactionId,
      valueMinorUnits: params.valueMinorUnits,
      currency: params.currency,
      paymentProvider: 'stripe',
    })
  } catch (err) {
    logger.error('Stripe: GA4 refund emission failed (ignored)', {
      err,
      transactionId: params.transactionId,
    })
  }
}

async function resolveUserForStripeCustomer(
  customer: Stripe.Customer | Stripe.DeletedCustomer,
  customerId: string,
  deps: StripeWebhookDeps,
  context: string,
): Promise<UserLookup | null> {
  if (customer.deleted) {
    logger.warn(`${context}: customer deleted; falling back to stored customer id`, { customerId })
    return deps.findUserByStripeCustomerId(customerId)
  }

  let user = await deps.findUserByStripeCustomerId(customerId)

  if (!user) {
    if (customer.email) {
      user = await deps.findUserByEmail(customer.email)
    }

    if (!user) {
      const firebaseUid =
        typeof customer.metadata?.firebase_uid === 'string'
          ? customer.metadata.firebase_uid
          : undefined
      if (firebaseUid) {
        user = await deps.findUserByFirebaseUid(firebaseUid)
      }
    }
  }

  return user
}

export const stripeWebhookHandler = async (
  req: StripeWebhookRequest,
  res: Response,
  deps: StripeWebhookDeps = defaultDeps,
) => {
  if (req.method !== 'POST') {
    res.status(405).send('Method Not Allowed')
    return
  }

  // Trim to defend against stray whitespace/newlines in the Secret Manager
  // value (an incident where the stored secret had a trailing newline made
  // Stripe reject every event with a signature-verification error).
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET?.trim()
  if (!webhookSecret) {
    logger.error('STRIPE_WEBHOOK_SECRET is not configured')
    res.status(500).send('Webhook secret not configured')
    return
  }

  const rawSig = req.headers['stripe-signature']
  if (typeof rawSig !== 'string' || rawSig.trim().length === 0) {
    logger.warn('Missing or invalid stripe-signature header', {
      headerType: Array.isArray(rawSig) ? 'array' : typeof rawSig,
    })
    res.status(400).send('Missing or invalid Stripe signature header')
    return
  }
  const sig = rawSig.trim()

  let stripe: Stripe
  try {
    stripe = getStripeClient()
  } catch (err) {
    logger.error('STRIPE_SECRET_KEY is not configured', { err })
    res.status(500).send('Stripe configuration error')
    return
  }

  let event: Stripe.Event
  try {
    event = stripe.webhooks.constructEvent(req.rawBody, sig, webhookSecret)
  } catch (err) {
    logger.warn('Stripe signature verification failed', { err })
    res.status(400).send('Webhook signature verification failed')
    return
  }

  logger.info('Received Stripe event', { type: event.type, id: event.id })

  const isNewEvent = await deps.markEventProcessed(event.id)
  if (!isNewEvent) {
    logger.info('Stripe event already processed, skipping', { type: event.type, id: event.id })
    res.status(200).json({ received: true })
    return
  }

  try {
    const priceIds = getRequiredStripePriceIds()

    switch (event.type) {
      case 'checkout.session.completed': {
        const session = event.data.object as Stripe.Checkout.Session
        await handleCheckoutCompleted(stripe, session, priceIds, deps)
        break
      }
      case 'customer.subscription.updated': {
        const sub = event.data.object as Stripe.Subscription
        await handleSubscriptionUpdated(sub, stripe, priceIds, deps)
        break
      }
      case 'customer.subscription.deleted': {
        const sub = event.data.object as Stripe.Subscription
        await handleSubscriptionDeleted(sub, stripe, deps)
        break
      }
      case 'invoice.payment_succeeded': {
        const invoice = event.data.object as Stripe.Invoice
        await handleInvoicePaymentSucceeded(stripe, invoice, priceIds, deps)
        break
      }
      case 'charge.refunded': {
        const charge = event.data.object as Stripe.Charge
        await handleChargeRefunded(stripe, charge, priceIds, deps)
        break
      }
      default:
        logger.info('Unhandled Stripe event type', { type: event.type })
    }

    await deps.completeEventProcessed(event.id)
    res.status(200).json({ received: true })
  } catch (err) {
    try {
      await deps.unmarkEventProcessed(event.id)
    } catch (unmarkErr) {
      logger.error(
        'Failed to unmark Stripe event after processing error; expiring claim for retry',
        {
          eventId: event.id,
          err: unmarkErr,
        },
      )
      try {
        await deps.expireProcessingClaim(event.id)
      } catch (expireErr) {
        logger.error('Failed to expire Stripe event claim after unmark failure', {
          eventId: event.id,
          err: expireErr,
        })
      }
    }
    logger.error('Error processing Stripe webhook', { err, eventType: event.type })
    // Return a non-2xx status for unexpected processing failures so Stripe retries.
    res.status(500).json({ received: false, error: 'Processing error logged' })
  }
}

export const stripeWebhook = onRequest(
  {
    region: 'us-central1',
    invoker: 'public',
    secrets: [
      ...CLOUD_SQL_SECRETS,
      'STRIPE_SECRET_KEY',
      'STRIPE_WEBHOOK_SECRET',
      'GA4_MEASUREMENT_ID',
      'GA4_MP_API_SECRET',
    ],
  },
  stripeWebhookHandler,
)

export async function handleCheckoutCompleted(
  stripe: Stripe,
  session: Stripe.Checkout.Session,
  priceIds: StripePriceIds,
  deps: StripeWebhookDeps,
): Promise<void> {
  const customerEmail = session.customer_details?.email ?? session.customer_email

  // Primary lookup: by email
  let user = customerEmail ? await deps.findUserByEmail(customerEmail) : null

  // Fallback: resolve via Firebase UID set in client_reference_id
  if (!user && session.client_reference_id) {
    user = await deps.findUserByFirebaseUid(session.client_reference_id)
  }

  if (!user) {
    logger.warn('checkout.session.completed: Cloud SQL user not found', {
      customerEmail,
      clientReferenceId: session.client_reference_id,
    })
    return
  }

  // Expand line items to get price IDs
  const lineItems = await stripe.checkout.sessions.listLineItems(session.id, { limit: 10 })

  let totalCreditPackQty = 0
  let totalPackPower = 0
  let creditPackValueMinorUnits = 0
  for (const item of lineItems.data) {
    const priceId = item.price?.id
    if (!priceId) continue

    const tier = getTierByPriceId(priceId, priceIds)
    if (tier) {
      // Subscription product → upsert subscription row
      const subscriptionId = getStripeId(session.subscription as StripeExpandableId)
      const customerId = getStripeId(session.customer as StripeExpandableId)
      await deps.upsertSubscription({
        userId: user.id,
        planTier: tier,
        planStatus: 'active',
        stripeSubscriptionId: subscriptionId,
        stripeCustomerId: customerId,
        subscriptionProvider: 'stripe',
        cancelAtPeriodEnd: false,
      })

      if (subscriptionId) {
        const stripeSub = await stripe.subscriptions.retrieve(subscriptionId)
        const stripeSubRuntime = stripeSub as unknown as StripeSubRuntime
        if (stripeSubRuntime.deleted === true) {
          logger.warn('checkout.session.completed: subscription already deleted', {
            subscriptionId,
          })
        } else {
          // current_period_end is present at runtime but removed from Stripe SDK v22 types.
          const periodEnd = stripeSubRuntime.current_period_end
          if (typeof periodEnd === 'number' && Number.isFinite(periodEnd)) {
            const cycleEnd = new Date(periodEnd * 1000)
            const referenceId = `sub_${subscriptionId}_${periodEnd}`
            const { granted } = await grantPaid(deps, {
              userId: user.id,
              baseAmount: SUBSCRIPTION_CREDITS_BY_TIER[tier],
              expiresAt: cycleEnd,
              kind: 'subscription',
              referenceId,
            })
            logger.info(
              granted
                ? 'checkout.session.completed: subscription credits granted'
                : 'checkout.session.completed: subscription credits already granted (idempotent)',
              { subscriptionId },
            )
          } else {
            logger.warn('checkout.session.completed: missing or invalid current_period_end', {
              subscriptionId,
            })
          }
        }
      }

      logger.info('checkout.session.completed: subscription upserted', {
        email: customerEmail,
        tier,
      })
    } else if (isCreditPackPriceId(priceId, priceIds)) {
      totalCreditPackQty += item.quantity ?? 1
      totalPackPower += getPackPowerByPriceId(priceId, priceIds) * (item.quantity ?? 1)
      creditPackValueMinorUnits += item.amount_total ?? 0
    }
  }

  if (totalCreditPackQty > 0 && totalPackPower > 0) {
    const expiresAt = new Date(Date.now() + CREDIT_PACK_EXPIRY_MS)
    const { amount: credits } = await grantPaid(deps, {
      userId: user.id,
      baseAmount: totalPackPower,
      expiresAt,
      kind: 'one_time',
      referenceId: session.id,
    })
    logger.info('checkout.session.completed: credits added', {
      email: customerEmail,
      credits,
    })

    if (user.firebaseUid) {
      const currency = session.currency

      if (!currency) {
        logger.warn('checkout.session.completed: missing currency, skipping GA4 purchase event', {
          sessionId: session.id,
        })
      } else {
        await deps.sendPurchaseEvent({
          firebaseUid: user.firebaseUid,
          transactionId: session.id,
          valueMinorUnits: creditPackValueMinorUnits,
          currency,
          paymentProvider: 'stripe',
        })
      }
    } else {
      logger.warn('checkout.session.completed: missing firebaseUid, skipping GA4 purchase event', {
        sessionId: session.id,
      })
    }
  }
}

export async function handleSubscriptionUpdated(
  sub: Stripe.Subscription,
  stripe: Stripe,
  priceIds: StripePriceIds,
  deps: StripeWebhookDeps,
): Promise<void> {
  const customerId = getStripeId(sub.customer as StripeExpandableId)
  if (!customerId) {
    logger.warn('customer.subscription.updated: missing customer id', { subId: sub.id })
    return
  }
  // Get price ID from the first subscription item
  const priceId = sub.items.data[0]?.price?.id
  if (!priceId) return

  const tier = getTierByPriceId(priceId, priceIds)
  if (!tier) {
    logger.info('customer.subscription.updated: unknown price, skipping', { priceId })
    return
  }

  const customer = await stripe.customers.retrieve(customerId)
  const user = await resolveUserForStripeCustomer(
    customer,
    customerId,
    deps,
    'customer.subscription.updated',
  )

  if (!user) {
    logger.warn(
      'customer.subscription.updated: unable to resolve user via email, metadata, or stored customer id',
      { customerId },
    )
    return
  }

  const planStatus = mapStripeSubscriptionStatus(sub.status)

  await deps.upsertSubscription({
    userId: user.id,
    planTier: tier,
    planStatus,
    stripeSubscriptionId: sub.id,
    stripeCustomerId: customerId,
    subscriptionProvider: 'stripe',
    cancelAtPeriodEnd:
      (sub as unknown as { cancel_at_period_end?: boolean }).cancel_at_period_end ?? false,
  })

  logger.info('customer.subscription.updated: subscription synced', {
    userId: user.id,
    customerId,
    tier,
    planStatus,
  })

  // Grant credits only for active renewals. The referenceId is keyed on
  // sub_id + period_end so invoice.payment_succeeded fallback stays idempotent.
  // current_period_end is present at runtime but removed from Stripe SDK v22 types.
  if (planStatus === 'active') {
    const periodEnd = (sub as unknown as StripeSubRuntime).current_period_end
    if (typeof periodEnd === 'number' && Number.isFinite(periodEnd)) {
      const cycleEnd = new Date(periodEnd * 1000)
      const referenceId = `sub_${sub.id}_${periodEnd}`
      const { granted: renewed } = await grantPaid(deps, {
        userId: user.id,
        baseAmount: SUBSCRIPTION_CREDITS_BY_TIER[tier],
        expiresAt: cycleEnd,
        kind: 'subscription',
        referenceId,
      })
      logger.info(
        renewed
          ? 'customer.subscription.updated: subscription credits renewed'
          : 'customer.subscription.updated: subscription credits already granted (idempotent)',
        { userId: user.id, customerId, tier },
      )
    }
  }
}

export async function handleSubscriptionDeleted(
  sub: Stripe.Subscription,
  stripe: Stripe,
  deps: StripeWebhookDeps,
): Promise<void> {
  const customerId = getStripeId(sub.customer as StripeExpandableId)
  if (!customerId) {
    logger.warn('customer.subscription.deleted: missing customer id', { subId: sub.id })
    return
  }
  const customer = await stripe.customers.retrieve(customerId)
  const user = await resolveUserForStripeCustomer(
    customer,
    customerId,
    deps,
    'customer.subscription.deleted',
  )

  if (!user) {
    logger.warn(
      'customer.subscription.deleted: unable to resolve user via email, metadata, or stored customer id',
      { subId: sub.id, customerId },
    )
    return
  }

  await deps.upsertSubscription({
    userId: user.id,
    planTier: 'free',
    planStatus: 'cancelled',
    stripeSubscriptionId: sub.id,
    stripeCustomerId: customerId,
    subscriptionProvider: null,
    cancelAtPeriodEnd: false,
  })

  logger.info('customer.subscription.deleted: subscription cancelled', {
    userId: user.id,
    customerId,
  })
}

export async function handleInvoicePaymentSucceeded(
  stripe: Stripe,
  invoice: Stripe.Invoice,
  priceIds: StripePriceIds,
  deps: StripeWebhookDeps,
): Promise<void> {
  const customerEmail = invoice.customer_email
  if (!customerEmail) return

  const user = await deps.findUserByEmail(customerEmail)
  if (!user) return

  const subscriptionId = getStripeId(
    invoice.parent?.subscription_details?.subscription as StripeExpandableId,
  )
  if (subscriptionId) {
    if (invoice.billing_reason === 'subscription_cycle') {
      // Retrieve the subscription directly for reliable period_end (invoice line order is not stable).
      const stripeSub = await stripe.subscriptions.retrieve(subscriptionId)
      const stripeSubRuntime2 = stripeSub as unknown as StripeSubRuntime
      if (stripeSubRuntime2.deleted !== true) {
        const periodEnd = stripeSubRuntime2.current_period_end
        if (typeof periodEnd === 'number' && Number.isFinite(periodEnd)) {
          // Use sub_${id}_${periodEnd} so this is idempotent with customer.subscription.updated.
          const referenceId = `sub_${subscriptionId}_${periodEnd}`
          const cyclePriceId = (
            stripeSub as unknown as { items?: { data?: Array<{ price?: { id?: string } }> } }
          ).items?.data?.[0]?.price?.id
          const cycleTier = cyclePriceId ? getTierByPriceId(cyclePriceId, priceIds) : undefined
          if (!cycleTier) {
            // Same as customer.subscription.updated: never guess a tier (and grant Pro)
            // for a price we don't recognise.
            logger.warn('invoice.payment_succeeded: unknown subscription price, skipping grant', {
              invoiceId: invoice.id,
              subscriptionId,
              priceId: cyclePriceId,
            })
          } else {
            const { granted: renewed } = await grantPaid(deps, {
              userId: user.id,
              baseAmount: SUBSCRIPTION_CREDITS_BY_TIER[cycleTier],
              expiresAt: new Date(periodEnd * 1000),
              kind: 'subscription',
              referenceId,
            })
            logger.info(
              renewed
                ? 'invoice.payment_succeeded: subscription credits renewed'
                : 'invoice.payment_succeeded: subscription credits already granted (idempotent)',
              { email: customerEmail, invoiceId: invoice.id },
            )
          }
        }
      }
    }

    // B6.1: emit one GA4 purchase per subscription invoice (subscription_create or
    // subscription_cycle) keyed on the invoice, so checkout.session.completed stays
    // credit-pack-only and initial + renewal payments each fire exactly once.
    if (
      invoice.billing_reason === 'subscription_create' ||
      invoice.billing_reason === 'subscription_cycle'
    ) {
      const priceId = invoice.lines.data
        .map(getInvoiceLineItemPriceId)
        .find((id) => id !== undefined)
      const tier = priceId ? getTierByPriceId(priceId, priceIds) : undefined
      const currency = invoice.currency
      if (tier && typeof invoice.amount_paid === 'number' && invoice.amount_paid > 0 && currency) {
        await emitStripePurchase(deps, {
          firebaseUid: user.firebaseUid,
          transactionId: invoice.id ?? `${subscriptionId}_${invoice.billing_reason}`,
          valueMinorUnits: invoice.amount_paid,
          currency,
          items: [{ item_id: tier, item_name: tier }],
        })
      } else {
        logger.warn('invoice.payment_succeeded: insufficient data for GA4 purchase, skipping', {
          invoiceId: invoice.id,
          subscriptionId,
        })
      }
    }
    return
  }

  // Only handle non-subscription invoices (one-time PAYG credit pack purchases).
  // Aggregate across all matching line items before calling addCredits to avoid
  // hitting the idempotency unique constraint on a shared invoice.id referenceId.
  const invoicePackPower = getPackPowerFromInvoice(invoice, priceIds)
  if (invoicePackPower > 0 && invoice.id) {
    const expiresAt = new Date(Date.now() + CREDIT_PACK_EXPIRY_MS)
    const { amount: credits } = await grantPaid(deps, {
      userId: user.id,
      baseAmount: invoicePackPower,
      expiresAt,
      kind: 'one_time',
      referenceId: invoice.id,
    })
    logger.info('invoice.payment_succeeded: credits added', {
      email: customerEmail,
      credits,
    })
  }
}

export async function handleChargeRefunded(
  stripe: Stripe,
  charge: Stripe.Charge,
  priceIds: StripePriceIds,
  deps: StripeWebhookDeps,
): Promise<void> {
  const customerEmail = charge.billing_details?.email
  if (!customerEmail) {
    logger.warn('charge.refunded: no customer email', { chargeId: charge.id })
    return
  }

  const user = await deps.findUserByEmail(customerEmail)
  if (!user) return

  let creditPackQty = 0
  let packPower = 0
  let isSubscriptionRefund = false
  // referenceId the purchase was granted under, so the clawback uses the Power
  // actually granted (including any first-purchase bonus).
  let grantReferenceId: string | null = null
  type ChargeWithInvoice = { invoice?: string | { id: string } }
  const invoiceRef = (charge as unknown as ChargeWithInvoice).invoice

  if (invoiceRef) {
    const invoiceId = typeof invoiceRef === 'string' ? invoiceRef : invoiceRef.id
    const invoice = await stripe.invoices.retrieve(invoiceId)
    const subscriptionRef = invoice.parent?.subscription_details?.subscription
    isSubscriptionRefund = !!subscriptionRef
    creditPackQty = getCreditPackQuantityFromInvoice(invoice, priceIds)
    packPower = getPackPowerFromInvoice(invoice, priceIds)
    if (creditPackQty > 0) {
      grantReferenceId = invoice.id ?? null
    } else if (subscriptionRef) {
      const subscriptionId =
        typeof subscriptionRef === 'string' ? subscriptionRef : subscriptionRef.id
      const periodEnd = invoice.lines?.data?.find((l) => l?.period?.end)?.period?.end
      if (subscriptionId && typeof periodEnd === 'number') {
        grantReferenceId = `sub_${subscriptionId}_${periodEnd}`
      }
    }
  }

  // Backward-compatible fallback for older charges that may have metadata set directly.
  if (creditPackQty === 0 && isCreditPackPriceId(charge.metadata?.price_id, priceIds)) {
    creditPackQty = Number(charge.metadata?.quantity ?? 1)
    packPower = getPackPowerByPriceId(charge.metadata?.price_id, priceIds) * creditPackQty
    if (typeof charge.metadata?.checkout_session_id === 'string') {
      grantReferenceId = charge.metadata.checkout_session_id
    }
  }

  // Payment-mode Checkout charges have no invoice: find the Checkout Session
  // (the pack was granted under session.id) and classify from its line items.
  const paymentIntentId = getStripeId(charge.payment_intent as StripeExpandableId)
  if (creditPackQty === 0 && !isSubscriptionRefund && paymentIntentId) {
    try {
      const sessions = await stripe.checkout.sessions.list({
        payment_intent: paymentIntentId,
        limit: 1,
      })
      const session = sessions.data[0]
      if (session) {
        const lineItems = await stripe.checkout.sessions.listLineItems(session.id, { limit: 100 })
        for (const item of lineItems.data) {
          const priceId = item.price?.id
          if (isCreditPackPriceId(priceId, priceIds)) {
            const qty = item.quantity ?? 1
            creditPackQty += qty
            packPower += getPackPowerByPriceId(priceId, priceIds) * qty
          }
        }
        if (creditPackQty > 0) grantReferenceId = session.id
      }
    } catch (err) {
      logger.warn('charge.refunded: checkout session lookup failed', {
        chargeId: charge.id,
        err,
      })
    }
  }

  let grantedPower: number | null = null
  if (grantReferenceId && deps.getGrantAmount) {
    grantedPower = await deps.getGrantAmount(user.id, grantReferenceId)
  }

  if (creditPackQty > 0) {
    const previouslyRefunded = await deps.getLastProcessedChargeRefundTotal(charge.id)
    const deltaRefunded = charge.amount_refunded - previouslyRefunded
    if (deltaRefunded <= 0) {
      logger.info('charge.refunded: no new refund amount to process', {
        chargeId: charge.id,
        amountRefunded: charge.amount_refunded,
        previouslyRefunded,
      })
      return
    }

    const totalCredits = grantedPower ?? packPower
    const targetTotalDeduction =
      charge.amount > 0 ? Math.floor(totalCredits * (charge.amount_refunded / charge.amount)) : 0
    const previousTargetDeduction =
      charge.amount > 0 ? Math.floor(totalCredits * (previouslyRefunded / charge.amount)) : 0
    const creditsToDeduct = targetTotalDeduction - previousTargetDeduction
    if (creditsToDeduct > 0) {
      await deps.adjustCredits(
        user.id,
        -creditsToDeduct,
        'stripe_refund',
        `${charge.id}_${charge.amount_refunded}`,
      )
      logger.info('charge.refunded: credits deducted', {
        chargeId: charge.id,
        credits: creditsToDeduct,
        amountRefunded: charge.amount_refunded,
      })
    }
    await emitStripeRefund(deps, {
      firebaseUid: user.firebaseUid,
      transactionId: `${charge.id}_${charge.amount_refunded}`,
      valueMinorUnits: deltaRefunded,
      currency: charge.currency,
    })
  } else if (isSubscriptionRefund) {
    // For subscription refunds, cancel the subscription
    await deps.upsertSubscription({
      userId: user.id,
      planTier: 'free',
      planStatus: 'cancelled',
      subscriptionProvider: null,
      cancelAtPeriodEnd: false,
    })
    logger.info('charge.refunded: subscription cancelled', { userId: user.id, chargeId: charge.id })
    // Claw back this cycle's Power pro-rata to the refund (first cycles may
    // include the first-purchase bonus).
    if (grantedPower && grantedPower > 0 && charge.amount > 0) {
      const previouslyRefunded = await deps.getLastProcessedChargeRefundTotal(charge.id)
      const target = Math.floor(grantedPower * (charge.amount_refunded / charge.amount))
      const previous = Math.floor(grantedPower * (previouslyRefunded / charge.amount))
      const creditsToDeduct = target - previous
      if (creditsToDeduct > 0) {
        await deps.adjustCredits(
          user.id,
          -creditsToDeduct,
          'stripe_refund',
          `${charge.id}_${charge.amount_refunded}`,
        )
        logger.info('charge.refunded: subscription credits deducted', {
          chargeId: charge.id,
          credits: creditsToDeduct,
        })
      }
    }
    await emitStripeRefund(deps, {
      firebaseUid: user.firebaseUid,
      transactionId: charge.id,
      valueMinorUnits: charge.amount_refunded,
      currency: charge.currency,
    })
  } else {
    logger.warn('charge.refunded: unable to classify refund', {
      email: customerEmail,
      chargeId: charge.id,
      invoice: typeof invoiceRef === 'string' ? invoiceRef : invoiceRef?.id,
    })
  }
}

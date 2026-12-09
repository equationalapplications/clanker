# Billing & Power

> **All values are expressed in Power units (100× inflation of the previous credit unit).**  
> 1 old credit = 100 Power.

## Overview

Power and subscriptions are shared across platforms. Web uses Stripe for payments; Android and iOS use RevenueCat. Purchases on any platform grant access to Power and subscription benefits across all platforms.

### Power Model Reference

| Grant type                       | Power amount           | Expiry                       |
| -------------------------------- | ---------------------- | ---------------------------- |
| Free signup                      | 2 500                  | Never                        |
| Free trial daily claim           | 250/day, first 10 days | Never (unclaimed days lapse) |
| Plus subscription (`monthly_10`) | 15 000/cycle           | End of billing cycle         |
| Pro subscription (`monthly_20`)  | 40 000/cycle           | End of billing cycle         |
| Starter pack                     | 4 000                  | 12 months from purchase      |
| Power pack                       | 10 000                 | 12 months from purchase      |

**First-purchase bonus:** a user's first paid grant (pack, or the first subscription cycle) is
doubled (`FIRST_PURCHASE_MULTIPLIER`). Webhooks call `creditService.grantPaidCredits`, which
decides the bonus and inserts the grant in one transaction under a lock on the user's
`subscriptions` row, so concurrent first purchases can't both be doubled. A retry returns the
stored amount; lookup errors throw so the provider retries. Refunds on both providers claw back
the Power actually granted (bonus included), pro-rata for partial refunds. Stripe pack charges
from Checkout carry no invoice, so the refund handler finds the Checkout Session by payment
intent (new sessions also set `payment_intent_data.metadata.price_id`). A refunded Stripe
subscription cycle is cancelled and its cycle Power clawed back.

**Free trial:** accounts created after migration `0033` get 2 500 Power at signup plus a 250-Power
claim per day on days 0–9 (`powerOffers` callable with `{ claimDaily: true }`; rows use reason
`trial_daily`, reference `trial_day_<n>`). Worst case stays 5 000 free Power per user. Older
accounts (5 000-Power signup grant) are not eligible.

Values live in `functions/src/constants/credits.ts`.

### Refunds

Handled provider-side: Stripe, Apple App Store, and Google Play manage refund mechanics. Webhook handlers sync resulting state back to Cloud SQL `subscriptions` automatically — no local transaction table required.

### Subscription Ownership & Auto-Renew

- `subscriptions.subscription_provider` (`'stripe' | 'revenuecat' | NULL`) tracks which platform currently owns an active paid subscription. `purchasePackageStripe` rejects a new web subscription checkout if the caller already has an active RevenueCat-owned subscription (`already-exists` error). RevenueCat purchases cannot be blocked before the store charges the user, so a bypass/race is resolved by granting the entitlement anyway and logging a `billing_provider_collision` warning for manual reconciliation.
- `subscriptions.cancel_at_period_end` (boolean) is `true` when an active subscription will not renew — set directly from Stripe's `cancel_at_period_end` field on `customer.subscription.updated`, and set on RevenueCat `CANCELLATION` for a known product. Exposed to the client via bootstrap/`exchangeToken` as `subscription.cancelAtPeriodEnd`.

### Power Consumption

Per-action costs. Firebase text/chat paths charge **per round-trip** (a multi-tool turn costs more); cloud-agent text turns charge **per internal tool-call loop iteration, capped at 5**. Live voice is billed separately on a 1-second-grace + 60-second timer. This difference is intentional.

| Action                             | Path                                                                        | Cost (Power)                                    | Refund on failure                                                         |
| ---------------------------------- | --------------------------------------------------------------------------- | ----------------------------------------------- | ------------------------------------------------------------------------- |
| Text chat reply (grounded)         | `generateReply` (Functions), no explicit `tools` (default googleSearch)     | 300 / round-trip                                | Yes                                                                       |
| Text chat reply (standard)         | `generateReply` (Functions), explicit `tools` supplied                      | 100 / round-trip                                | Yes                                                                       |
| Image generation                   | `generateImage`                                                             | 200                                             | Yes                                                                       |
| Document text conversion           | `convertDocumentText`                                                       | 200                                             | Yes                                                                       |
| Summarization                      | `summarizeText`                                                             | 100                                             | Yes                                                                       |
| Embeddings                         | `generateEmbedding`                                                         | 100 / 50,000 characters (`Math.ceil`)           | Yes                                                                       |
| Wiki LLM / sync, memory write/heal | `wikiLlm`, `wikiSync`, `memoryWrite`, `memoryHeal`                          | 100 each                                        | Yes                                                                       |
| Agent turn (text)                  | cloud-agent `/agent/stream` (primary) and `POST /agent/run` (HTTP fallback) | 100 / internal tool-call loop iteration, max 5  | Yes (only Power actually spent this turn)                                 |
| Live voice                         | cloud-agent `/agent/live`                                                   | 200 at connect (after 1s grace), then 200 / 60s | Hang-up within 1s of connect is free; partial minute after that is billed |
| Scheduler trigger                  | cloud-agent scheduler-trigger                                               | 100 (deduped)                                   | Yes                                                                       |
| Proactive wake-up                  | cloud-agent /agent/proactive-wakeup                                         | 100 (deduped by run_key)                        | Yes                                                                       |
| `browser_action` tool              | contextual                                                                  | Voice: 100; Text: pre-billed (skipped)          | See Browser Action Billing                                                |

**Live voice connect gate:** a session requires a balance of **≥ 200** to start (enforced by both the client and the server). The first 200‑Power spend fires ~1 second after connect (`makeBillingController`'s grace delay) — a call ended within that grace window is free; anything longer is billed 200 Power immediately, then 200 more every 60 seconds.

**Live voice model and cost controls (Dec 2026):** live voice runs on `gemini-3.8-live` in `us-central1` (`cloud-agent/src/constants/live.ts`; `gemini-live-2.5-flash-native-audio` retires Dec 13, 2026). The Live API re-bills the whole session context on every turn, so the session uses context window compression (trigger 16,000 tokens, sliding window 8,000) to cap per-turn cost. Each call logs one `[live usage] session cost` line with per-modality tokens, an estimated USD cost and cost per billed minute — use it to confirm voice stays below ~$0.08/min before lowering the price further.

---

## Browser Action Billing

The `browser_action` tool (Desktop Bridge extension) uses **contextual billing** to avoid double-charging:

| Path                     | Timer billing                                       | `browser_action` flat billing           |
| ------------------------ | --------------------------------------------------- | --------------------------------------- |
| Voice (`/agent/live`)    | Wall-clock timer **paused** during wake + execution | `spendCredit` after paired device found |
| Text (`POST /agent/run`) | N/A — 100 Power pre-spent per turn                  | Skip `spendCredit` (`preBilled: true`)  |

**No Power spent** when no paired device is registered or when the device is paused (`isPaused: true`).

**Refunds:** Voice path refunds the `browser_action` Power on `EXTENSION_OFFLINE` (12s wake timeout, extension never connected). No refund on execution errors (`SELECTOR_NOT_FOUND`, `EXECUTION_TIMEOUT`, etc.) — the extension connected and attempted the task.

See **[Browser Bridge](browser-bridge.md)** for the full billing and lifecycle context.

---

## First Login Power

New users receive **5 000 Power** upon their first login, seeded by the Cloud SQL bootstrap flow.

### How it works

1. `exchangeToken` calls `subscriptionService.getOrCreateDefaultSubscription(userId)`
2. That function checks if any `credit_transactions` row exists for the user
3. If the user is new (no existing Power), it calls `creditService.addCredits(userId, 5000, null, 'signup')`
4. This inserts a `credit_transactions` row with `initial_amount = 5000`, `remaining_balance = 5000`, `transaction_type = 'signup'`, `expires_at = NULL`

### Properties of signup Power

- **Never expire:** `expires_at = NULL`
- **Spent last:** Spend algorithm orders by `expires_at NULLS LAST`, so expiring Power is consumed first
- **Not affected by subscription expiry:** Expiry `UPDATE` targets only `transaction_type = 'subscription'` — signup Power is never touched

---

## Power Meter Denominator (`grantedTotal`)

The meter on the app header shows a fraction of **available / grantedTotal**. `grantedTotal` is the total Power granted by currently active, unexpired grants (remaining balance > 0). This denominator reflects the live pool of Power available from active grants and excludes expired or fully spent transactions.

---

## Stripe Webhook

**Function:** `stripeWebhook` (exported from `functions/src/stripeWebhook.ts`)  
**Type:** `onRequest` HTTP handler (Stripe sends unsigned HTTP POST)  
**URL:** `https://us-central1-<project-id>.cloudfunctions.net/stripeWebhook`

### Required Secrets

| Variable                                                        | Description                                  |
| --------------------------------------------------------------- | -------------------------------------------- |
| `STRIPE_SECRET_KEY`                                             | Stripe secret API key                        |
| `STRIPE_WEBHOOK_SECRET`                                         | Webhook signing secret from Stripe dashboard |
| `CLOUD_SQL_CONNECTION_NAME`                                     | Cloud SQL instance connection name           |
| `CLOUD_SQL_DB_NAME` / `CLOUD_SQL_DB_USER` / `CLOUD_SQL_DB_PASS` | Cloud SQL database credentials               |

### Event → Action Mapping

| Stripe Event                                | Action                                                                                                                                              |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `checkout.session.completed` (subscription) | Grant the tier's Power (Plus 15 000 / Pro 40 000, doubled on a first purchase) expiring at `current_period_end`; expire old subscription Power      |
| `checkout.session.completed` (pack)         | Grant pack Power (pack 10 000 / starter 4 000 × quantity, doubled on a first purchase) expiring 12 months from now                                  |
| `customer.subscription.updated` (renewal)   | Grant the tier's Power expiring at `current_period_end` (referenceId = `sub_${sub.id}_${periodEnd}` for idempotency); expire old subscription Power |
| `invoice.payment_succeeded` (pack fallback) | Grant pack Power expiring 12 months from now                                                                                                        |
| `charge.refunded`                           | Deduct Power, prorated by `amount_refunded / amount` for partial refunds                                                                            |
| `customer.subscription.deleted`             | No Power action — Power expires naturally at `expires_at`                                                                                           |

**Idempotency guard must run before expiring old Power or performing any other DB writes. Guard first, write second.**

All Stripe events are deduped via a `processed_stripe_events(event_id)` table checked before dispatch — a replayed event returns 200 immediately without re-running its handler. If handler dispatch throws, the dedupe row is deleted before the 500 response so Stripe's retry isn't silently swallowed.

### Price ID → Tier Mapping

Configure via Stripe price ID environment variables consumed by `functions/src/runtimeConfig.ts` and `functions/src/stripeWebhook.ts`:

```dotenv
STRIPE_MONTHLY_10_PRICE_ID=price_TODO_monthly_10      # Plus $9.99/month (optional until created)
STRIPE_MONTHLY_20_PRICE_ID=price_TODO_monthly_20      # Pro $19.99/month
STRIPE_MONTHLY_50_PRICE_ID=price_TODO_monthly_50
STRIPE_CREDIT_PACK_PRICE_ID=price_TODO_credit_pack    # $9.99 / 10,000 Power
STRIPE_STARTER_PACK_PRICE_ID=price_TODO_starter_pack  # $4.99 / 4,000 Power (optional until created)
```

---

## RevenueCat Webhook

**Function:** `revenueCatWebhook` (exported from `functions/src/revenueCatWebhook.ts`)  
**Type:** `onRequest` HTTP handler  
**URL:** `https://us-central1-<project-id>.cloudfunctions.net/revenueCatWebhook`

### Authentication

RevenueCat sends an `Authorization: Bearer <secret>` header. The handler verifies it matches `REVENUECAT_WEBHOOK_SECRET`.

### Event → Action Mapping

| RevenueCat Event                                  | Action                                                                                                                                            |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `INITIAL_PURCHASE` / `RENEWAL` / `PRODUCT_CHANGE` | Subscription → upsert `subscriptions`. Credit pack → add Power.                                                                                   |
| `NON_RENEWING_PURCHASE`                           | Credit pack → add Power.                                                                                                                          |
| `CANCELLATION`                                    | Known subscription → keep `plan_status = 'active'` with auto-renew off. Unknown → fall back to `plan_tier = 'free'`, `plan_status = 'cancelled'`. |
| `EXPIRATION`                                      | Upsert `plan_tier = 'free'`, `plan_status = 'expired'`.                                                                                           |

RevenueCat product IDs: `monthly_10_subscription` (Plus; Android base plan `monthly-usd-10`), `monthly_20_subscription` (Pro), `credit_100` / `credit_pack_100` (pack, iOS / Android) and `power_starter_4000` (starter, both stores).

"Auto-renew off" above is now a real column (`cancel_at_period_end = true`), not just a description — see Subscription Ownership & Auto-Renew.

### Product ID → Tier Mapping

Configured in `functions/src/revenueCatWebhook.ts`:

```typescript
const REVENUECAT_PRODUCT_TO_TIER: Record<string, 'monthly_20' | 'monthly_50'> = {
  monthly_20_subscription: 'monthly_20',
  monthly_50_subscription: 'monthly_50',
}

// iOS (credit_100) and Android (credit_pack_100) credit‑pack product IDs
const REVENUECAT_CREDIT_PACK_IDS = new Set(['credit_pack_100', 'credit_100'])
```

Note: The webhook normalizes subscription IDs before lookup — Android-style IDs with base plan suffixes are stripped and still map correctly.

### Platform Product ID Differences

Play Billing v5 requires full `{subscription_id}:{base_plan_id}` format when initiating a purchase on Android. iOS does not have base plan concepts. Resolved in `src/config/constants.ts`:

```typescript
REVENUECAT_PRODUCTS.MONTHLY_20 =
  Platform.OS === 'android' ? 'monthly_20_subscription:monthly-usd-20' : 'monthly_20_subscription'
```

#### Google Play Console IDs

| Product ID                                       | Type                       | Base Plan ID        |
| ------------------------------------------------ | -------------------------- | ------------------- |
| `monthly_20_subscription`                        | Auto-renewing subscription | `monthly-usd-20`    |
| `monthly_50_subscription`                        | Auto-renewing subscription | `monthly-usd-50`    |
| `credit_pack_100` (Android) / `credit_100` (iOS) | One-time product           | `one-time-usd-pack` |

---

## Setting Webhook Secrets

```bash
firebase functions:secrets:set STRIPE_SECRET_KEY
firebase functions:secrets:set STRIPE_WEBHOOK_SECRET
firebase functions:secrets:set REVENUECAT_WEBHOOK_SECRET
firebase functions:secrets:set CLOUD_SQL_CONNECTION_NAME
firebase functions:secrets:set CLOUD_SQL_DB_NAME
firebase functions:secrets:set CLOUD_SQL_DB_USER
firebase functions:secrets:set CLOUD_SQL_DB_PASS
```

Register webhook URLs in:

- **Stripe Dashboard** → Developers → Webhooks → Add endpoint
- **RevenueCat Dashboard** → Project → Integrations → Webhooks → Add endpoint

---

## Web Checkout Flow (`purchasePackageStripe`)

On web, subscriptions and credit packs are purchased via a Stripe Checkout Session created server-side.

### Full sequence

```
Client (web)
  → calls purchasePackageStripe({ priceId }) Firebase onCall
  → Cloud Function validates auth + priceId
  → find-or-create Stripe Customer by email
  → create Stripe Checkout Session (subscription or payment mode)
  → return session.url
  → client opens url via Linking.openURL
  → user completes payment on Stripe-hosted page
  → Stripe redirects to STRIPE_SUCCESS_URL / STRIPE_CANCEL_URL
  → Stripe fires checkout.session.completed webhook
  → stripeWebhook upserts subscriptions or adds Power
```

### `purchasePackageStripe` Cloud Function

**Type:** `onCall` (Firebase callable — requires authenticated Firebase user)  
**Location:** `functions/src/purchasePackageStripe.ts`  
**Region:** `us-central1`

### Required Environment Variables

Set via Firebase Functions secrets:

| Variable                      | Purpose                                                                             |
| ----------------------------- | ----------------------------------------------------------------------------------- |
| `STRIPE_SECRET_KEY`           | Stripe API authentication                                                           |
| `STRIPE_MONTHLY_20_PRICE_ID`  | Stripe price ID for $20/month tier                                                  |
| `STRIPE_MONTHLY_50_PRICE_ID`  | Stripe price ID for $50/month tier                                                  |
| `STRIPE_CREDIT_PACK_PRICE_ID` | Stripe price ID for $10 credit pack                                                 |
| `STRIPE_SUCCESS_URL`          | Post-checkout success redirect (default: `https://clanker-ai.com/checkout/success`) |
| `STRIPE_CANCEL_URL`           | Post-checkout cancel redirect (default: `https://clanker-ai.com/checkout/cancel`)   |

> Note: `monthly_50` purchases are intentionally disabled in `src/utilities/makePackagePurchase.ts` until RevenueCat product setup is complete. The active web checkout flow only supports `monthly_20` and `payg`.

### Client-side Price IDs

Read from `EXPO_PUBLIC_STRIPE_*` env vars (set in `.env` or `.env.local`):

```bash
EXPO_PUBLIC_STRIPE_MONTHLY_20_PRICE_ID=price_xxx
EXPO_PUBLIC_STRIPE_MONTHLY_50_PRICE_ID=price_xxx
EXPO_PUBLIC_STRIPE_CREDIT_PACK_PRICE_ID=price_xxx
```

Referenced in `src/config/constants.ts` and passed to `purchasePackageStripe` via `src/utilities/makePackagePurchase.ts`.

### Checkout Redirect Pages

| Route               | File                       | Purpose                                                       |
| ------------------- | -------------------------- | ------------------------------------------------------------- |
| `/checkout/success` | `app/checkout/success.tsx` | Shown after successful payment; auto-navigates to app in 3s   |
| `/checkout/cancel`  | `app/checkout/cancel.tsx`  | Shown when user cancels; offers "Try again" and "Back to app" |

### Webhook Resilience

`handleCheckoutCompleted` uses a two-stage lookup:

1. **Primary:** look up Cloud SQL user by `customer_details.email` / `customer_email`
2. **Fallback:** resolve by Firebase UID from `session.client_reference_id` using `findUserByFirebaseUid`

If neither succeeds, logs a warning and exits gracefully. Stripe retries unexpected processing errors (non-2xx) automatically.

---

## Apple Auto-Renewable Subscription Consent

### Requirements Covered

Apple requires that the purchase experience clearly exposes legal terms for subscription users:

1. The paywall must include a Terms of Use link
2. The Terms of Use destination must host custom terms and provide access to the Apple Standard EULA
3. Custom pre-purchase or sign-up consent cannot override App Store billing/refund controls

### Current Implementation

**Paywall Legal Surface** (`app/(drawer)/subscribe.tsx`):

- Terms of Use link (routes to `/terms`)
- Privacy Policy link (routes to `/privacy`)
- Apple EULA link (opens Apple URL)
- Explanatory copy that auto-renewable subscriptions are billed through Apple

**Terms Destination** (`app/terms.tsx`):

- Existing custom terms content
- Notice that Apple Standard EULA applies to iOS auto-renewable subscriptions
- Direct link to Apple Standard EULA

**Consent Scope Safety**:

- Sign-up consent (`I Accept` in `AcceptTerms`) remains supported for custom terms
- Terms copy clarifies App Store provider terms govern billing/refunds for iOS purchases
- Implementation: `src/config/termsConfig.ts`, `src/components/AcceptTerms.tsx`

**Apple EULA URL**: Centralized in `src/config/constants.ts` as `APPLE_EULA_URL` — single source of truth.

### Notes for App Review

1. Confirm paywall legal links are visible without extra navigation
2. Confirm Terms route displays custom terms and Apple EULA access
3. Confirm no custom policy text claims control over App Store-managed refunds for iOS subscriptions

---

## Multi-Tab Checkout Robustness & Stripe Return-Tab Recovery

The checkout flow maintains robustness across multiple browser tabs and recovers safely when users return from a Stripe redirect in a different tab. Uses `localStorage`, `BroadcastChannel`, focus/visibility tracking, and per-product locks.

### Same-Tab Stripe Redirect

1. A unique `attemptId` is generated and persisted to `localStorage` before Stripe redirect
2. Stripe redirects back to `/checkout/success?attemptId=...` or `/checkout/cancel?attemptId=...`
3. The return page reads `attemptId` from query params, updates the matching attempt record, broadcasts the terminal event

### Multi-Tab Awareness

When Stripe redirects in one tab:

- The return tab broadcasts via `BroadcastChannel` to all other open tabs
- Other tabs clean up their checkout state to avoid stale UI
- Prevents Tab A showing a pending button while Tab B already completed

### localStorage + BroadcastChannel Architecture

**localStorage** stores `checkout:attempts:${uid}` — JSON object keyed by `attemptId` with `CheckoutAttemptRecord` values (`attemptId`, `productType`, `status`, `at`, `sourceTabId`, `schemaVersion`). Pending records drive derived lock state. Terminal records persist until explicitly cleared.

**BroadcastChannel** broadcasts lifecycle events (`CHECKOUT_STARTED`, `CHECKOUT_SUCCEEDED`, `CHECKOUT_CANCELLED`, `CHECKOUT_STALE_CLEARED`) and UID changes across tabs.

### Per-Product Locks

- A `pending` attempt record is written before starting checkout
- Locks are derived from `pending` records (not separate lock keys)
- Other tabs consume channel events and re-derive lock state
- Locks clear when attempts move to `succeeded`, `cancelled`, or `expired`

### TTL Stale Recovery

When returning from Stripe:

1. Load attempt map from `checkout:attempts:${uid}`
2. Compare pending records against TTL window
3. Stale records transition to `expired`; `CHECKOUT_STALE_CLEARED` broadcast
4. Remaining non-stale records continue driving lock state

### Sign-Out & UID Changes

- BroadcastChannel message triggers cleanup of pending checkout attempts and invalidates checkout UI state
- Prevents stale purchase state leaking into a new user's session

### No Polling

State recovery relies on:

- **Focus/visibility recovery**: On tab focus, re-hydrates from localStorage, re-derives lock state, expires stale pending attempts
- **BroadcastChannel events**: Explicit broadcasts trigger immediate reconciliation across tabs
- **Convergence via `requestBootstrapRefresh`**: Event-driven, deduped; on successful checkout, a purchase-scoped refresh converges server-backed state

### Stripe Return-Tab Recovery Flow

1. User completes Stripe payment → redirected to success/cancel URL in possibly different tab
2. Return page reads `attemptId` from URL query string
3. Matching record transitions to `succeeded` or `cancelled`
4. BroadcastChannel publishes terminal event
5. Other tabs unlock affected product flows
6. On success, return tab triggers `requestBootstrapRefresh('purchase')`
7. Bootstrap refresh is event-driven and deduped

### Testing

**Manual checklist:**

- Single-tab flow: purchase → Stripe → same-tab return → state cleanup
- Multi-tab: Tab A checkout, Tab A → Stripe, Tab B return → Tab A receives terminal update
- Tab closure: close return tab, other tabs recover via focus event
- Stale recovery: wait past TTL, regain focus → stale attempt expired
- Sign-out: complete purchase, sign out, sign in as different user → old attemptId inaccessible

**Automated tests:**

- attemptId generation and validation
- BroadcastChannel message delivery and cleanup
- Per-product lock acquisition and release
- TTL stale detection
- Focus/visibility recovery flow
- State clearing on sign-out

### Security Considerations

- `attemptId` is scoped to UID
- Locks are per-product + UID
- `localStorage` is per-origin (web checkout only; native uses in-memory state)
- TTL handling prevents stale pending attempts from persisting
- Sign-out clears pending state

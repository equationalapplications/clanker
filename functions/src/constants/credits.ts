// ── Grants ──────────────────────────────────────────────────────────────────
// Power pack ($9.99) and starter pack ($4.99). Packs expire 12 months after
// purchase: unspent Power costs nothing, so a short expiry protects no margin.
export const CREDIT_PACK_AMOUNT = 10000
export const STARTER_PACK_AMOUNT = 4000
export const CREDIT_PACK_EXPIRY_MS = 365 * 24 * 60 * 60 * 1000

// Power granted per billing cycle by subscription tier. monthly_10 is "Plus"
// ($9.99), monthly_20 is "Pro" ($19.99). monthly_50 is reserved and inactive.
export const SUBSCRIPTION_CREDITS_BY_TIER = {
  monthly_10: 15000,
  monthly_20: 40000,
  monthly_50: 40000,
} as const
export type SubscriptionTier = keyof typeof SUBSCRIPTION_CREDITS_BY_TIER
export const SUBSCRIPTION_RENEWAL_CREDIT_AMOUNT = SUBSCRIPTION_CREDITS_BY_TIER.monthly_20

// A user's first paid grant (pack or first subscription cycle) is multiplied.
export const FIRST_PURCHASE_MULTIPLIER = 2

// Free trial: a smaller signup grant plus a daily claim for the first days.
// Worst case stays at 5,000 free Power per user (2,500 + 10 × 250).
export const SIGNUP_CREDIT_AMOUNT = 2500
// Signup grant size that marks an account as trial-eligible. Kept separate from
// SIGNUP_CREDIT_AMOUNT so changing the signup grant later can't silently flip
// trial eligibility for every existing account.
export const TRIAL_ELIGIBLE_SIGNUP_AMOUNT = 2500
export const TRIAL_DAILY_CLAIM_AMOUNT = 250
export const TRIAL_CLAIM_DAYS = 10

// ── Spend costs ─────────────────────────────────────────────────────────────
export const WIKI_CREDIT_COST = 100
export const REPLY_COST_WITH_TOOLS = 100
export const REPLY_COST_NO_TOOLS = 300
export const MEMORY_ACTION_COST = 100
export const IMAGE_GENERATION_COST = 200

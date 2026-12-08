// Gemini Live voice configuration.
//
// gemini-live-2.5-flash-native-audio retires on Dec 13, 2026; gemini-3.8-live
// (GA, Sept 2026) is Google's replacement. It is served from us-central1.
export const LIVE_MODEL_ID = 'gemini-3.8-live'
export const LIVE_LOCATION = 'us-central1'

// The Live API re-bills every token in the session context window on every
// turn, so cost per minute grows with call length. A sliding window caps the
// context that is re-billed per turn. It does not extend the connection
// lifetime (~10 minutes without session resumption).
export const LIVE_CONTEXT_TRIGGER_TOKENS = 16_000
export const LIVE_CONTEXT_TARGET_TOKENS = 8_000

// Paid-tier rates per 1M tokens for gemini-3.8-live (USD), used only to
// estimate per-call cost in logs. Cloud Billing remains the source of truth.
export const LIVE_RATES_PER_1M = {
  textInput: 0.75,
  audioInput: 3.0,
  imageInput: 1.0,
  textOutput: 4.5,
  audioOutput: 12.0,
} as const

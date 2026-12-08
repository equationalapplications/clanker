import { LIVE_RATES_PER_1M } from '../constants/live.js'

type Modality = 'TEXT' | 'AUDIO' | 'IMAGE'
type TokenTotals = Record<Modality, number>

type ModalityTokenCount = { modality?: string; tokenCount?: number }

/** Subset of the Live API `usageMetadata` frame we read. */
export type LiveUsageMetadata = {
  promptTokenCount?: number
  promptTokensDetails?: ModalityTokenCount[]
  responseTokenCount?: number
  responseTokensDetails?: ModalityTokenCount[]
  thoughtsTokenCount?: number
  toolUsePromptTokensDetails?: ModalityTokenCount[]
  totalTokenCount?: number
}

export type LiveUsageSummary = {
  turns: number
  billedMinutes: number
  /** Sum of reported promptTokenCount across turns (raw, before modality split). */
  promptTokenTotal: number
  /** Sum of reported totalTokenCount across turns. */
  totalTokenTotal: number
  inputTokens: TokenTotals
  outputTokens: TokenTotals
  estimatedCostUsd: number
  costPerMinuteUsd: number | null
}

const emptyTotals = (): TokenTotals => ({ TEXT: 0, AUDIO: 0, IMAGE: 0 })

function toModality(raw: string | undefined): Modality {
  if (raw === 'AUDIO') return 'AUDIO'
  if (raw === 'IMAGE' || raw === 'VIDEO') return 'IMAGE'
  return 'TEXT'
}

function addDetails(totals: TokenTotals, details: unknown): number {
  if (!Array.isArray(details)) return 0
  let added = 0
  for (const d of details as ModalityTokenCount[]) {
    const n = d?.tokenCount
    if (typeof n === 'number' && Number.isFinite(n) && n > 0) {
      totals[toModality(d.modality)] += n
      added += n
    }
  }
  return added
}

const positive = (n: unknown): number =>
  typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : 0

const round6 = (n: number): number => Math.round(n * 1e6) / 1e6

/**
 * Accumulates per-turn Live API usage for one session. The Live API re-bills
 * the whole context window every turn, so summing one usage frame per turn
 * approximates what Cloud Billing charges.
 *
 * The server may send `usageMetadata` on several frames within a turn, each
 * carrying the cumulative prompt count, so frames go through `observe()` and
 * only the last one per turn is counted at `endTurn()`.
 *
 * Lower bound caveat: transcription text and some tool-only turns are billed
 * but not reported in `usageMetadata`.
 */
export function createLiveUsageTracker() {
  const input = emptyTotals()
  const output = emptyTotals()
  let turns = 0
  let promptTokenTotal = 0
  let totalTokenTotal = 0
  let pending: LiveUsageMetadata | null = null

  function add(usage: LiveUsageMetadata | undefined | null): void {
    if (!usage || typeof usage !== 'object') return
    let counted = false
    const promptCount = positive(usage.promptTokenCount)
    const classified = addDetails(input, usage.promptTokensDetails)
    if (classified > 0) counted = true
    // Bill any prompt tokens the modality breakdown leaves out as text.
    if (promptCount > classified) {
      input.TEXT += promptCount - classified
      counted = true
    }
    promptTokenTotal += promptCount
    totalTokenTotal += positive(usage.totalTokenCount)
    if (addDetails(input, usage.toolUsePromptTokensDetails) > 0) counted = true
    if (addDetails(output, usage.responseTokensDetails) > 0) {
      counted = true
    } else if (positive(usage.responseTokenCount) > 0) {
      output.TEXT += positive(usage.responseTokenCount)
      counted = true
    }
    if (positive(usage.thoughtsTokenCount) > 0) {
      output.TEXT += positive(usage.thoughtsTokenCount)
      counted = true
    }
    if (counted) turns += 1
  }

  return {
    /** Counts one completed turn's usage directly. */
    add,

    /** Remembers the latest usage frame of the current turn. */
    observe(usage: LiveUsageMetadata | undefined | null): void {
      if (usage && typeof usage === 'object') pending = usage
    },

    /** Counts the last frame observed in this turn (call on turnComplete/interrupted). */
    endTurn(): void {
      if (pending) add(pending)
      pending = null
    },

    summary(billedMinutes: number): LiveUsageSummary {
      if (pending) {
        add(pending)
        pending = null
      }
      const r = LIVE_RATES_PER_1M
      const cost =
        (input.TEXT * r.textInput +
          input.AUDIO * r.audioInput +
          input.IMAGE * r.imageInput +
          output.TEXT * r.textOutput +
          output.AUDIO * r.audioOutput) /
        1_000_000
      const minutes = Math.max(0, billedMinutes)
      return {
        turns,
        billedMinutes: minutes,
        promptTokenTotal,
        totalTokenTotal,
        inputTokens: { ...input },
        outputTokens: { ...output },
        estimatedCostUsd: round6(cost),
        costPerMinuteUsd: minutes > 0 ? round6(cost / minutes) : null,
      }
    },
  }
}

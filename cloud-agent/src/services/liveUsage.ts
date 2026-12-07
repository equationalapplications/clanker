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
}

export type LiveUsageSummary = {
  turns: number
  billedMinutes: number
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

function addDetails(totals: TokenTotals, details: unknown): boolean {
  if (!Array.isArray(details)) return false
  let added = false
  for (const d of details as ModalityTokenCount[]) {
    const n = d?.tokenCount
    if (typeof n === 'number' && Number.isFinite(n) && n > 0) {
      totals[toModality(d.modality)] += n
      added = true
    }
  }
  return added
}

const positive = (n: unknown): number =>
  typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : 0

const round6 = (n: number): number => Math.round(n * 1e6) / 1e6

/**
 * Accumulates per-turn Live API usage for one session. The Live API re-bills
 * the whole context window every turn, so summing each frame's prompt tokens
 * approximates what Cloud Billing charges.
 */
export function createLiveUsageTracker() {
  const input = emptyTotals()
  const output = emptyTotals()
  let turns = 0

  return {
    add(usage: LiveUsageMetadata | undefined | null): void {
      if (!usage || typeof usage !== 'object') return
      let counted = false
      if (addDetails(input, usage.promptTokensDetails)) {
        counted = true
      } else if (positive(usage.promptTokenCount) > 0) {
        input.TEXT += positive(usage.promptTokenCount)
        counted = true
      }
      if (addDetails(input, usage.toolUsePromptTokensDetails)) counted = true
      if (addDetails(output, usage.responseTokensDetails)) {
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
    },

    summary(billedMinutes: number): LiveUsageSummary {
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
        inputTokens: { ...input },
        outputTokens: { ...output },
        estimatedCostUsd: round6(cost),
        costPerMinuteUsd: minutes > 0 ? round6(cost / minutes) : null,
      }
    },
  }
}

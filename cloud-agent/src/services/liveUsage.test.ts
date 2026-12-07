import assert from 'node:assert/strict'
import test from 'node:test'
import { createLiveUsageTracker } from './liveUsage.js'

test('sums prompt tokens per modality across turns (context is re-billed each turn)', () => {
  const t = createLiveUsageTracker()
  t.add({
    promptTokensDetails: [
      { modality: 'TEXT', tokenCount: 1000 },
      { modality: 'AUDIO', tokenCount: 2000 },
    ],
    responseTokensDetails: [{ modality: 'AUDIO', tokenCount: 500 }],
  })
  t.add({
    promptTokensDetails: [
      { modality: 'TEXT', tokenCount: 1000 },
      { modality: 'AUDIO', tokenCount: 4000 },
    ],
    responseTokensDetails: [{ modality: 'AUDIO', tokenCount: 500 }],
  })
  const s = t.summary(2)
  assert.equal(s.turns, 2)
  assert.equal(s.inputTokens.TEXT, 2000)
  assert.equal(s.inputTokens.AUDIO, 6000)
  assert.equal(s.outputTokens.AUDIO, 1000)
  // 2000*0.75 + 6000*3 + 1000*12 = 1500 + 18000 + 12000 = 31500 per 1M
  assert.equal(s.estimatedCostUsd, 0.0315)
  assert.equal(s.costPerMinuteUsd, 0.01575)
})

test('falls back to promptTokenCount as text when no modality details are sent', () => {
  const t = createLiveUsageTracker()
  t.add({ promptTokenCount: 4000, responseTokenCount: 100 })
  const s = t.summary(1)
  assert.equal(s.inputTokens.TEXT, 4000)
  assert.equal(s.outputTokens.TEXT, 100)
})

test('bills thinking tokens as text output and tool-use prompt tokens as input', () => {
  const t = createLiveUsageTracker()
  t.add({
    promptTokensDetails: [{ modality: 'AUDIO', tokenCount: 1000 }],
    thoughtsTokenCount: 200,
    toolUsePromptTokensDetails: [{ modality: 'TEXT', tokenCount: 300 }],
  })
  const s = t.summary(1)
  assert.equal(s.outputTokens.TEXT, 200)
  assert.equal(s.inputTokens.TEXT, 300)
})

test('ignores malformed usage frames', () => {
  const t = createLiveUsageTracker()
  t.add(undefined)
  t.add('nope' as unknown as Record<string, unknown>)
  t.add({ promptTokensDetails: [{ modality: 'AUDIO', tokenCount: -5 }] })
  const s = t.summary(0)
  assert.equal(s.turns, 0)
  assert.equal(s.estimatedCostUsd, 0)
  assert.equal(s.costPerMinuteUsd, null)
})

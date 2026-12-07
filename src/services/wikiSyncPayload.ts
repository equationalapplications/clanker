/**
 * The one mapping between a local wiki bundle and the `wikiSync` wire bundle, shared by
 * the background sync (characterSyncService) and the live-voice memory flush.
 *
 * Deletion propagation (#955, docs/superpowers/specs/2026-12-07-wiki-deletion-propagation-design.md):
 * callers export with `includeForgotten: true`, so soft-deleted facts and tasks and
 * forgotten events reach the cloud. Their text is blanked here, before it leaves the device.
 * Incoming events older than the local event retention are dropped, so events the device
 * already pruned are not re-imported from the cloud's longer window.
 */
import type { MemoryDump } from '@equationalapplications/expo-llm-wiki'
import { WIKI_PRUNE_EVENTS_AFTER_DAYS } from '~/constants/wikiRetention'
import type { WikiSyncBundle } from './apiClient'
import { mapFactSourceTypesForCloudSync, mapFactSourceTypesFromCloud } from './wikiSourceType'

type LocalBundle = MemoryDump['entities'][string]
type Fact = LocalBundle['facts'][number]
type Task = LocalBundle['tasks'][number]
type WikiEvent = LocalBundle['events'][number]

const DAY_MS = 24 * 60 * 60 * 1000

/** Optional OKF fields that can carry user text; dropped from any tombstone before upload. */
const OKF_TEXT_FIELDS = [
  'okf_extra',
  'okf_verified',
  'okf_sources',
  'okf_usage_window',
  'stale_after_raw',
] as const

/** Optional fact fields derived from its text; dropped from a tombstone before upload. */
const DERIVED_FACT_FIELDS = [
  ...OKF_TEXT_FIELDS,
  'embedding_blob',
  'derived_events',
  'source_pointer',
] as const

/**
 * Blank the text of a soft-deleted fact; live facts pass through unchanged. Optional
 * fields that derive from the deleted text (embedding, provenance, OKF metadata) are
 * dropped so none of it leaves the device; the server stores none of them anyway.
 */
export function hollowFact<T extends Fact>(fact: T): T {
  if (fact.deleted_at == null) return fact
  const hollow: T = { ...fact, title: '', body: '', tags: [], source_ref: null, source_hash: null }
  for (const key of DERIVED_FACT_FIELDS) delete hollow[key]
  return hollow
}

/** Blank the text of a soft-deleted task (and its OKF metadata); live tasks pass through. */
export function hollowTask<T extends Task>(task: T): T {
  if (task.deleted_at == null) return task
  const hollow: T = { ...task, description: '' }
  for (const key of OKF_TEXT_FIELDS) delete hollow[key]
  return hollow
}

/** Blank the summary of a forgotten event; live events pass through unchanged. */
export function hollowEvent<T extends WikiEvent>(event: T): T {
  if (event.forgotten_at == null) return event
  return { ...event, summary: '' }
}

/** Local bundle → wire bundle keyed by the character's cloud id, tombstones hollowed. */
export function toCloudBundle(local: LocalBundle | undefined, cloudId: string): WikiSyncBundle {
  return {
    facts: mapFactSourceTypesForCloudSync(
      (local?.facts ?? []).map((f) => hollowFact({ ...f, entity_id: cloudId })),
    ),
    tasks: (local?.tasks ?? []).map((t) => hollowTask({ ...t, entity_id: cloudId })),
    events: (local?.events ?? []).map((e) => hollowEvent({ ...e, entity_id: cloudId })),
    edges: (local?.edges ?? []).map((e) => ({ ...e, entity_id: cloudId })),
  }
}

/**
 * Wire bundle → local bundle keyed by the local character id. Live events created before
 * the local retention cut-off are dropped (the device already pruned them); forgotten ones
 * are kept so a device still holding the event marks it forgotten on import.
 */
export function fromCloudBundle(
  cloud: WikiSyncBundle | undefined,
  localId: string,
  now: number = Date.now(),
): LocalBundle {
  const eventCutoff = now - WIKI_PRUNE_EVENTS_AFTER_DAYS * DAY_MS
  return {
    facts: mapFactSourceTypesFromCloud(
      (cloud?.facts ?? []).map((f) => ({ ...f, entity_id: localId })),
    ),
    tasks: (cloud?.tasks ?? []).map((t) => ({ ...t, entity_id: localId })),
    events: (cloud?.events ?? [])
      .filter((e) => e.forgotten_at != null || e.created_at >= eventCutoff)
      .map((e) => ({ ...e, entity_id: localId })),
    edges: (cloud?.edges ?? []).map((e) => ({ ...e, entity_id: localId })),
  }
}

/** Export options for every cloud sync: include tombstones so deletes propagate. */
export const CLOUD_SYNC_EXPORT_OPTIONS = { includeForgotten: true } as const

/** Request capabilities this client sends with every `wikiSync` call. */
export const WIKI_SYNC_CAPABILITIES = { forgottenEvents: true } as const

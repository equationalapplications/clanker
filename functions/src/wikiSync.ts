import { onCall, HttpsError, CallableRequest } from 'firebase-functions/v2/https'
import * as logger from 'firebase-functions/logger'
import type { DecodedIdToken } from 'firebase-admin/auth'
import { inArray, and, eq, sql } from 'drizzle-orm'
import { CLOUD_SQL_SECRETS } from './cloudSqlSecrets.js'
import { userRepository } from './services/userRepository.js'
import { creditService as defaultCreditService } from './services/creditService.js'
import { getDb } from './db/cloudSql.js'
import { WIKI_CREDIT_COST } from './constants/credits.js'
import {
  llmWikiEntries,
  llmWikiTasks,
  llmWikiEvents,
  llmWikiEdges,
  llmWikiOntology,
  characters,
} from './db/schema.js'
import {
  normalizeSourceTypeForExport,
  normalizeSourceTypeForStorage,
  VALID_SYNC_SOURCE_TYPES,
} from './wikiSourceType.js'

const DEFAULT_REGION = 'us-central1'

interface WikiFact {
  id: string
  entity_id: string
  title: string
  body: string
  confidence: string
  tags: string[]
  source_type?: string | null
  source_ref?: string | null
  source_hash?: string | null
  last_accessed_at?: number | null
  access_count?: number | null
  created_at: number
  updated_at: number
  deleted_at?: number | null
}

interface WikiTask {
  id: string
  entity_id: string
  description: string
  status: string
  priority: number
  created_at: number
  updated_at: number
  resolved_at?: number | null
  deleted_at?: number | null
}

interface WikiEvent {
  id: string
  entity_id: string
  event_type: string
  summary: string
  created_at: number
  /** Set when the device forgot the event (`forget({ eventId })`); the summary is then blank. */
  forgotten_at?: number | null
}

interface WikiEdge {
  id: string
  entity_id: string
  source_id: string
  target_id: string
  edge_type: string
  created_at: number
}

interface WikiOntologyManifest {
  node_types: { type: string; description: string }[]
  edge_types: { type: string; source_type: string; target_type: string; description: string }[]
}

interface WikiOntology {
  mode: 'strict' | 'emergent' | 'off'
  manifest: WikiOntologyManifest | null
}

interface MemoryBundle {
  facts: WikiFact[]
  tasks: WikiTask[]
  events: WikiEvent[]
  edges?: WikiEdge[]
  ontology?: WikiOntology
}

export interface MemoryDump {
  generatedAt: number
  entities: Record<string, MemoryBundle>
}

/** What the calling client can import (`WikiSyncRequest.capabilities` on the client). */
export interface WikiSyncCapabilities {
  /** The client's core understands `events.forgotten_at`; older ones would revive them. */
  forgottenEvents: boolean
}

interface FetchMergedDumpOptions {
  /** Return forgotten (hollow) events. Only for clients with `forgottenEvents`. */
  includeForgottenEvents?: boolean
  /**
   * Fact / task ids the client just uploaded live. Their tombstones are returned even
   * outside the newest-tombstone cap, so a device still holding a deleted row converges.
   */
  liveFactIds?: string[]
  liveTaskIds?: string[]
  /** Event ids the client just uploaded live; their forget markers are returned uncapped. */
  liveEventIds?: string[]
}

/** Live (non-deleted) fact and task ids in an upload, for {@link FetchMergedDumpOptions}. */
export function liveIdsInDump(dump: MemoryDump): {
  liveFactIds: string[]
  liveTaskIds: string[]
  liveEventIds: string[]
} {
  const liveFactIds: string[] = []
  const liveTaskIds: string[] = []
  const liveEventIds: string[] = []
  for (const bundle of Object.values(dump.entities)) {
    for (const f of bundle.facts ?? []) if (f.deleted_at == null) liveFactIds.push(f.id)
    for (const t of bundle.tasks ?? []) if (t.deleted_at == null) liveTaskIds.push(t.id)
    for (const e of bundle.events ?? []) if (e.forgotten_at == null) liveEventIds.push(e.id)
  }
  return { liveFactIds, liveTaskIds, liveEventIds }
}

/**
 * Rows per INSERT. A statement binds at most 65,535 parameters; facts bind 15 per row,
 * and an entity may upload 500 live + 5000 deleted.
 */
const UPSERT_CHUNK_ROWS = 1000

function chunked<T>(rows: T[], size = UPSERT_CHUNK_ROWS): T[][] {
  const out: T[][] = []
  for (let i = 0; i < rows.length; i += size) out.push(rows.slice(i, i + size))
  return out
}

/** `id IN (...)` over text ids, or FALSE when there are none. */
function idIn(ids: string[] | undefined) {
  if (!ids || ids.length === 0) return sql`FALSE`
  return sql`id IN (${sql.join(
    ids.map((id) => sql`${id}`),
    sql`, `,
  )})`
}

interface WikiSyncOptions {
  /** Full-dump upsert override (preferred for tests; supersedes upsertEntries). */
  upsertData?: (dump: MemoryDump, userId: string) => Promise<void>
  /** Legacy fact-only upsert override; ignored when upsertData is provided. */
  upsertEntries?: (entries: WikiFact[], userId: string) => Promise<void>
  validateEntityOwnership?: (entityIds: string[], userId: string) => Promise<void>
  fetchMergedDump?: (
    entityIds: string[],
    userId: string,
    opts?: FetchMergedDumpOptions,
  ) => Promise<MemoryDump>
  getUser?: typeof userRepository.getOrCreateUserByFirebaseIdentity
  creditService?: Pick<typeof defaultCreditService, 'spendCredits' | 'refundCredit'>
}

const MAX_ENTITIES = 50
const MAX_FACTS_PER_ENTITY = 500
const MAX_TASKS_PER_ENTITY = 200
const MAX_EVENTS_PER_ENTITY = 500
const MAX_EDGES_PER_ENTITY = 500
/**
 * Upload cap for tombstones / forgotten events per kind. Far above the live caps: the
 * device prunes them only after a successful sync, so rejecting a burst of deletes (a
 * document re-ingest) would wedge every later sync. Hollow rows are a few hundred bytes.
 */
const MAX_MARKED_PER_ENTITY = 5000
/** 30-day event retention window in milliseconds — matches runPrune retainEventsFor policy. */
const WIKI_EVENTS_RETENTION_MS = 30 * 24 * 60 * 60 * 1000
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const VALID_CONFIDENCE = new Set(['certain', 'inferred', 'tentative'])
const VALID_SOURCE_TYPE = VALID_SYNC_SOURCE_TYPES

function assertString(value: unknown, label: string): void {
  if (typeof value !== 'string' || value.length === 0) {
    throw new HttpsError('invalid-argument', `${label} must be a non-empty string.`)
  }
}

/**
 * Text of a tombstone (deleted fact/task, forgotten event) is blank by design (#955):
 * only require a string there, non-empty otherwise.
 */
function assertText(value: unknown, label: string, deleted: boolean): void {
  if (deleted) {
    if (typeof value !== 'string') {
      throw new HttpsError('invalid-argument', `${label} must be a string.`)
    }
    return
  }
  assertString(value, label)
}

function assertOptionalInteger(value: unknown, label: string): void {
  if (value === undefined || value === null) return
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) {
    throw new HttpsError('invalid-argument', `${label} must be an integer or null.`)
  }
}

function assertNumber(value: unknown, label: string): void {
  if (typeof value !== 'number' || !isFinite(value)) {
    throw new HttpsError('invalid-argument', `${label} must be a finite number.`)
  }
}

const VALID_ONTOLOGY_MODE = new Set(['strict', 'emergent', 'off'])

function validateOntology(ontology: unknown, label: string): void {
  if (!ontology || typeof ontology !== 'object' || Array.isArray(ontology)) {
    throw new HttpsError('invalid-argument', `${label} must be an object.`)
  }
  const o = ontology as Record<string, unknown>
  assertString(o.mode, `${label}.mode`)
  if (!VALID_ONTOLOGY_MODE.has(o.mode as string)) {
    throw new HttpsError('invalid-argument', `${label}.mode must be one of: strict, emergent, off.`)
  }
  if (o.mode === 'off' && o.manifest == null) {
    return
  }
  if (!o.manifest || typeof o.manifest !== 'object' || Array.isArray(o.manifest)) {
    throw new HttpsError(
      'invalid-argument',
      `${label}.manifest must be an object (or null when mode is "off").`,
    )
  }
  const m = o.manifest as Record<string, unknown>
  if (!Array.isArray(m.node_types)) {
    throw new HttpsError('invalid-argument', `${label}.manifest.node_types must be an array.`)
  }
  if (!Array.isArray(m.edge_types)) {
    throw new HttpsError('invalid-argument', `${label}.manifest.edge_types must be an array.`)
  }
  m.node_types.forEach((n, i) => {
    if (!n || typeof n !== 'object' || Array.isArray(n)) {
      throw new HttpsError(
        'invalid-argument',
        `${label}.manifest.node_types[${i}] must be an object.`,
      )
    }
    const node = n as Record<string, unknown>
    assertString(node.type, `${label}.manifest.node_types[${i}].type`)
    assertString(node.description, `${label}.manifest.node_types[${i}].description`)
  })
  m.edge_types.forEach((e, i) => {
    if (!e || typeof e !== 'object' || Array.isArray(e)) {
      throw new HttpsError(
        'invalid-argument',
        `${label}.manifest.edge_types[${i}] must be an object.`,
      )
    }
    const edge = e as Record<string, unknown>
    assertString(edge.type, `${label}.manifest.edge_types[${i}].type`)
    assertString(edge.source_type, `${label}.manifest.edge_types[${i}].source_type`)
    assertString(edge.target_type, `${label}.manifest.edge_types[${i}].target_type`)
    assertString(edge.description, `${label}.manifest.edge_types[${i}].description`)
  })
}

function validateFact(fact: unknown, entityId: string, label: string): void {
  if (!fact || typeof fact !== 'object' || Array.isArray(fact)) {
    throw new HttpsError('invalid-argument', `${label} must be an object.`)
  }
  const f = fact as Record<string, unknown>
  assertString(f.id, `${label}.id`)
  if (f.entity_id !== entityId) {
    throw new HttpsError(
      'invalid-argument',
      `${label}.entity_id must match the entity key "${entityId}".`,
    )
  }
  const factDeleted = f.deleted_at !== undefined && f.deleted_at !== null
  assertText(f.title, `${label}.title`, factDeleted)
  assertText(f.body, `${label}.body`, factDeleted)
  assertString(f.confidence, `${label}.confidence`)
  if (!VALID_CONFIDENCE.has(f.confidence as string)) {
    throw new HttpsError(
      'invalid-argument',
      `${label}.confidence must be one of: certain, inferred, tentative.`,
    )
  }
  if (!Array.isArray(f.tags)) {
    throw new HttpsError('invalid-argument', `${label}.tags must be an array.`)
  }
  f.tags.forEach((tag: unknown, i: number) => {
    if (typeof tag !== 'string') {
      throw new HttpsError('invalid-argument', `${label}.tags[${i}] must be a string.`)
    }
  })
  if (f.source_ref !== undefined && f.source_ref !== null && typeof f.source_ref !== 'string') {
    throw new HttpsError('invalid-argument', `${label}.source_ref must be a string or null.`)
  }
  if (f.source_hash !== undefined && f.source_hash !== null && typeof f.source_hash !== 'string') {
    throw new HttpsError('invalid-argument', `${label}.source_hash must be a string or null.`)
  }
  if (f.source_type !== undefined && f.source_type !== null) {
    if (typeof f.source_type !== 'string' || !VALID_SOURCE_TYPE.has(f.source_type as string)) {
      throw new HttpsError(
        'invalid-argument',
        `${label}.source_type must be one of: ${[...VALID_SOURCE_TYPE].join(', ')}.`,
      )
    }
  }
  if (f.last_accessed_at !== undefined && f.last_accessed_at !== null) {
    if (
      typeof f.last_accessed_at !== 'number' ||
      !isFinite(f.last_accessed_at as number) ||
      !Number.isInteger(f.last_accessed_at as number)
    ) {
      throw new HttpsError(
        'invalid-argument',
        `${label}.last_accessed_at must be an integer or null.`,
      )
    }
  }
  if (f.access_count !== undefined && f.access_count !== null) {
    if (
      typeof f.access_count !== 'number' ||
      !isFinite(f.access_count as number) ||
      !Number.isInteger(f.access_count as number) ||
      (f.access_count as number) < 0
    ) {
      throw new HttpsError(
        'invalid-argument',
        `${label}.access_count must be a non-negative integer or null.`,
      )
    }
  }
  if (f.deleted_at !== undefined && f.deleted_at !== null && typeof f.deleted_at !== 'number') {
    throw new HttpsError('invalid-argument', `${label}.deleted_at must be a number or null.`)
  }
  assertNumber(f.created_at, `${label}.created_at`)
  assertNumber(f.updated_at, `${label}.updated_at`)
}

function validateTask(task: unknown, entityId: string, label: string): void {
  if (!task || typeof task !== 'object' || Array.isArray(task)) {
    throw new HttpsError('invalid-argument', `${label} must be an object.`)
  }
  const t = task as Record<string, unknown>
  assertString(t.id, `${label}.id`)
  if (t.entity_id !== entityId) {
    throw new HttpsError(
      'invalid-argument',
      `${label}.entity_id must match the entity key "${entityId}".`,
    )
  }
  const taskDeleted = t.deleted_at !== undefined && t.deleted_at !== null
  assertText(t.description, `${label}.description`, taskDeleted)
  assertString(t.status, `${label}.status`)
  assertNumber(t.priority, `${label}.priority`)
  assertNumber(t.created_at, `${label}.created_at`)
  assertNumber(t.updated_at, `${label}.updated_at`)
  if (t.resolved_at !== undefined && t.resolved_at !== null && typeof t.resolved_at !== 'number') {
    throw new HttpsError('invalid-argument', `${label}.resolved_at must be a number or null.`)
  }
  if (t.deleted_at !== undefined && t.deleted_at !== null && typeof t.deleted_at !== 'number') {
    throw new HttpsError('invalid-argument', `${label}.deleted_at must be a number or null.`)
  }
}

function validateEvent(event: unknown, entityId: string, label: string): void {
  if (!event || typeof event !== 'object' || Array.isArray(event)) {
    throw new HttpsError('invalid-argument', `${label} must be an object.`)
  }
  const e = event as Record<string, unknown>
  assertString(e.id, `${label}.id`)
  if (e.entity_id !== entityId) {
    throw new HttpsError(
      'invalid-argument',
      `${label}.entity_id must match the entity key "${entityId}".`,
    )
  }
  assertString(e.event_type, `${label}.event_type`)
  assertOptionalInteger(e.forgotten_at, `${label}.forgotten_at`)
  const forgotten = e.forgotten_at !== undefined && e.forgotten_at !== null
  assertText(e.summary, `${label}.summary`, forgotten)
  assertNumber(e.created_at, `${label}.created_at`)
}

function validateEdge(edge: unknown, entityId: string, label: string): void {
  if (!edge || typeof edge !== 'object' || Array.isArray(edge)) {
    throw new HttpsError('invalid-argument', `${label} must be an object.`)
  }
  const e = edge as Record<string, unknown>
  assertString(e.id, `${label}.id`)
  if (e.entity_id !== entityId) {
    throw new HttpsError(
      'invalid-argument',
      `${label}.entity_id must match the entity key "${entityId}".`,
    )
  }
  assertString(e.source_id, `${label}.source_id`)
  assertString(e.target_id, `${label}.target_id`)
  assertString(e.edge_type, `${label}.edge_type`)
  assertNumber(e.created_at, `${label}.created_at`)
}

function isMarked(item: unknown, marker: 'deleted_at' | 'forgotten_at'): boolean {
  if (!item || typeof item !== 'object') return false
  const value = (item as Record<string, unknown>)[marker]
  return value !== undefined && value !== null
}

/** Cap live rows at `max` and marked rows (tombstones / forgotten events) at MAX_MARKED_PER_ENTITY. */
function assertWithinCaps(
  entityId: string,
  kind: 'facts' | 'tasks' | 'events',
  items: unknown[],
  marker: 'deleted_at' | 'forgotten_at',
  max: number,
): void {
  const marked = items.filter((item) => isMarked(item, marker)).length
  const live = items.length - marked
  if (live > max) {
    throw new HttpsError(
      'invalid-argument',
      `Entity "${entityId}" may not contain more than ${max} ${kind}.`,
    )
  }
  if (marked > MAX_MARKED_PER_ENTITY) {
    const what = marker === 'deleted_at' ? `deleted ${kind}` : `forgotten ${kind}`
    throw new HttpsError(
      'invalid-argument',
      `Entity "${entityId}" may not contain more than ${MAX_MARKED_PER_ENTITY} ${what}.`,
    )
  }
}

/**
 * One row per event id, a forgotten copy winning over a live one. ON CONFLICT DO UPDATE
 * rejects a batch that proposes the same key twice, which would fail the whole sync.
 */
export function dedupeEventsById<T extends { id: string; forgotten_at?: number | null }>(
  events: T[],
): T[] {
  const byId = new Map<string, T>()
  for (const e of events) {
    const prev = byId.get(e.id)
    if (!prev || (prev.forgotten_at == null && e.forgotten_at != null)) byId.set(e.id, e)
  }
  return [...byId.values()]
}

/** Request capabilities; anything malformed or absent means "legacy client". */
export function parseCapabilities(data: unknown): WikiSyncCapabilities {
  const caps =
    data && typeof data === 'object' ? (data as Record<string, unknown>).capabilities : undefined
  const forgottenEvents =
    !!caps && typeof caps === 'object' && (caps as Record<string, unknown>).forgottenEvents === true
  return { forgottenEvents }
}

/**
 * Blank the text of every tombstone and forgotten event before storage (#955): Cloud SQL
 * keeps no text for a deleted memory, whatever the client sent. Live rows pass unchanged.
 */
export function hollowDeletedForStorage(dump: MemoryDump): MemoryDump {
  const entities: Record<string, MemoryBundle> = {}
  for (const [entityId, bundle] of Object.entries(dump.entities)) {
    entities[entityId] = {
      ...bundle,
      facts: (bundle.facts ?? []).map((f) =>
        f.deleted_at == null
          ? f
          : { ...f, title: '', body: '', tags: [], source_ref: null, source_hash: null },
      ),
      tasks: (bundle.tasks ?? []).map((t) =>
        t.deleted_at == null ? t : { ...t, description: '' },
      ),
      events: (bundle.events ?? []).map((e) =>
        e.forgotten_at == null ? e : { ...e, summary: '' },
      ),
    }
  }
  return { ...dump, entities }
}

function parseInput(data: unknown): MemoryDump {
  if (!data || typeof data !== 'object') {
    throw new HttpsError('invalid-argument', 'Request body must be an object.')
  }

  const d = data as Record<string, unknown>
  if (!d.dump || typeof d.dump !== 'object') {
    throw new HttpsError('invalid-argument', 'dump is required.')
  }

  const rawDump = d.dump as Record<string, unknown>
  assertNumber(rawDump.generatedAt, 'dump.generatedAt')
  if (
    !rawDump.entities ||
    typeof rawDump.entities !== 'object' ||
    Array.isArray(rawDump.entities)
  ) {
    throw new HttpsError('invalid-argument', 'dump.entities must be an object.')
  }

  const entities = rawDump.entities as Record<string, unknown>
  const entityIds = Object.keys(entities)
  if (entityIds.length > MAX_ENTITIES) {
    throw new HttpsError(
      'invalid-argument',
      `dump.entities may not contain more than ${MAX_ENTITIES} entities.`,
    )
  }

  for (const entityId of entityIds) {
    if (!UUID_PATTERN.test(entityId)) {
      throw new HttpsError('invalid-argument', `Entity key "${entityId}" is not a valid UUID.`)
    }
  }

  for (const [entityId, bundle] of Object.entries(entities)) {
    if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle)) {
      throw new HttpsError('invalid-argument', `Entity "${entityId}" must be an object.`)
    }
    const b = bundle as Record<string, unknown>
    if (!Array.isArray(b.facts)) {
      throw new HttpsError('invalid-argument', `Entity "${entityId}".facts must be an array.`)
    }
    if (!Array.isArray(b.tasks)) {
      throw new HttpsError('invalid-argument', `Entity "${entityId}".tasks must be an array.`)
    }
    if (!Array.isArray(b.events)) {
      throw new HttpsError('invalid-argument', `Entity "${entityId}".events must be an array.`)
    }
    if (b.edges !== undefined && !Array.isArray(b.edges)) {
      throw new HttpsError('invalid-argument', `Entity "${entityId}".edges must be an array.`)
    }
    const edges = (b.edges as unknown[] | undefined) ?? []

    // Live rows and tombstones are capped separately (#955): uploading tombstones must
    // not push an entity that sits near a cap into a rejected sync.
    assertWithinCaps(entityId, 'facts', b.facts, 'deleted_at', MAX_FACTS_PER_ENTITY)
    assertWithinCaps(entityId, 'tasks', b.tasks, 'deleted_at', MAX_TASKS_PER_ENTITY)
    assertWithinCaps(entityId, 'events', b.events, 'forgotten_at', MAX_EVENTS_PER_ENTITY)
    if (edges.length > MAX_EDGES_PER_ENTITY) {
      throw new HttpsError(
        'invalid-argument',
        `Entity "${entityId}" may not contain more than ${MAX_EDGES_PER_ENTITY} edges.`,
      )
    }

    b.facts.forEach((f: unknown, i: number) =>
      validateFact(f, entityId, `Entity "${entityId}".facts[${i}]`),
    )
    b.tasks.forEach((t: unknown, i: number) =>
      validateTask(t, entityId, `Entity "${entityId}".tasks[${i}]`),
    )
    b.events.forEach((e: unknown, i: number) =>
      validateEvent(e, entityId, `Entity "${entityId}".events[${i}]`),
    )
    edges.forEach((e: unknown, i: number) =>
      validateEdge(e, entityId, `Entity "${entityId}".edges[${i}]`),
    )
    if (b.ontology !== undefined) {
      validateOntology(b.ontology, `Entity "${entityId}".ontology`)
    }
  }

  return d.dump as unknown as MemoryDump
}

type WikiDb = Awaited<ReturnType<typeof getDb>>

/** Exported for SQL-level verification; `db` defaults to the Cloud SQL pool. */
export async function fetchMergedDump(
  entityIds: string[],
  userId: string,
  opts: FetchMergedDumpOptions = {},
  dbOverride?: WikiDb,
): Promise<MemoryDump> {
  if (entityIds.length === 0) {
    return { generatedAt: Date.now(), entities: {} }
  }
  const db = dbOverride ?? (await getDb())
  const retentionCutoff = Date.now() - WIKI_EVENTS_RETENTION_MS

  // Use SQL window functions (ROW_NUMBER OVER PARTITION BY entity_id) to enforce
  // per-entity caps directly in the database with a single query per table.
  // Each entity gets its own row-number sequence so no "hot" entity can starve
  // others. Tombstones (deleted_at NOT NULL) sort first within each partition so
  // cross-device deletions are always included within the per-entity cap —
  // matching the LWW deletion propagation requirement from the spec.
  type FactRow = {
    id: string
    entity_id: string
    title: string
    body: string
    confidence: string
    tags: unknown
    source_ref: string | null
    source_hash: string | null
    source_type: string
    last_accessed_at: string | null
    access_count: string | number | null
    created_at: string
    updated_at: string
    deleted_at: string | null
  }
  type TaskRow = {
    id: string
    entity_id: string
    description: string
    status: string
    priority: string | number
    created_at: string
    updated_at: string
    resolved_at: string | null
    deleted_at: string | null
  }
  type EventRow = {
    id: string
    entity_id: string
    event_type: string
    summary: string
    created_at: string
    forgotten_at: string | null
  }
  type EdgeRow = {
    id: string
    entity_id: string
    source_id: string
    target_id: string
    edge_type: string
    created_at: string
  }
  type OntologyRow = {
    entity_id: string
    mode: string
    manifest: unknown
  }

  // Format entity IDs as PostgreSQL array literal for ANY() operator.
  // Build the SQL dynamically to avoid parameterization issues with array casts.
  // e.g. ['id1', 'id2'] becomes ARRAY['id1'::uuid,'id2'::uuid]
  // Entity IDs are pre-validated against UUID_PATTERN at the call boundary before
  // fetchMergedDump is ever invoked, so sql.raw() is safe — no unvalidated input
  // can reach this point.
  const arrayLiteral = sql.raw(`ARRAY[${entityIds.map((id) => `'${id}'::uuid`).join(',')}]`)

  // Live rows and tombstones (facts, tasks) or forget markers (events) rank in separate
  // partitions, each capped at the live cap: tombstones are kept forever (#955), so a
  // shared cap would let them crowd every live row out of the response, or the reverse.
  const [factResult, taskResult, eventResult, edgeResult, ontologyResult] = await Promise.all([
    db.execute<FactRow>(sql`
      WITH ranked AS (
        SELECT *,
          ROW_NUMBER() OVER (
            PARTITION BY entity_id, (deleted_at IS NULL)
            ORDER BY deleted_at DESC NULLS LAST, updated_at DESC
          ) AS rn
        FROM llm_wiki_entries
        WHERE entity_id = ANY(${arrayLiteral})
          AND user_id = ${userId}::uuid
      )
      SELECT * FROM ranked
      WHERE rn <= ${MAX_FACTS_PER_ENTITY} OR (deleted_at IS NOT NULL AND ${idIn(opts.liveFactIds)})
    `),
    db.execute<TaskRow>(sql`
      WITH ranked AS (
        SELECT *,
          ROW_NUMBER() OVER (
            PARTITION BY entity_id, (deleted_at IS NULL)
            ORDER BY deleted_at DESC NULLS LAST, updated_at DESC
          ) AS rn
        FROM llm_wiki_tasks
        WHERE entity_id = ANY(${arrayLiteral})
          AND user_id = ${userId}::uuid
      )
      SELECT * FROM ranked
      WHERE rn <= ${MAX_TASKS_PER_ENTITY} OR (deleted_at IS NOT NULL AND ${idIn(opts.liveTaskIds)})
    `),
    db.execute<EventRow>(sql`
      WITH ranked AS (
        SELECT *,
          ROW_NUMBER() OVER (
            PARTITION BY entity_id, (forgotten_at IS NULL)
            ORDER BY created_at DESC
          ) AS rn
        FROM llm_wiki_events
        WHERE entity_id = ANY(${arrayLiteral})
          AND user_id = ${userId}::uuid
          AND created_at >= ${retentionCutoff}
          ${opts.includeForgottenEvents ? sql`` : sql`AND forgotten_at IS NULL`}
      )
            SELECT * FROM ranked
      WHERE rn <= ${MAX_EVENTS_PER_ENTITY}
        OR (forgotten_at IS NOT NULL AND ${idIn(opts.liveEventIds)})
    `),
    db.execute<EdgeRow>(sql`
      WITH ranked AS (
        SELECT *,
          ROW_NUMBER() OVER (
            PARTITION BY entity_id
            ORDER BY created_at DESC, id DESC
          ) AS rn
        FROM llm_wiki_edges
        WHERE entity_id = ANY(${arrayLiteral})
          AND user_id = ${userId}::uuid
      )
      SELECT * FROM ranked WHERE rn <= ${MAX_EDGES_PER_ENTITY}
    `),
    db.execute<OntologyRow>(sql`
      SELECT entity_id, mode, manifest FROM llm_wiki_ontology
      WHERE entity_id = ANY(${arrayLiteral}) AND user_id = ${userId}::uuid
    `),
  ])

  const entities: Record<string, MemoryBundle> = {}
  for (const entityId of entityIds) {
    entities[entityId] = { facts: [], tasks: [], events: [], edges: [] }
  }

  for (const r of factResult.rows) {
    const entity = entities[r.entity_id]
    if (!entity) continue
    entity.facts.push({
      id: r.id,
      entity_id: r.entity_id,
      title: r.title,
      body: r.body,
      confidence: r.confidence,
      tags: (r.tags ?? []) as string[],
      source_type: normalizeSourceTypeForExport(r.source_type ?? null),
      source_ref: r.source_ref ?? null,
      source_hash: r.source_hash ?? null,
      last_accessed_at: r.last_accessed_at != null ? Number(r.last_accessed_at) : null,
      access_count: r.access_count != null ? Number(r.access_count) : 0,
      created_at: Number(r.created_at),
      updated_at: Number(r.updated_at),
      deleted_at: r.deleted_at != null ? Number(r.deleted_at) : null,
    })
  }

  for (const r of taskResult.rows) {
    const entity = entities[r.entity_id]
    if (!entity) continue
    entity.tasks.push({
      id: r.id,
      entity_id: r.entity_id,
      description: r.description,
      status: r.status,
      priority: Number(r.priority),
      created_at: Number(r.created_at),
      updated_at: Number(r.updated_at),
      resolved_at: r.resolved_at != null ? Number(r.resolved_at) : null,
      deleted_at: r.deleted_at != null ? Number(r.deleted_at) : null,
    })
  }

  for (const r of eventResult.rows) {
    const entity = entities[r.entity_id]
    if (!entity) continue
    entity.events.push({
      id: r.id,
      entity_id: r.entity_id,
      event_type: r.event_type,
      summary: r.summary,
      created_at: Number(r.created_at),
      ...(r.forgotten_at != null ? { forgotten_at: Number(r.forgotten_at) } : {}),
    })
  }

  for (const r of edgeResult.rows) {
    const entity = entities[r.entity_id]
    if (!entity) continue
    entity.edges!.push({
      id: r.id,
      entity_id: r.entity_id,
      source_id: r.source_id,
      target_id: r.target_id,
      edge_type: r.edge_type,
      created_at: Number(r.created_at),
    })
  }

  for (const r of ontologyResult.rows) {
    const entity = entities[r.entity_id]
    if (!entity) continue
    entity.ontology = {
      mode: r.mode as WikiOntology['mode'],
      manifest: (r.manifest ?? null) as WikiOntology['manifest'],
    }
  }

  return { generatedAt: Date.now(), entities }
}

/** Exported for SQL-level verification; `db` defaults to the Cloud SQL pool. */
/**
 * A tombstone refuses a live upload of the same row, even a newer one (core rule 13). Old
 * clients (engine 8.x) import a row only when it is strictly newer, so they would never
 * apply that older tombstone and would keep the memory forever. Move the tombstone's
 * updated_at past the live copy's so every client version applies it on the way back.
 */
async function bumpTombstonesOverLiveUploads(
  tx: Parameters<Parameters<WikiDb['transaction']>[0]>[0],
  table: 'llm_wiki_entries' | 'llm_wiki_tasks',
  userId: string,
  rows: Array<{ id: string; updated_at: number; deleted_at?: number | null }>,
): Promise<void> {
  for (const live of chunked(rows.filter((r) => r.deleted_at == null))) {
    if (live.length === 0) continue
    await tx.execute(sql`
      UPDATE ${sql.identifier(table)} AS t SET updated_at = v.updated_at + 1
      FROM (VALUES ${sql.join(
        live.map((r) => sql`(${r.id}::text, ${r.updated_at}::bigint)`),
        sql`, `,
      )}) AS v(id, updated_at)
      WHERE t.user_id = ${userId}::uuid
        AND t.id = v.id
        AND t.deleted_at IS NOT NULL
        AND t.updated_at <= v.updated_at
    `)
  }
}

export async function upsertWikiData(
  dump: MemoryDump,
  userId: string,
  dbOverride?: WikiDb,
): Promise<void> {
  const db = dbOverride ?? (await getDb())
  // Idempotent with the handler's pass: storage never receives tombstone text (#955).
  const hollowed = hollowDeletedForStorage(dump)

  await db.transaction(async (tx) => {
    for (const [entityId, bundle] of Object.entries(hollowed.entities)) {
      for (const facts of chunked(bundle.facts ?? [])) {
        await tx
          .insert(llmWikiEntries)
          .values(
            facts.map((f) => ({
              id: f.id,
              entityId,
              userId,
              title: f.title,
              body: f.body,
              confidence: f.confidence,
              tags: f.tags,
              sourceRef: f.source_ref ?? null,
              sourceHash: f.source_hash ?? null,
              sourceType: normalizeSourceTypeForStorage(f.source_type),
              lastAccessedAt: f.last_accessed_at ?? null,
              accessCount: f.access_count ?? 0,
              createdAt: f.created_at,
              updatedAt: f.updated_at,
              deletedAt: f.deleted_at ?? null,
            })),
          )
          .onConflictDoUpdate({
            target: [llmWikiEntries.id, llmWikiEntries.userId],
            set: {
              title: sql`excluded.title`,
              body: sql`excluded.body`,
              confidence: sql`excluded.confidence`,
              tags: sql`excluded.tags`,
              sourceRef: sql`excluded.source_ref`,
              sourceHash: sql`excluded.source_hash`,
              sourceType: sql`excluded.source_type`,
              lastAccessedAt: sql`excluded.last_accessed_at`,
              accessCount: sql`excluded.access_count`,
              updatedAt: sql`GREATEST(excluded.updated_at, ${llmWikiEntries.updatedAt})`,
              deletedAt: sql`excluded.deleted_at`,
            },
            // Last write wins, except a live row never revives a tombstone (core rule 13),
            // and an incoming tombstone always lands on a live row, even an older one: core
            // importDump applies tombstones regardless of updated_at. updated_at never moves back.
            where: sql`(excluded.deleted_at IS NOT NULL AND ${llmWikiEntries.deletedAt} IS NULL) OR (excluded.updated_at > ${llmWikiEntries.updatedAt} AND (${llmWikiEntries.deletedAt} IS NULL OR excluded.deleted_at IS NOT NULL))`,
          })
      }

      // A tombstone keeps no embedding: the vector encodes the deleted text (#955).
      // (functions' schema mirror does not declare the pgvector column, so raw SQL.)
      const tombstoneIds = (bundle.facts ?? []).filter((f) => f.deleted_at != null).map((f) => f.id)
      if (tombstoneIds.length > 0) {
        await tx.execute(sql`
          UPDATE llm_wiki_entries SET embedding = NULL
          WHERE user_id = ${userId}::uuid
            AND id IN (${sql.join(
              tombstoneIds.map((id) => sql`${id}`),
              sql`, `,
            )})
            AND deleted_at IS NOT NULL
            AND embedding IS NOT NULL
        `)
      }

      await bumpTombstonesOverLiveUploads(tx, 'llm_wiki_entries', userId, bundle.facts ?? [])

      for (const tasks of chunked(bundle.tasks ?? [])) {
        await tx
          .insert(llmWikiTasks)
          .values(
            tasks.map((t) => ({
              id: t.id,
              entityId,
              userId,
              description: t.description,
              status: t.status,
              priority: t.priority,
              createdAt: t.created_at,
              updatedAt: t.updated_at,
              resolvedAt: t.resolved_at ?? null,
              deletedAt: t.deleted_at ?? null,
            })),
          )
          .onConflictDoUpdate({
            target: [llmWikiTasks.id, llmWikiTasks.userId],
            set: {
              description: sql`excluded.description`,
              status: sql`excluded.status`,
              priority: sql`excluded.priority`,
              updatedAt: sql`GREATEST(excluded.updated_at, ${llmWikiTasks.updatedAt})`,
              resolvedAt: sql`excluded.resolved_at`,
              deletedAt: sql`excluded.deleted_at`,
            },
            // Last write wins, except a live row never revives a tombstone (core rule 13),
            // and an incoming tombstone always lands on a live row, even an older one: core
            // importDump applies tombstones regardless of updated_at. updated_at never moves back.
            where: sql`(excluded.deleted_at IS NOT NULL AND ${llmWikiTasks.deletedAt} IS NULL) OR (excluded.updated_at > ${llmWikiTasks.updatedAt} AND (${llmWikiTasks.deletedAt} IS NULL OR excluded.deleted_at IS NOT NULL))`,
          })
      }

      await bumpTombstonesOverLiveUploads(tx, 'llm_wiki_tasks', userId, bundle.tasks ?? [])

      if (bundle.events && bundle.events.length > 0) {
        await tx
          .insert(llmWikiEvents)
          .values(
            dedupeEventsById(bundle.events).map((e) => ({
              id: e.id,
              entityId,
              userId,
              eventType: e.event_type,
              summary: e.summary,
              createdAt: e.created_at,
              forgottenAt: e.forgotten_at ?? null,
            })),
          )
          // Events are immutable except for the forget marker: the first forget wins, is
          // never cleared, and blanks the summary (#955). Live re-sends are no-ops.
          .onConflictDoUpdate({
            target: [llmWikiEvents.id, llmWikiEvents.userId],
            set: {
              forgottenAt: sql`excluded.forgotten_at`,
              summary: sql`''`,
            },
            where: sql`excluded.forgotten_at IS NOT NULL AND ${llmWikiEvents.forgottenAt} IS NULL`,
          })
      }

      if (bundle.edges && bundle.edges.length > 0) {
        await tx
          .insert(llmWikiEdges)
          .values(
            bundle.edges.map((e) => ({
              id: e.id,
              entityId,
              userId,
              sourceId: e.source_id,
              targetId: e.target_id,
              edgeType: e.edge_type,
              createdAt: e.created_at,
            })),
          )
          .onConflictDoNothing()
      }

      if (bundle.ontology) {
        await tx
          .insert(llmWikiOntology)
          .values({
            entityId,
            userId,
            mode: bundle.ontology.mode,
            manifest: bundle.ontology.manifest,
            updatedAt: Date.now(),
          })
          .onConflictDoUpdate({
            target: [llmWikiOntology.entityId, llmWikiOntology.userId],
            set: {
              mode: sql`excluded.mode`,
              manifest: sql`excluded.manifest`,
              updatedAt: sql`excluded.updated_at`,
            },
          })
      }
    }
  })
}

export const wikiSyncHandler = async (
  request: CallableRequest,
  options: WikiSyncOptions = {},
): Promise<{ remoteDump: MemoryDump }> => {
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'Authentication required.')
  }

  const decoded: DecodedIdToken = request.auth.token as DecodedIdToken
  if (!decoded || decoded.uid !== request.auth.uid) {
    throw new HttpsError('unauthenticated', 'Invalid Firebase authentication token.')
  }

  const email = decoded.email
  if (!email) {
    throw new HttpsError('failed-precondition', 'Firebase user email is required.')
  }

  const dump = hollowDeletedForStorage(parseInput(request.data))
  const capabilities = parseCapabilities(request.data)

  const getUser =
    options.getUser ?? ((args) => userRepository.getOrCreateUserByFirebaseIdentity(args))
  const credits = options.creditService ?? defaultCreditService

  let user: Awaited<ReturnType<typeof userRepository.getOrCreateUserByFirebaseIdentity>>
  try {
    user = await getUser({
      firebaseUid: request.auth.uid,
      email,
      displayName: decoded.name || null,
      avatarUrl: decoded.picture || null,
    })
  } catch (error: unknown) {
    logger.error('Failed to bootstrap user in wikiSync', { firebaseUid: request.auth.uid, error })
    throw new HttpsError('internal', 'Failed to bootstrap user.')
  }

  // Validate that every entity in the dump belongs to this user and is saved to cloud.
  const entityIds = Object.keys(dump.entities)
  if (entityIds.length > 0) {
    if (options.validateEntityOwnership) {
      await options.validateEntityOwnership(entityIds, user.id)
    } else {
      const db = await getDb()
      const ownedChars = await db
        .select({ id: characters.id })
        .from(characters)
        .where(
          and(
            inArray(characters.id, entityIds),
            eq(characters.userId, user.id),
            eq(characters.saveToCloud, true),
          ),
        )
      const ownedIds = new Set(ownedChars.map((c) => c.id))
      for (const entityId of entityIds) {
        if (!ownedIds.has(entityId)) {
          throw new HttpsError(
            'permission-denied',
            'One or more entities do not belong to this user.',
          )
        }
      }
    }
  }

  const spendAllocations = await credits.spendCredits(user.id, WIKI_CREDIT_COST, 'wiki_sync')
  if (spendAllocations === null) {
    throw new HttpsError('failed-precondition', 'Insufficient credits.')
  }

  try {
    if (options.upsertData) {
      await options.upsertData(dump, user.id)
    } else if (options.upsertEntries) {
      const allFacts = Object.values(dump.entities).flatMap((b) => b.facts ?? [])
      await options.upsertEntries(allFacts, user.id)
    } else {
      await upsertWikiData(dump, user.id)
    }
  } catch (error) {
    logger.error('wikiSync upsert failed', { userId: user.id, entityIds, error })
    try {
      await credits.refundCredit(user.id, spendAllocations)
    } catch (refundError) {
      logger.error('Failed to refund credits after wikiSync failure', {
        userId: user.id,
        spendAllocations,
        error: refundError,
      })
    }

    if (error instanceof HttpsError) throw error
    throw new HttpsError('internal', 'Failed to sync wiki data.')
  }

  const fetchOpts: FetchMergedDumpOptions = {
    includeForgottenEvents: capabilities.forgottenEvents,
    ...liveIdsInDump(dump),
  }
  const remoteDump = options.fetchMergedDump
    ? await options.fetchMergedDump(entityIds, user.id, fetchOpts)
    : entityIds.length > 0
      ? await fetchMergedDump(entityIds, user.id, fetchOpts)
      : { generatedAt: Date.now(), entities: {} }

  return { remoteDump }
}

export const wikiSync = onCall(
  {
    region: DEFAULT_REGION,
    enforceAppCheck: true,
    invoker: 'public',
    secrets: [...CLOUD_SQL_SECRETS],
  },
  (request) => wikiSyncHandler(request),
)

/**
 * Deletion propagation regression (#955, docs/superpowers/specs/2026-12-07-wiki-deletion-propagation-design.md).
 *
 * Real core on in-memory SQLite. Before the fix, a forgotten fact was never exported for sync,
 * the 3-day prune removed the local tombstone, and the cloud's live copy came back on the next
 * merge. `cloud` below is a minimal model of functions/src/wikiSync.ts's merge rules
 * (last-write-wins, tombstone wins, hollow on write, first forget wins).
 */
import type { SQLiteDatabase } from 'expo-sqlite'
import type {
  WikiMemory,
  WikiFact,
  WikiEvent,
  WikiTask,
} from '@equationalapplications/expo-llm-wiki'

jest.mock('expo-sqlite', () => {
  const { createExpoSqliteBetterSqlite3Mock } = require('./helpers/expoSqliteBetterSqlite3Mock')
  return createExpoSqliteBetterSqlite3Mock()
})
jest.mock('~/services/apiClient', () => ({
  generateEmbedding: jest.fn().mockResolvedValue({ data: { embedding: [] } }),
  wikiLlm: jest.fn(),
  wikiSync: jest.fn(),
}))

import { createWiki } from '@equationalapplications/expo-llm-wiki'
import { createWikiLlmProvider } from '~/services/wikiLlmProvider'
import {
  CLOUD_SYNC_EXPORT_OPTIONS,
  fromCloudBundle,
  toCloudBundle,
} from '~/services/wikiSyncPayload'
import type { WikiSyncBundle } from '~/services/apiClient'

const LOCAL = 'char-local'
const CLOUD = '00000000-0000-4000-8000-000000000001'
const DAY = 24 * 60 * 60 * 1000
const PREFIX = 'regr_'

function fact(id: string, at: number, over: Partial<WikiFact> = {}): WikiFact {
  return {
    id,
    entity_id: LOCAL,
    title: `secret title ${id}`,
    body: `secret body ${id}`,
    tags: ['private'],
    confidence: 'certain',
    source_type: 'immutable_document',
    source_ref: null,
    source_hash: null,
    last_accessed_at: null,
    access_count: 0,
    created_at: at,
    updated_at: at,
    deleted_at: null,
    ...over,
  } as WikiFact
}

function task(id: string, at: number): WikiTask {
  return {
    id,
    entity_id: LOCAL,
    description: `secret task ${id}`,
    status: 'pending',
    priority: 1,
    created_at: at,
    updated_at: at,
    resolved_at: null,
    deleted_at: null,
  } as WikiTask
}

function event(id: string, at: number): WikiEvent {
  return {
    id,
    entity_id: LOCAL,
    event_type: 'observation',
    summary: `secret summary ${id}`,
    created_at: at,
  } as WikiEvent
}

/** Minimal model of the server merge rules in functions/src/wikiSync.ts. */
function createCloud() {
  const facts = new Map<string, WikiFact>()
  const tasks = new Map<string, WikiTask>()
  const events = new Map<string, WikiEvent>()
  return {
    facts,
    events,
    upsert(bundle: WikiSyncBundle) {
      for (const f of bundle.facts) {
        const cur = facts.get(f.id)
        const newer = !cur || f.updated_at > cur.updated_at
        const tombstoneWins = !cur || cur.deleted_at == null || f.deleted_at != null
        const deletesLive = !!cur && cur.deleted_at == null && f.deleted_at != null
        if (deletesLive || (newer && tombstoneWins)) {
          const updated_at = Math.max(f.updated_at, cur?.updated_at ?? 0)
          facts.set(
            f.id,
            f.deleted_at == null
              ? f
              : { ...f, updated_at, title: '', body: '', tags: [], source_ref: null },
          )
        }
      }
      for (const t of bundle.tasks) {
        const cur = tasks.get(t.id)
        if (
          (!!cur && cur.deleted_at == null && t.deleted_at != null) ||
          ((!cur || t.updated_at > cur.updated_at) &&
            (!cur || cur.deleted_at == null || t.deleted_at != null))
        ) {
          tasks.set(t.id, t.deleted_at == null ? t : { ...t, description: '' })
        }
      }
      for (const e of bundle.events) {
        const cur = events.get(e.id)
        const forgottenAt = cur?.forgotten_at ?? e.forgotten_at ?? null
        const base = cur ?? e
        events.set(
          e.id,
          forgottenAt != null ? { ...base, forgotten_at: forgottenAt, summary: '' } : base,
        )
      }
    },
    dump(): WikiSyncBundle {
      return {
        facts: [...facts.values()],
        tasks: [...tasks.values()],
        events: [...events.values()],
        edges: [],
      }
    },
  }
}

describe('wiki sync deletion propagation (#955)', () => {
  let wiki: WikiMemory
  let db: SQLiteDatabase
  let cloud: ReturnType<typeof createCloud>

  async function sync(now = Date.now()) {
    const local = await wiki.exportDump([LOCAL], CLOUD_SYNC_EXPORT_OPTIONS)
    cloud.upsert(toCloudBundle(local.entities[LOCAL], CLOUD))
    await wiki.importDump(
      { generatedAt: now, entities: { [LOCAL]: fromCloudBundle(cloud.dump(), LOCAL, now) } },
      { merge: true },
    )
  }

  async function liveFactIds() {
    const d = await wiki.exportDump([LOCAL])
    return (d.entities[LOCAL]?.facts ?? []).map((f) => f.id)
  }

  /** Age every local tombstone past pruneRetainSoftDeletedFor, then prune. */
  async function ageTombstonesAndPrune() {
    const old = Date.now() - 5 * DAY
    await db.runAsync(`UPDATE ${PREFIX}entries SET deleted_at = ? WHERE deleted_at IS NOT NULL`, [
      old,
    ])
    await db.runAsync(`UPDATE ${PREFIX}tasks SET deleted_at = ? WHERE deleted_at IS NOT NULL`, [
      old,
    ])
    await wiki.runPrune(LOCAL, { vacuum: false })
  }

  beforeEach(async () => {
    const { openDatabaseSync } = require('expo-sqlite')
    db = openDatabaseSync(':memory:') as SQLiteDatabase
    wiki = createWiki(db, {
      llmProvider: createWikiLlmProvider(),
      config: {
        tablePrefix: PREFIX,
        pruneRetainSoftDeletedFor: 3,
        pruneEventsAfter: 14,
        librarian: { strategy: 'legacy' },
      },
    } as never) as WikiMemory
    await wiki.setup()
    cloud = createCloud()
    const at = Date.now() - 2 * DAY
    await wiki.importDump({
      generatedAt: at,
      entities: {
        [LOCAL]: {
          facts: [fact('f1', at), fact('f2', at)],
          tasks: [task('t1', at)],
          events: [event('e1', at)],
          edges: [],
        },
      },
    } as never)
    await sync()
    expect(cloud.facts.get('f1')?.body).toBe('secret body f1')
  })

  it('a forgotten fact reaches the cloud hollow and never comes back after the local prune', async () => {
    await wiki.forget(LOCAL, { entryId: 'f1' })
    await sync()

    const stored = cloud.facts.get('f1')!
    expect(stored.deleted_at).not.toBeNull()
    expect([stored.title, stored.body, stored.tags]).toEqual(['', '', []])

    await ageTombstonesAndPrune()
    await sync()
    expect(await liveFactIds()).toEqual(['f2'])
  })

  it('the upload itself carries no text for a deleted fact or task', async () => {
    await wiki.forget(LOCAL, { entryId: 'f1' })
    await wiki.forget(LOCAL, { taskId: 't1' })
    const local = await wiki.exportDump([LOCAL], CLOUD_SYNC_EXPORT_OPTIONS)
    const wire = toCloudBundle(local.entities[LOCAL], CLOUD)
    const f1 = wire.facts.find((f) => f.id === 'f1')!
    const t1 = wire.tasks.find((t) => t.id === 't1')!
    expect(f1.deleted_at).not.toBeNull()
    expect([f1.title, f1.body, f1.tags]).toEqual(['', '', []])
    expect(t1.deleted_at).not.toBeNull()
    expect(t1.description).toBe('')
    expect(JSON.stringify(wire)).not.toContain('secret body f1')
    expect(JSON.stringify(wire)).not.toContain('secret task t1')
  })

  it('a stale live copy from another device cannot revive a cloud tombstone', async () => {
    await wiki.forget(LOCAL, { entryId: 'f1' })
    await sync()
    // Another device edits f1 after the delete, without having seen it.
    cloud.upsert(
      toCloudBundle(
        { facts: [fact('f1', Date.now() + 1000)], tasks: [], events: [], edges: [] },
        CLOUD,
      ),
    )
    expect(cloud.facts.get('f1')?.deleted_at).not.toBeNull()
    await ageTombstonesAndPrune()
    await sync()
    expect(await liveFactIds()).toEqual(['f2'])
  })

  it('a delete still lands when another device wrote a newer live copy first', async () => {
    // Another device (or a fast clock) uploads a live f1 stamped after the local delete.
    cloud.upsert(
      toCloudBundle(
        { facts: [fact('f1', Date.now() + 60_000)], tasks: [], events: [], edges: [] },
        CLOUD,
      ),
    )
    await wiki.forget(LOCAL, { entryId: 'f1' })
    await sync()
    expect(cloud.facts.get('f1')?.deleted_at).not.toBeNull()
    await ageTombstonesAndPrune()
    await sync()
    expect(await liveFactIds()).toEqual(['f2'])
  })

  it('a forgotten event reaches the cloud hollow and stays forgotten', async () => {
    await wiki.forget(LOCAL, { eventId: 'e1' })
    await sync()
    const stored = cloud.events.get('e1')!
    expect(stored.forgotten_at).not.toBeNull()
    expect(stored.summary).toBe('')

    // Even after the device hard-deletes it, the cloud's copy comes back forgotten, not live.
    await db.runAsync(`DELETE FROM ${PREFIX}events WHERE id = 'e1'`)
    await sync()
    const live = await wiki.exportDump([LOCAL])
    expect(live.entities[LOCAL]?.events.map((e) => e.id)).toEqual([])
  })

  it('an event older than the local retention is not re-imported from the cloud', async () => {
    const now = Date.now()
    cloud.upsert({ facts: [], tasks: [], events: [event('e-old', now - 20 * DAY)], edges: [] })
    await sync(now)
    const local = await wiki.exportDump([LOCAL], CLOUD_SYNC_EXPORT_OPTIONS)
    expect(local.entities[LOCAL]?.events.map((e) => e.id)).toEqual(['e1'])
  })
})

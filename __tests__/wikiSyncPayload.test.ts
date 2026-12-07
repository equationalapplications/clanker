import {
  fromCloudBundle,
  hollowEvent,
  hollowFact,
  hollowTask,
  toCloudBundle,
} from '~/services/wikiSyncPayload'
import { WIKI_PRUNE_EVENTS_AFTER_DAYS } from '~/constants/wikiRetention'

const DAY = 24 * 60 * 60 * 1000

const liveFact = {
  id: 'f1',
  entity_id: 'local',
  title: 'T',
  body: 'B',
  tags: ['x'],
  confidence: 'certain',
  source_type: 'librarian_inferred',
  source_ref: 'doc',
  source_hash: 'h',
  created_at: 1,
  updated_at: 2,
  deleted_at: null,
} as any

describe('wikiSyncPayload', () => {
  it('leaves live rows untouched', () => {
    expect(hollowFact(liveFact)).toBe(liveFact)
    const task = { id: 't', description: 'd', deleted_at: null } as any
    expect(hollowTask(task)).toBe(task)
    const event = { id: 'e', summary: 's' } as any
    expect(hollowEvent(event)).toBe(event)
  })

  it('blanks the text of tombstones and forgotten events', () => {
    expect(hollowFact({ ...liveFact, deleted_at: 5 })).toMatchObject({
      title: '',
      body: '',
      tags: [],
      source_ref: null,
      source_hash: null,
      deleted_at: 5,
      updated_at: 2,
    })
    const derived = hollowFact({
      ...liveFact,
      deleted_at: 5,
      embedding_blob: new Uint8Array([1, 2, 3]),
      okf_extra: { note: 'secret' },
      okf_verified: [{ by: 'x' }],
      derived_events: ['e1'],
      source_pointer: { kind: 'event', id: 'e1' },
    })
    for (const key of [
      'embedding_blob',
      'okf_extra',
      'okf_verified',
      'derived_events',
      'source_pointer',
    ]) {
      expect(derived).not.toHaveProperty(key)
    }
    expect(hollowTask({ id: 't', description: 'd', deleted_at: 5 } as any).description).toBe('')
    const okfTask = hollowTask({
      id: 't',
      description: 'd',
      deleted_at: 5,
      okf_extra: { notes: 'private' },
      okf_sources: [{ ref: 'x' }],
      stale_after_raw: '30d',
    } as any)
    expect(JSON.stringify(okfTask)).not.toContain('private')
    for (const key of ['okf_extra', 'okf_sources', 'stale_after_raw']) {
      expect(okfTask).not.toHaveProperty(key)
    }
    expect(hollowEvent({ id: 'e', summary: 's', forgotten_at: 5 } as any)).toMatchObject({
      summary: '',
      forgotten_at: 5,
    })
  })

  it('toCloudBundle re-keys every row and maps source types for the wire', () => {
    const wire = toCloudBundle(
      {
        facts: [liveFact],
        tasks: [{ id: 't', entity_id: 'local' } as any],
        events: [{ id: 'e', entity_id: 'local' } as any],
        edges: [{ id: 'g', entity_id: 'local' } as any],
      },
      'cloud',
    )
    expect(wire.facts[0]).toMatchObject({ entity_id: 'cloud', source_type: 'agent_inferred' })
    expect([wire.tasks[0].entity_id, wire.events[0].entity_id, wire.edges![0].entity_id]).toEqual([
      'cloud',
      'cloud',
      'cloud',
    ])
    expect(toCloudBundle(undefined, 'cloud')).toEqual({
      facts: [],
      tasks: [],
      events: [],
      edges: [],
    })
  })

  it('fromCloudBundle drops events older than the local retention, keeping the boundary', () => {
    const now = 100 * DAY
    const cutoff = now - WIKI_PRUNE_EVENTS_AFTER_DAYS * DAY
    const local = fromCloudBundle(
      {
        facts: [{ ...liveFact, entity_id: 'cloud', source_type: 'agent_inferred' }],
        tasks: [],
        events: [
          { id: 'old', entity_id: 'cloud', created_at: cutoff - 1 } as any,
          // A forget marker is kept at any age so the device applies it on import.
          {
            id: 'old-forgotten',
            entity_id: 'cloud',
            created_at: cutoff - 1,
            forgotten_at: now,
          } as any,
          { id: 'edge', entity_id: 'cloud', created_at: cutoff } as any,
          { id: 'new', entity_id: 'cloud', created_at: now } as any,
        ],
      },
      'local',
      now,
    )
    expect(local.events.map((e) => e.id)).toEqual(['old-forgotten', 'edge', 'new'])
    expect(local.events.every((e) => e.entity_id === 'local')).toBe(true)
    expect(local.facts[0]).toMatchObject({ entity_id: 'local', source_type: 'librarian_inferred' })
    expect(local.edges).toEqual([])
  })
})

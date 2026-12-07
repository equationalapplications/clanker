const mockGetWiki = jest.fn(() => ({}))
const mockWikiSyncFn = jest.fn()
const mockSyncAll = jest.fn()
const mockGetAllCharactersIncludingDeleted = jest.fn()
const mockGetUnsyncedCharacters = jest.fn().mockResolvedValue([])
const mockGetSoftDeletedCharacters = jest.fn().mockResolvedValue([])

const mockRunOntologyBackfill = jest.fn()
const mockGetOntologyManifest = jest.fn()
const mockSetOntologyManifest = jest.fn()

function makeBackfillResult(
  overrides: Partial<OntologyBackfillResult> = {},
): OntologyBackfillResult {
  return {
    scanned: 0,
    typed: 0,
    failedValidation: 0,
    abstained: 0,
    edgesAdded: 0,
    remaining: 0,
    deferred: 0,
    skipped: 0,
    ...overrides,
  }
}

function makeMockWiki(overrides: Record<string, unknown> = {}) {
  return {
    runOntologyBackfill: (...args: unknown[]) => mockRunOntologyBackfill(...args),
    getOntologyManifest: (...args: unknown[]) => mockGetOntologyManifest(...args),
    setOntologyManifest: (...args: unknown[]) => mockSetOntologyManifest(...args),
    ...overrides,
  }
}

jest.mock('~/services/wikiService', () => ({
  getWiki: () => mockGetWiki(),
}))

jest.mock('~/services/wikiOrchestrator', () => ({
  wikiOrchestrator: {
    syncAll: (...args: unknown[]) => mockSyncAll(...args),
  },
}))

jest.mock('~/config/firebaseConfig', () => ({
  getCurrentUser: jest.fn(() => ({ uid: 'user-1' })),
  appCheckReady: Promise.resolve(),
}))

jest.mock('../src/database/characterDatabase', () => ({
  getAllCharactersIncludingDeleted: (...args: unknown[]) =>
    mockGetAllCharactersIncludingDeleted(...args),
  getUnsyncedCharacters: (...args: unknown[]) => mockGetUnsyncedCharacters(...args),
  getSoftDeletedCharacters: (...args: unknown[]) => mockGetSoftDeletedCharacters(...args),
  markCharacterSynced: jest.fn(),
  hardDeleteCharacterLocal: jest.fn(),
  batchInsertCharacters: jest.fn(),
  clearCharacterCloudLink: jest.fn(),
  getCharacter: jest.fn(),
}))

jest.mock('~/utilities/kvStorage', () => ({
  Storage: { getItem: jest.fn(), setItem: jest.fn() },
}))
jest.mock('~/utilities/reportError', () => ({ reportError: jest.fn() }))
jest.mock('~/auth/devSandboxFlag', () => ({
  isDevSandboxEnabled: jest.fn(() => process.env.EXPO_PUBLIC_USE_MOCK_AUTH === 'true'),
}))
jest.mock('~/services/characterImageSyncService', () => ({ syncCharacterImages: jest.fn() }))
jest.mock('~/services/characterImageService', () => ({ saveCharacterImage: jest.fn() }))
jest.mock('~/services/apiClient', () => ({
  syncCharacterFn: jest.fn(),
  deleteCharacterFn: jest.fn(),
  getUserCharactersFn: jest.fn(),
  getPublicCharacterFn: jest.fn(),
  wikiSync: (...args: unknown[]) => mockWikiSyncFn(...args),
}))
jest.mock('@equationalapplications/expo-llm-wiki', () => ({
  WikiBusyError: class WikiBusyError extends Error {
    operation: string
    entityId: string
    constructor(op: string, eid: string) {
      super(`Wiki busy: ${op} on ${eid}`)
      this.name = 'WikiBusyError'
      this.operation = op
      this.entityId = eid
    }
  },
}))

import type { OntologyBackfillResult } from '@equationalapplications/expo-llm-wiki'
import { schemaOrgWarmAgentManifest } from '@equationalapplications/schema-org-llm-wiki'
import { syncAllToCloud, restoreFromCloud } from '../src/services/characterSyncService'
import { reportError } from '~/utilities/reportError'
import { getUserCharactersFn } from '~/services/apiClient'

function makeCloudChar(overrides: Record<string, unknown> = {}) {
  return {
    id: 'char-local-1',
    user_id: 'user-1',
    cloud_id: '550e8400-e29b-41d4-a716-446655440000',
    save_to_cloud: 1,
    deleted_at: null,
    name: 'Test',
    avatar: null,
    avatar_data: null,
    avatar_mime_type: null,
    appearance: null,
    traits: null,
    emotions: null,
    context: null,
    is_public: 0,
    created_at: 1000,
    updated_at: 2000,
    synced_to_cloud: 1,
    summary_checkpoint: 0,
    owner_user_id: 'user-1',
    voice: null,
    ...overrides,
  }
}

const CLOUD_ID = '550e8400-e29b-41d4-a716-446655440000'
const LOCAL_ID = 'char-local-1'

describe('syncWikiForCloud orchestration path', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockGetWiki.mockReturnValue(makeMockWiki())
    mockRunOntologyBackfill.mockResolvedValue(makeBackfillResult())
    mockGetOntologyManifest.mockResolvedValue(null)
    mockSetOntologyManifest.mockResolvedValue(undefined)
    mockSyncAll.mockResolvedValue(undefined)
  })

  it('skips syncAll when no cloud-linked characters exist', async () => {
    mockGetAllCharactersIncludingDeleted.mockResolvedValue([
      makeCloudChar({ save_to_cloud: 0, cloud_id: null }),
    ])

    await syncAllToCloud('user-1')

    expect(mockSyncAll).not.toHaveBeenCalled()
  })

  it('skips Firebase cloud sync when dev sandbox mock auth is enabled', async () => {
    const previous = process.env.EXPO_PUBLIC_USE_MOCK_AUTH
    process.env.EXPO_PUBLIC_USE_MOCK_AUTH = 'true'
    try {
      mockGetAllCharactersIncludingDeleted.mockResolvedValue([makeCloudChar()])

      await syncAllToCloud('user-1')

      expect(mockSyncAll).not.toHaveBeenCalled()
      expect(mockGetAllCharactersIncludingDeleted).not.toHaveBeenCalled()
    } finally {
      if (previous === undefined) {
        delete process.env.EXPO_PUBLIC_USE_MOCK_AUTH
      } else {
        process.env.EXPO_PUBLIC_USE_MOCK_AUTH = previous
      }
    }
  })

  it('routes sync through wikiOrchestrator.syncAll', async () => {
    mockGetAllCharactersIncludingDeleted.mockResolvedValue([makeCloudChar()])

    await syncAllToCloud('user-1')

    expect(mockSyncAll).toHaveBeenCalledTimes(1)
    const [itemsArg, wikiArg, concurrencyArg] = mockSyncAll.mock.calls[0]
    expect(wikiArg).toBe(mockGetWiki.mock.results[0].value)
    expect(concurrencyArg).toBe(2)
    expect(itemsArg).toHaveLength(1)
    expect(itemsArg[0].entityId).toBe(LOCAL_ID)
  })

  it('batches all cloud-linked characters into one syncAll call', async () => {
    const secondLocalId = 'char-local-2'
    const secondCloudId = '550e8400-e29b-41d4-a716-446655440001'
    mockGetAllCharactersIncludingDeleted.mockResolvedValue([
      makeCloudChar(),
      makeCloudChar({ id: secondLocalId, cloud_id: secondCloudId }),
    ])

    await syncAllToCloud('user-1')

    expect(mockSyncAll).toHaveBeenCalledTimes(1)
    const [itemsArg, wikiArg, concurrencyArg] = mockSyncAll.mock.calls[0]
    expect(wikiArg).toBe(mockGetWiki.mock.results[0].value)
    expect(concurrencyArg).toBe(2)
    expect(itemsArg).toHaveLength(2)
    expect(itemsArg.map((item: { entityId: string }) => item.entityId)).toEqual([
      LOCAL_ID,
      secondLocalId,
    ])
  })

  it('remaps local->cloud and cloud->local within runRemoteSync callback', async () => {
    mockGetAllCharactersIncludingDeleted.mockResolvedValue([makeCloudChar()])
    await syncAllToCloud('user-1')

    const [itemsArg] = mockSyncAll.mock.calls[0]
    const runRemoteSync = itemsArg[0].runRemoteSync as (dump: any) => Promise<any>
    mockWikiSyncFn.mockResolvedValue({
      data: {
        remoteDump: {
          generatedAt: 1001,
          entities: { [CLOUD_ID]: { facts: [{ id: 'rf1' }], tasks: [], events: [] } },
        },
      },
    })

    const remapped = await runRemoteSync({
      generatedAt: 1000,
      entities: {
        [LOCAL_ID]: { facts: [{ id: 'f1', entity_id: LOCAL_ID }], tasks: [], events: [] },
      },
    })

    const syncArg = mockWikiSyncFn.mock.calls[0][0]
    expect(Object.keys(syncArg.dump.entities)).toEqual([CLOUD_ID])
    expect(syncArg.capabilities).toEqual({ forgottenEvents: true })
    expect(Object.keys(remapped.entities)).toEqual([LOCAL_ID])
    // Incoming rows are re-keyed to the local character id (fromCloudBundle).
    expect(remapped.entities[LOCAL_ID].facts).toEqual([{ id: 'rf1', entity_id: LOCAL_ID }])
  })

  it('propagates edges through runRemoteSync in both directions', async () => {
    mockGetAllCharactersIncludingDeleted.mockResolvedValue([makeCloudChar()])
    await syncAllToCloud('user-1')

    const [itemsArg] = mockSyncAll.mock.calls[0]
    const runRemoteSync = itemsArg[0].runRemoteSync as (dump: any) => Promise<any>
    mockWikiSyncFn.mockResolvedValue({
      data: {
        remoteDump: {
          generatedAt: 1001,
          entities: {
            [CLOUD_ID]: {
              facts: [],
              tasks: [],
              events: [],
              edges: [
                {
                  id: 're1',
                  entity_id: CLOUD_ID,
                  source_id: 'a',
                  target_id: 'b',
                  edge_type: 'knows',
                  created_at: 5,
                },
              ],
            },
          },
        },
      },
    })

    const remapped = await runRemoteSync({
      generatedAt: 1000,
      entities: {
        [LOCAL_ID]: {
          facts: [],
          tasks: [],
          events: [],
          edges: [
            {
              id: 'le1',
              entity_id: LOCAL_ID,
              source_id: 'a',
              target_id: 'b',
              edge_type: 'knows',
              created_at: 4,
            },
          ],
        },
      },
    })

    const syncArg = mockWikiSyncFn.mock.calls[mockWikiSyncFn.mock.calls.length - 1][0]
    expect(syncArg.dump.entities[CLOUD_ID].edges).toEqual([
      {
        id: 'le1',
        entity_id: CLOUD_ID,
        source_id: 'a',
        target_id: 'b',
        edge_type: 'knows',
        created_at: 4,
      },
    ])
    expect(remapped.entities[LOCAL_ID].edges).toEqual([
      {
        id: 're1',
        entity_id: LOCAL_ID,
        source_id: 'a',
        target_id: 'b',
        edge_type: 'knows',
        created_at: 5,
      },
    ])
  })

  it('propagates ontology through runRemoteSync in both directions', async () => {
    const localOntology = {
      mode: 'emergent' as const,
      manifest: {
        node_types: [{ type: 'person', description: 'A person' }],
        edge_types: [
          { type: 'knows', source_type: 'person', target_type: 'person', description: 'Knows' },
        ],
      },
    }
    const remoteOntology = {
      mode: 'strict' as const,
      manifest: {
        node_types: [{ type: 'place', description: 'A place' }],
        edge_types: [
          {
            type: 'located_in',
            source_type: 'person',
            target_type: 'place',
            description: 'Located in',
          },
        ],
      },
    }
    const mockGetOntologyManifest = jest.fn().mockResolvedValue(localOntology)
    const mockSetOntologyManifest = jest.fn().mockResolvedValue(undefined)
    mockGetWiki.mockReturnValue(
      makeMockWiki({
        getOntologyManifest: mockGetOntologyManifest,
        setOntologyManifest: mockSetOntologyManifest,
      }),
    )
    mockGetAllCharactersIncludingDeleted.mockResolvedValue([makeCloudChar()])
    await syncAllToCloud('user-1')

    const [itemsArg] = mockSyncAll.mock.calls[0]
    const runRemoteSync = itemsArg[0].runRemoteSync as (dump: any) => Promise<any>
    mockWikiSyncFn.mockResolvedValue({
      data: {
        remoteDump: {
          generatedAt: 1001,
          entities: {
            [CLOUD_ID]: {
              facts: [],
              tasks: [],
              events: [],
              edges: [],
              ontology: remoteOntology,
            },
          },
        },
      },
    })

    await runRemoteSync({
      generatedAt: 1000,
      entities: {
        [LOCAL_ID]: { facts: [], tasks: [], events: [], edges: [] },
      },
    })

    const syncArg = mockWikiSyncFn.mock.calls[mockWikiSyncFn.mock.calls.length - 1][0]
    expect(syncArg.dump.entities[CLOUD_ID].ontology).toEqual(localOntology)
    expect(mockSetOntologyManifest).toHaveBeenCalledWith(LOCAL_ID, remoteOntology.manifest, {
      mode: 'strict',
    })
  })

  it('continues fail-soft when orchestrator sync throws', async () => {
    mockGetAllCharactersIncludingDeleted.mockResolvedValue([makeCloudChar()])
    mockSyncAll.mockRejectedValue(new Error('network error'))

    await syncAllToCloud('user-1')
    expect(reportError).toHaveBeenCalledWith(expect.any(Error), 'wiki:sync:batch')
  })

  it('short-circuits when syncAll throws WikiBusyError', async () => {
    const { WikiBusyError } = require('@equationalapplications/expo-llm-wiki')
    mockGetAllCharactersIncludingDeleted.mockResolvedValue([makeCloudChar()])
    mockSyncAll.mockRejectedValue(new WikiBusyError('sync', LOCAL_ID))

    await syncAllToCloud('user-1')
    expect(reportError).not.toHaveBeenCalled()
  })

  it('isolates per-character runRemoteSync failures in batched mode', async () => {
    const secondLocalId = 'char-local-2'
    const secondCloudId = '550e8400-e29b-41d4-a716-446655440001'
    mockGetAllCharactersIncludingDeleted.mockResolvedValue([
      makeCloudChar(),
      makeCloudChar({ id: secondLocalId, cloud_id: secondCloudId }),
    ])

    await syncAllToCloud('user-1')

    const [itemsArg] = mockSyncAll.mock.calls[0]
    const firstRunRemoteSync = itemsArg[0].runRemoteSync as (dump: any) => Promise<any>
    const secondRunRemoteSync = itemsArg[1].runRemoteSync as (dump: any) => Promise<any>

    mockWikiSyncFn.mockRejectedValueOnce(new Error('first character sync failed'))
    await expect(
      firstRunRemoteSync({
        generatedAt: 1000,
        entities: {
          [LOCAL_ID]: { facts: [{ id: 'f1', entity_id: LOCAL_ID }], tasks: [], events: [] },
        },
      }),
    ).rejects.toThrow('first character sync failed')

    // Error reporting now happens in the wiki machine's recordError action, not in runRemoteSync

    mockWikiSyncFn.mockResolvedValueOnce({
      data: {
        remoteDump: {
          generatedAt: 1002,
          entities: { [secondCloudId]: { facts: [{ id: 'rf2' }], tasks: [], events: [] } },
        },
      },
    })
    const secondResult = await secondRunRemoteSync({
      generatedAt: 1001,
      entities: {
        [secondLocalId]: { facts: [{ id: 'f2', entity_id: secondLocalId }], tasks: [], events: [] },
      },
    })

    expect(secondResult.entities[secondLocalId].facts).toEqual([
      { id: 'rf2', entity_id: secondLocalId },
    ])
  })
})

describe('ontology backfill after sync', () => {
  const SECOND_LOCAL_ID = 'char-local-2'
  const SECOND_CLOUD_ID = '550e8400-e29b-41d4-a716-446655440001'

  beforeEach(() => {
    jest.clearAllMocks()
    mockGetWiki.mockReturnValue(makeMockWiki())
    mockRunOntologyBackfill.mockResolvedValue(makeBackfillResult())
    mockGetOntologyManifest.mockResolvedValue(null)
    mockSetOntologyManifest.mockResolvedValue(undefined)
    mockSyncAll.mockResolvedValue(undefined)
  })

  it('runs backfill once per cloud character after successful syncAll', async () => {
    mockGetAllCharactersIncludingDeleted.mockResolvedValue([
      makeCloudChar(),
      makeCloudChar({ id: SECOND_LOCAL_ID, cloud_id: SECOND_CLOUD_ID }),
    ])

    await syncAllToCloud('user-1')

    expect(mockSyncAll).toHaveBeenCalledTimes(1)
    expect(mockRunOntologyBackfill).toHaveBeenCalledTimes(2)
    expect(mockRunOntologyBackfill).toHaveBeenNthCalledWith(1, LOCAL_ID)
    expect(mockRunOntologyBackfill).toHaveBeenNthCalledWith(2, SECOND_LOCAL_ID)
    expect(reportError).not.toHaveBeenCalled()
  })

  it('swallows WikiBusyError from backfill and still processes remaining characters', async () => {
    const { WikiBusyError } = require('@equationalapplications/expo-llm-wiki')
    mockGetAllCharactersIncludingDeleted.mockResolvedValue([
      makeCloudChar(),
      makeCloudChar({ id: SECOND_LOCAL_ID, cloud_id: SECOND_CLOUD_ID }),
    ])
    mockRunOntologyBackfill
      .mockRejectedValueOnce(new WikiBusyError('backfill', LOCAL_ID))
      .mockResolvedValueOnce(makeBackfillResult({ scanned: 3, typed: 3 }))

    await syncAllToCloud('user-1')

    expect(mockRunOntologyBackfill).toHaveBeenCalledTimes(2)
    expect(reportError).not.toHaveBeenCalled()
  })

  it('reports non-busy backfill errors with the backfill tag and continues', async () => {
    mockGetAllCharactersIncludingDeleted.mockResolvedValue([
      makeCloudChar(),
      makeCloudChar({ id: SECOND_LOCAL_ID, cloud_id: SECOND_CLOUD_ID }),
    ])
    mockRunOntologyBackfill
      .mockRejectedValueOnce(new Error('llm exploded'))
      .mockResolvedValueOnce(makeBackfillResult({ scanned: 1, typed: 1 }))

    await expect(syncAllToCloud('user-1')).resolves.toBeUndefined()

    expect(mockRunOntologyBackfill).toHaveBeenCalledTimes(2)
    expect(reportError).toHaveBeenCalledTimes(1)
    expect(reportError).toHaveBeenCalledWith(
      expect.any(Error),
      `wiki:${LOCAL_ID}:ontology:backfill`,
    )
  })

  it('reports a stalled batch (scanned > 0, typed === 0) with the stalled tag', async () => {
    mockGetAllCharactersIncludingDeleted.mockResolvedValue([makeCloudChar()])
    mockRunOntologyBackfill.mockResolvedValue(
      makeBackfillResult({ scanned: 5, deferred: 5, remaining: 5 }),
    )

    await syncAllToCloud('user-1')

    expect(reportError).toHaveBeenCalledTimes(1)
    expect(reportError).toHaveBeenCalledWith(
      expect.any(Error),
      `wiki:${LOCAL_ID}:ontology:backfill:stalled`,
    )
  })

  it('reports nothing for healthy and empty backfill results', async () => {
    mockGetAllCharactersIncludingDeleted.mockResolvedValue([
      makeCloudChar(),
      makeCloudChar({ id: SECOND_LOCAL_ID, cloud_id: SECOND_CLOUD_ID }),
    ])
    mockRunOntologyBackfill
      .mockResolvedValueOnce(makeBackfillResult({ scanned: 4, typed: 2, deferred: 2 }))
      .mockResolvedValueOnce(makeBackfillResult())

    await syncAllToCloud('user-1')

    expect(reportError).not.toHaveBeenCalled()
  })

  it('skips backfill when syncAll throws a pipeline error', async () => {
    mockGetAllCharactersIncludingDeleted.mockResolvedValue([makeCloudChar()])
    mockSyncAll.mockRejectedValue(new Error('network error'))

    await syncAllToCloud('user-1')

    expect(mockRunOntologyBackfill).not.toHaveBeenCalled()
    expect(reportError).toHaveBeenCalledWith(expect.any(Error), 'wiki:sync:batch')
  })

  it('skips backfill when syncAll throws WikiBusyError', async () => {
    const { WikiBusyError } = require('@equationalapplications/expo-llm-wiki')
    mockGetAllCharactersIncludingDeleted.mockResolvedValue([makeCloudChar()])
    mockSyncAll.mockRejectedValue(new WikiBusyError('sync', LOCAL_ID))

    await syncAllToCloud('user-1')

    expect(mockRunOntologyBackfill).not.toHaveBeenCalled()
    expect(reportError).not.toHaveBeenCalled()
  })

  it('skips backfill when there are no cloud characters', async () => {
    mockGetAllCharactersIncludingDeleted.mockResolvedValue([
      makeCloudChar({ save_to_cloud: 0, cloud_id: null }),
    ])

    await syncAllToCloud('user-1')

    expect(mockRunOntologyBackfill).not.toHaveBeenCalled()
  })

  it('runs backfill through the restoreFromCloud path', async () => {
    ;(getUserCharactersFn as jest.Mock).mockResolvedValue({
      data: {
        characters: [
          {
            id: CLOUD_ID,
            name: 'Restored',
            avatar: null,
            appearance: null,
            traits: null,
            emotions: null,
            context: null,
            isPublic: false,
            createdAt: new Date(1000).toISOString(),
            updatedAt: new Date(2000).toISOString(),
            voice: null,
          },
        ],
      },
    })
    // First call: restoreFromCloud building its local map (no local chars yet).
    // Second call: syncWikiForCloud re-querying after batchInsertCharacters.
    mockGetAllCharactersIncludingDeleted
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([makeCloudChar({ id: CLOUD_ID, cloud_id: CLOUD_ID })])

    await restoreFromCloud('user-1')

    expect(mockSyncAll).toHaveBeenCalledTimes(1)
    expect(mockRunOntologyBackfill).toHaveBeenCalledTimes(1)
    expect(mockRunOntologyBackfill).toHaveBeenCalledWith(CLOUD_ID)
  })
})

describe('restoreFromCloud wiki sync reporting', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockGetWiki.mockReturnValue(makeMockWiki())
    mockRunOntologyBackfill.mockResolvedValue(makeBackfillResult())
    mockGetOntologyManifest.mockResolvedValue(null)
    mockSetOntologyManifest.mockResolvedValue(undefined)
  })

  it('reports restore wiki sync failures via reportError', async () => {
    ;(getUserCharactersFn as jest.Mock).mockResolvedValue({
      data: {
        characters: [
          {
            id: CLOUD_ID,
            name: 'Restored',
            avatar: null,
            appearance: null,
            traits: null,
            emotions: null,
            context: null,
            isPublic: false,
            createdAt: new Date(1000).toISOString(),
            updatedAt: new Date(2000).toISOString(),
            voice: null,
          },
        ],
      },
    })
    mockGetAllCharactersIncludingDeleted
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new Error('wiki restore sync failed'))

    await expect(restoreFromCloud('user-1')).resolves.toBeUndefined()

    expect(reportError).toHaveBeenCalledWith(expect.any(Error), 'wiki:sync:restore')
  })
})

describe('ontology manifest seeding', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockGetWiki.mockReturnValue(makeMockWiki())
    mockRunOntologyBackfill.mockResolvedValue(makeBackfillResult())
    mockSyncAll.mockResolvedValue(undefined)
    mockGetOntologyManifest.mockResolvedValue(null)
    mockSetOntologyManifest.mockResolvedValue(undefined)
  })

  it('seeds the schema.org manifest in strict mode when a character has none', async () => {
    mockGetAllCharactersIncludingDeleted.mockResolvedValue([makeCloudChar()])

    await syncAllToCloud('user-1')

    expect(mockSetOntologyManifest).toHaveBeenCalledTimes(1)
    expect(mockSetOntologyManifest).toHaveBeenCalledWith(LOCAL_ID, schemaOrgWarmAgentManifest, {
      mode: 'strict',
    })
    // Seed must land before backfill so the batch types facts against the manifest.
    expect(mockSetOntologyManifest.mock.invocationCallOrder[0]).toBeLessThan(
      mockRunOntologyBackfill.mock.invocationCallOrder[0],
    )
    expect(reportError).not.toHaveBeenCalled()
  })

  it('skips seeding when a manifest already exists', async () => {
    mockGetOntologyManifest.mockResolvedValue({
      mode: 'strict',
      manifest: { node_types: [{ type: 'person', description: 'A person' }], edge_types: [] },
    })
    mockGetAllCharactersIncludingDeleted.mockResolvedValue([makeCloudChar()])

    await syncAllToCloud('user-1')

    expect(mockSetOntologyManifest).not.toHaveBeenCalled()
    expect(mockRunOntologyBackfill).toHaveBeenCalledWith(LOCAL_ID)
  })

  it('reports seed failures with the seed tag and still runs backfill', async () => {
    mockSetOntologyManifest.mockRejectedValue(new Error('disk full'))
    mockGetAllCharactersIncludingDeleted.mockResolvedValue([makeCloudChar()])

    await expect(syncAllToCloud('user-1')).resolves.toBeUndefined()

    expect(reportError).toHaveBeenCalledTimes(1)
    expect(reportError).toHaveBeenCalledWith(expect.any(Error), `wiki:${LOCAL_ID}:ontology:seed`)
    expect(mockRunOntologyBackfill).toHaveBeenCalledWith(LOCAL_ID)
  })

  it('does not overwrite a manifest restored from the cloud during runRemoteSync', async () => {
    const cloudOntology = {
      mode: 'strict' as const,
      manifest: { node_types: [{ type: 'place', description: 'A place' }], edge_types: [] },
    }
    // Model the manifest store so the runRemoteSync write is visible to the seed check.
    const stored: Record<string, unknown> = {}
    mockGetOntologyManifest.mockImplementation(async (id: string) => stored[id] ?? null)
    mockSetOntologyManifest.mockImplementation(
      async (id: string, manifest: unknown, opts: { mode: string }) => {
        stored[id] = { mode: opts.mode, manifest }
      },
    )
    mockWikiSyncFn.mockResolvedValue({
      data: {
        remoteDump: {
          generatedAt: 1001,
          entities: {
            [CLOUD_ID]: { facts: [], tasks: [], events: [], edges: [], ontology: cloudOntology },
          },
        },
      },
    })
    // Drive runRemoteSync so the cloud manifest lands before the seed check.
    mockSyncAll.mockImplementation(
      async (items: Array<{ runRemoteSync: (dump: unknown) => Promise<unknown> }>) => {
        for (const item of items) {
          await item.runRemoteSync({
            generatedAt: 1000,
            entities: { [LOCAL_ID]: { facts: [], tasks: [], events: [], edges: [] } },
          })
        }
      },
    )
    mockGetAllCharactersIncludingDeleted.mockResolvedValue([makeCloudChar()])

    await syncAllToCloud('user-1')

    // Single write: the cloud restore. The seed saw the restored manifest and skipped.
    expect(mockSetOntologyManifest).toHaveBeenCalledTimes(1)
    expect(mockSetOntologyManifest).toHaveBeenCalledWith(LOCAL_ID, cloudOntology.manifest, {
      mode: 'strict',
    })
    expect(stored[LOCAL_ID]).toEqual(cloudOntology)
    expect(mockRunOntologyBackfill).toHaveBeenCalledWith(LOCAL_ID)
    expect(reportError).not.toHaveBeenCalled()
  })

  it('seeds each cloud character independently', async () => {
    const secondLocalId = 'char-local-2'
    const secondCloudId = '550e8400-e29b-41d4-a716-446655440001'
    // First character already has a manifest; second doesn't.
    mockGetOntologyManifest
      .mockResolvedValueOnce({
        mode: 'strict',
        manifest: { node_types: [{ type: 'person', description: 'A person' }], edge_types: [] },
      })
      .mockResolvedValueOnce(null)
    mockGetAllCharactersIncludingDeleted.mockResolvedValue([
      makeCloudChar(),
      makeCloudChar({ id: secondLocalId, cloud_id: secondCloudId }),
    ])

    await syncAllToCloud('user-1')

    expect(mockSetOntologyManifest).toHaveBeenCalledTimes(1)
    expect(mockSetOntologyManifest).toHaveBeenCalledWith(
      secondLocalId,
      schemaOrgWarmAgentManifest,
      { mode: 'strict' },
    )
  })
})

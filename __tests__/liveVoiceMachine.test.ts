jest.mock('~/database/characterDatabase', () => ({
  getCharacter: jest.fn(),
}))
jest.mock('~/services/wikiService', () => ({
  getWiki: jest.fn(),
}))
jest.mock('~/services/apiClient', () => ({
  wikiSync: jest.fn(),
}))
jest.mock('~/database/messageDatabase', () => {
  const actual = jest.requireActual<typeof import('~/database/messageDatabase')>(
    '~/database/messageDatabase',
  )
  return {
    ...actual,
    saveAIMessage: jest.fn(),
    sendMessage: jest.fn(),
  }
})
jest.mock('~/config/firebaseConfig', () => ({
  getCurrentUser: jest.fn(),
}))
jest.mock('~/auth/devSandboxFlag', () => ({
  isDevSandboxEnabled: jest.fn(() => false),
}))
jest.mock('~/services/characterWikiQueue', () => ({
  awaitPendingWikiWrites: jest.fn().mockResolvedValue(undefined),
}))
jest.mock('~/services/liveMemoryQuery', () => ({
  buildLiveChatHandoff: jest.fn().mockResolvedValue({
    memoryQuery: 'recent question',
    recentChatContext: 'User: recent question\nFrodo: recent answer',
  }),
}))

const mockLogEvent = jest.fn()

jest.mock('~/services/analyticsService', () => ({
  logEvent: (...args: unknown[]) => mockLogEvent(...args),
}))

class MockWebSocket {
  static OPEN = 1
  readyState = 0
  onopen: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  onerror: (() => void) | null = null
  onclose: (() => void) | null = null
  send = jest.fn()
  close = jest.fn()
  constructor(_url: string) {}
}

beforeAll(() => {
  process.env.EXPO_PUBLIC_CLOUD_AGENT_URL = 'https://example.com/agent/run'
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  global.WebSocket = MockWebSocket as any
})

import { createActor, waitFor } from 'xstate'
import { WikiBusyError } from '@equationalapplications/expo-llm-wiki'
import { liveVoiceMachine } from '~/machines/liveVoiceMachine'
import { getCharacter } from '~/database/characterDatabase'
import { getWiki } from '~/services/wikiService'
import { wikiSync } from '~/services/apiClient'
import { getCurrentUser } from '~/config/firebaseConfig'
import { isDevSandboxEnabled } from '~/auth/devSandboxFlag'
import { awaitPendingWikiWrites } from '~/services/characterWikiQueue'
import { buildLiveChatHandoff } from '~/services/liveMemoryQuery'

const WAIT = { timeout: 3000 }
const CLOUD_CHAR_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

function makeCharacterMock(cloudId = CLOUD_CHAR_ID) {
  return { cloud_id: cloudId }
}

function makeWikiMock() {
  return {
    exportDump: jest.fn().mockResolvedValue({
      generatedAt: 0,
      entities: {
        char1: { facts: [], tasks: [], events: [], edges: [] },
      },
    }),
    importDump: jest.fn().mockResolvedValue(undefined),
  }
}

function makeUserMock(token = 'test-token') {
  return { getIdToken: jest.fn().mockResolvedValue(token) }
}

function spawnMachine(overrides: Record<string, unknown> = {}) {
  return createActor(liveVoiceMachine, {
    input: { characterId: 'char1', userId: 'user1', initialCredits: 10, ...overrides },
  }).start()
}

describe('liveVoiceMachine', () => {
  let actors: ReturnType<typeof spawnMachine>[] = []

  beforeEach(() => {
    jest.mocked(isDevSandboxEnabled).mockReturnValue(false)
    jest.mocked(getCurrentUser).mockReturnValue(makeUserMock() as never)
    jest.mocked(getCharacter).mockResolvedValue(makeCharacterMock() as never)
  })

  afterEach(() => {
    actors.forEach((a) => a.stop())
    actors.length = 0
    jest.clearAllMocks()
  })

  function spawn(overrides: Record<string, unknown> = {}) {
    const actor = spawnMachine(overrides)
    actors.push(actor)
    return actor
  }

  function advanceToLive(actor: ReturnType<typeof spawn>, credits = 10) {
    actor.send({ type: 'START_CALL' })
    return waitFor(actor, (s) => s.matches({ session: 'connecting' }), WAIT).then(() => {
      actor.send({ type: 'SESSION_READY', remainingCredits: credits })
      return waitFor(actor, (s) => s.matches({ session: 'live' }), WAIT)
    })
  }

  test('logs voice_session_started when the user starts a call', async () => {
    const wiki = makeWikiMock()
    jest.mocked(getWiki).mockReturnValue(wiki as never)
    jest.mocked(wikiSync).mockResolvedValue({
      data: {
        remoteDump: {
          generatedAt: 0,
          entities: {
            [CLOUD_CHAR_ID]: { facts: [], tasks: [], events: [], edges: [] },
          },
        },
      },
    } as never)
    jest.mocked(getCurrentUser).mockReturnValue(makeUserMock() as never)

    const actor = spawn()
    await advanceToLive(actor)
    expect(mockLogEvent).toHaveBeenCalledWith('voice_session_started')
  })

  test('starts in idle', () => {
    const actor = spawn()
    expect(actor.getSnapshot().matches('idle')).toBe(true)
  })

  test('USER_CHANGED updates userId in idle', () => {
    const actor = spawn({ userId: '' })
    actor.send({ type: 'USER_CHANGED', userId: 'user-hydrated' })
    expect(actor.getSnapshot().context.userId).toBe('user-hydrated')
  })

  test('USER_CHANGED is ignored during live session', async () => {
    const wiki = makeWikiMock()
    jest.mocked(getWiki).mockReturnValue(wiki as never)
    jest.mocked(wikiSync).mockResolvedValue({
      data: {
        remoteDump: {
          generatedAt: 0,
          entities: {
            [CLOUD_CHAR_ID]: { facts: [], tasks: [], events: [], edges: [] },
          },
        },
      },
    } as never)
    jest.mocked(getCurrentUser).mockReturnValue(makeUserMock() as never)

    const actor = spawn()
    await advanceToLive(actor)

    actor.send({ type: 'TRANSCRIPT_TOKEN', role: 'user', text: 'Hi' })
    actor.send({ type: 'USER_CHANGED', userId: 'user-2' })

    const { transcript, userId } = actor.getSnapshot().context
    expect(userId).toBe('user1')
    expect(transcript[0]?.user._id).toBe('user1')
  })

  test('START_CALL → syncing_memory and calls wiki.exportDump + wikiSync', async () => {
    const wiki = makeWikiMock()
    jest.mocked(getWiki).mockReturnValue(wiki as never)
    jest.mocked(wikiSync).mockResolvedValue({
      data: {
        remoteDump: {
          generatedAt: 0,
          entities: {
            [CLOUD_CHAR_ID]: { facts: [], tasks: [], events: [], edges: [] },
          },
        },
      },
    } as never)
    jest.mocked(getCurrentUser).mockReturnValue(makeUserMock() as never)

    const actor = spawn()
    actor.send({ type: 'START_CALL' })

    await waitFor(actor, (s) => s.matches({ session: 'connecting' }), WAIT)

    expect(awaitPendingWikiWrites).toHaveBeenCalledWith('char1')
    expect(buildLiveChatHandoff).toHaveBeenCalledWith('char1', 'user1')
    expect(wiki.exportDump).toHaveBeenCalledWith(['char1'], { includeForgotten: true })
    expect(wikiSync).toHaveBeenCalled()
    expect(actor.getSnapshot().context.memoryQuery).toBe('recent question')
    expect(actor.getSnapshot().context.recentChatContext).toBe(
      'User: recent question\nFrodo: recent answer',
    )
  })

  test('syncMemoryActor retries importDump when the wiki librarian job still holds the lock', async () => {
    const wiki = makeWikiMock()
    let importAttempts = 0
    wiki.importDump.mockImplementation(() => {
      importAttempts += 1
      if (importAttempts < 3) {
        return Promise.reject(new WikiBusyError('librarian', 'char1'))
      }
      return Promise.resolve(undefined)
    })
    jest.mocked(getWiki).mockReturnValue(wiki as never)
    jest.mocked(wikiSync).mockResolvedValue({
      data: {
        remoteDump: {
          generatedAt: 0,
          entities: {
            [CLOUD_CHAR_ID]: { facts: [], tasks: [], events: [], edges: [] },
          },
        },
      },
    } as never)
    jest.mocked(getCurrentUser).mockReturnValue(makeUserMock() as never)

    const actor = spawn({ syncBusyRetryDelayMs: 5 })
    actor.send({ type: 'START_CALL' })

    await waitFor(actor, (s) => s.matches({ session: 'connecting' }), WAIT)

    expect(importAttempts).toBe(3)
    expect(actor.getSnapshot().context.socketError).toBeNull()
    expect(actor.getSnapshot().context.cloudCharacterId).toBe(CLOUD_CHAR_ID)
  })

  test('failed wikiSync → error state', async () => {
    const wiki = makeWikiMock()
    jest.mocked(getWiki).mockReturnValue(wiki as never)
    jest.mocked(wikiSync).mockRejectedValue(new Error('sync failed'))

    const actor = spawn()
    actor.send({ type: 'START_CALL' })

    await waitFor(actor, (s) => s.matches('error'), WAIT)
    expect(actor.getSnapshot().context.socketError).toBe('sync failed')
  })

  test('dev sandbox skips wikiSync and proceeds to session', async () => {
    jest.mocked(isDevSandboxEnabled).mockReturnValue(true)

    const actor = spawn()
    actor.send({ type: 'START_CALL' })

    await waitFor(actor, (s) => s.matches({ session: 'connecting' }), WAIT)

    expect(getWiki).not.toHaveBeenCalled()
    expect(wikiSync).not.toHaveBeenCalled()
    expect(actor.getSnapshot().context.cloudCharacterId).toBe(CLOUD_CHAR_ID)
  })

  test('TRANSCRIPT_TOKEN same role concatenates text', async () => {
    const wiki = makeWikiMock()
    jest.mocked(getWiki).mockReturnValue(wiki as never)
    jest.mocked(wikiSync).mockResolvedValue({
      data: {
        remoteDump: {
          generatedAt: 0,
          entities: {
            [CLOUD_CHAR_ID]: { facts: [], tasks: [], events: [], edges: [] },
          },
        },
      },
    } as never)
    jest.mocked(getCurrentUser).mockReturnValue(makeUserMock() as never)

    const actor = spawn()
    await advanceToLive(actor)

    actor.send({ type: 'TRANSCRIPT_TOKEN', role: 'model', text: 'Hello' })
    actor.send({ type: 'TRANSCRIPT_TOKEN', role: 'model', text: ' world' })

    const { transcript } = actor.getSnapshot().context
    expect(transcript).toHaveLength(1)
    expect(transcript[0].text).toBe('Hello world')
  })

  test('TRANSCRIPT_TOKEN role switch creates new message', async () => {
    const wiki = makeWikiMock()
    jest.mocked(getWiki).mockReturnValue(wiki as never)
    jest.mocked(wikiSync).mockResolvedValue({
      data: {
        remoteDump: {
          generatedAt: 0,
          entities: {
            [CLOUD_CHAR_ID]: { facts: [], tasks: [], events: [], edges: [] },
          },
        },
      },
    } as never)
    jest.mocked(getCurrentUser).mockReturnValue(makeUserMock() as never)

    const actor = spawn()
    await advanceToLive(actor)

    actor.send({ type: 'TRANSCRIPT_TOKEN', role: 'user', text: 'Hi' })
    actor.send({ type: 'TRANSCRIPT_TOKEN', role: 'model', text: 'Hello' })

    const { transcript } = actor.getSnapshot().context
    expect(transcript).toHaveLength(2)
    expect(transcript[0].user._id).toBe('user1')
    expect(transcript[1].user._id).toBe('char1')
  })

  test('TOOL_START sets activeTool, TOOL_END clears it', async () => {
    const wiki = makeWikiMock()
    jest.mocked(getWiki).mockReturnValue(wiki as never)
    jest.mocked(wikiSync).mockResolvedValue({
      data: {
        remoteDump: {
          generatedAt: 0,
          entities: {
            [CLOUD_CHAR_ID]: { facts: [], tasks: [], events: [], edges: [] },
          },
        },
      },
    } as never)
    jest.mocked(getCurrentUser).mockReturnValue(makeUserMock() as never)

    const actor = spawn()
    await advanceToLive(actor)

    actor.send({ type: 'TOOL_START', name: 'wiki_read' })
    expect(actor.getSnapshot().context.activeTool).toBe('wiki_read')

    actor.send({ type: 'TOOL_END', name: 'wiki_read' })
    expect(actor.getSnapshot().context.activeTool).toBeNull()
  })

  test('USAGE_SNAPSHOT updates remainingCredits', async () => {
    const wiki = makeWikiMock()
    jest.mocked(getWiki).mockReturnValue(wiki as never)
    jest.mocked(wikiSync).mockResolvedValue({
      data: {
        remoteDump: {
          generatedAt: 0,
          entities: {
            [CLOUD_CHAR_ID]: { facts: [], tasks: [], events: [], edges: [] },
          },
        },
      },
    } as never)
    jest.mocked(getCurrentUser).mockReturnValue(makeUserMock() as never)

    const actor = spawn({ initialCredits: 10 })
    await advanceToLive(actor)

    actor.send({ type: 'USAGE_SNAPSHOT', remainingCredits: 7 })
    expect(actor.getSnapshot().context.remainingCredits).toBe(7)
  })

  test('USAGE_SNAPSHOT with 0 credits → saving_to_db', async () => {
    const wiki = makeWikiMock()
    jest.mocked(getWiki).mockReturnValue(wiki as never)
    jest.mocked(wikiSync).mockResolvedValue({
      data: {
        remoteDump: {
          generatedAt: 0,
          entities: {
            [CLOUD_CHAR_ID]: { facts: [], tasks: [], events: [], edges: [] },
          },
        },
      },
    } as never)
    jest.mocked(getCurrentUser).mockReturnValue(makeUserMock() as never)

    const { saveAIMessage } = jest.requireMock('~/database/messageDatabase') as {
      saveAIMessage: jest.Mock
    }
    saveAIMessage.mockResolvedValue(undefined)

    const actor = spawn({ initialCredits: 1 })
    await advanceToLive(actor)

    const visitedStates: string[] = []
    const sub = actor.subscribe((s) => {
      visitedStates.push(String(s.value))
    })

    actor.send({ type: 'USAGE_SNAPSHOT', remainingCredits: 0 })

    await waitFor(actor, (s) => s.matches('idle'), WAIT)
    sub.unsubscribe()
    expect(visitedStates).toContain('saving_to_db')
    expect(actor.getSnapshot().context.remainingCredits).toBe(0)
  })

  test('GROUNDING_METADATA attaches to the last model transcript message', async () => {
    const wiki = makeWikiMock()
    jest.mocked(getWiki).mockReturnValue(wiki as never)
    jest.mocked(wikiSync).mockResolvedValue({
      data: {
        remoteDump: {
          generatedAt: 0,
          entities: {
            [CLOUD_CHAR_ID]: { facts: [], tasks: [], events: [], edges: [] },
          },
        },
      },
    } as never)
    jest.mocked(getCurrentUser).mockReturnValue(makeUserMock() as never)

    const googleHtml = '<style>.gs-chip{color:#1a73e8}</style><div>Suggestions</div>'
    const actor = spawn()
    await advanceToLive(actor)

    actor.send({ type: 'TRANSCRIPT_TOKEN', role: 'model', text: 'It is sunny today.' })
    actor.send({
      type: 'GROUNDING_METADATA',
      groundingMetadata: {
        searchEntryPoint: { renderedContent: googleHtml },
        groundingChunks: [{ web: { uri: 'https://example.com', title: 'Example' } }],
      },
    })

    const { transcript } = actor.getSnapshot().context
    expect(transcript).toHaveLength(1)
    expect(transcript[0].text).toBe('It is sunny today.')
    expect(
      (transcript[0] as { groundingMetadata?: { searchEntryPoint?: { renderedContent?: string } } })
        .groundingMetadata?.searchEntryPoint?.renderedContent,
    ).toBe(googleHtml)
  })

  test('END_CALL persists groundingMetadata on saved AI messages', async () => {
    const wiki = makeWikiMock()
    jest.mocked(getWiki).mockReturnValue(wiki as never)
    jest.mocked(wikiSync).mockResolvedValue({
      data: {
        remoteDump: {
          generatedAt: 0,
          entities: {
            [CLOUD_CHAR_ID]: { facts: [], tasks: [], events: [], edges: [] },
          },
        },
      },
    } as never)
    jest.mocked(getCurrentUser).mockReturnValue(makeUserMock() as never)

    const { saveAIMessage } = jest.requireMock('~/database/messageDatabase') as {
      saveAIMessage: jest.Mock
    }
    saveAIMessage.mockResolvedValue(undefined)

    const googleHtml = '<div>Suggestions</div>'
    const groundingMetadata = {
      searchEntryPoint: { renderedContent: googleHtml },
      groundingChunks: [{ web: { uri: 'https://example.com', title: 'Example' } }],
    }

    const actor = spawn()
    await advanceToLive(actor)

    actor.send({ type: 'TRANSCRIPT_TOKEN', role: 'model', text: 'Here is what I found.' })
    actor.send({ type: 'GROUNDING_METADATA', groundingMetadata })
    actor.send({ type: 'END_CALL' })

    await waitFor(actor, (s) => s.matches('idle'), WAIT)
    await new Promise((r) => setTimeout(r, 50))

    expect(saveAIMessage).toHaveBeenCalledWith(
      'char1',
      'user1',
      'Here is what I found.',
      expect.any(String),
      expect.objectContaining({
        groundingMetadata,
      }),
      expect.any(Number),
    )
  })

  test('END_CALL saves transcript turns in order with original timestamps', async () => {
    const wiki = makeWikiMock()
    jest.mocked(getWiki).mockReturnValue(wiki as never)
    jest.mocked(wikiSync).mockResolvedValue({
      data: {
        remoteDump: {
          generatedAt: 0,
          entities: {
            [CLOUD_CHAR_ID]: { facts: [], tasks: [], events: [], edges: [] },
          },
        },
      },
    } as never)
    jest.mocked(getCurrentUser).mockReturnValue(makeUserMock() as never)

    const saveOrder: string[] = []
    const { saveAIMessage, sendMessage } = jest.requireMock('~/database/messageDatabase') as {
      saveAIMessage: jest.Mock
      sendMessage: jest.Mock
    }
    sendMessage.mockImplementation(async () => {
      saveOrder.push('user')
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    saveAIMessage.mockImplementation(async () => {
      saveOrder.push('ai')
      await new Promise((resolve) => setTimeout(resolve, 20))
    })

    const actor = spawn()
    await advanceToLive(actor)

    actor.send({ type: 'TRANSCRIPT_TOKEN', role: 'user', text: 'First question' })
    actor.send({ type: 'TRANSCRIPT_TOKEN', role: 'model', text: 'First answer' })
    actor.send({ type: 'TRANSCRIPT_TOKEN', role: 'user', text: 'Second question' })
    actor.send({ type: 'TRANSCRIPT_TOKEN', role: 'model', text: 'Second answer' })
    actor.send({ type: 'END_CALL' })

    await waitFor(actor, (s) => s.matches('idle'), WAIT)

    expect(saveOrder).toEqual(['user', 'ai', 'user', 'ai'])
    expect(sendMessage).toHaveBeenCalledWith(
      'char1',
      'user1',
      'First question',
      expect.any(String),
      expect.objectContaining({ createdAt: expect.any(Date) }),
    )
    expect(saveAIMessage).toHaveBeenLastCalledWith(
      'char1',
      'user1',
      'Second answer',
      expect.any(String),
      expect.objectContaining({ createdAt: expect.any(Date) }),
      expect.any(Number),
    )
  })

  test('END_CALL → saving_to_db → idle, calls saveAIMessage for model turns', async () => {
    const wiki = makeWikiMock()
    jest.mocked(getWiki).mockReturnValue(wiki as never)
    jest.mocked(wikiSync).mockResolvedValue({
      data: {
        remoteDump: {
          generatedAt: 0,
          entities: {
            [CLOUD_CHAR_ID]: { facts: [], tasks: [], events: [], edges: [] },
          },
        },
      },
    } as never)
    jest.mocked(getCurrentUser).mockReturnValue(makeUserMock() as never)

    const { saveAIMessage } = jest.requireMock('~/database/messageDatabase') as {
      saveAIMessage: jest.Mock
    }
    saveAIMessage.mockResolvedValue(undefined)

    const actor = spawn()
    await advanceToLive(actor)

    actor.send({ type: 'TRANSCRIPT_TOKEN', role: 'model', text: 'Hello!' })
    actor.send({ type: 'END_CALL' })

    await waitFor(actor, (s) => s.matches('idle'), WAIT)
    await new Promise((r) => setTimeout(r, 50))
    expect(saveAIMessage).toHaveBeenCalledWith(
      'char1',
      'user1',
      'Hello!',
      expect.any(String),
      expect.objectContaining({ user: expect.objectContaining({ _id: 'char1' }) }),
      expect.any(Number),
    )
    expect(actor.getSnapshot().context.transcript).toHaveLength(0)
  })

  test('END_CALL clears groundingMetadata so citations do not leak into the next session', async () => {
    const wiki = makeWikiMock()
    jest.mocked(getWiki).mockReturnValue(wiki as never)
    jest.mocked(wikiSync).mockResolvedValue({
      data: {
        remoteDump: {
          generatedAt: 0,
          entities: {
            [CLOUD_CHAR_ID]: { facts: [], tasks: [], events: [], edges: [] },
          },
        },
      },
    } as never)
    jest.mocked(getCurrentUser).mockReturnValue(makeUserMock() as never)

    const { saveAIMessage } = jest.requireMock('~/database/messageDatabase') as {
      saveAIMessage: jest.Mock
    }
    saveAIMessage.mockResolvedValue(undefined)

    const googleHtml = '<style>.gs-chip{color:#1a73e8}</style><div>Suggestions</div>'
    const actor = spawn()
    await advanceToLive(actor)

    actor.send({
      type: 'GROUNDING_METADATA',
      groundingMetadata: { searchEntryPoint: { renderedContent: googleHtml } },
    })
    expect(actor.getSnapshot().context.groundingMetadata?.searchEntryPoint?.renderedContent).toBe(
      googleHtml,
    )

    actor.send({ type: 'END_CALL' })
    await waitFor(actor, (s) => s.matches('idle'), WAIT)

    expect(actor.getSnapshot().context.groundingMetadata).toBeNull()
  })

  test('saveTranscript partial failure still persists remaining messages and clears context', async () => {
    const wiki = makeWikiMock()
    jest.mocked(getWiki).mockReturnValue(wiki as never)
    jest.mocked(wikiSync).mockResolvedValue({
      data: {
        remoteDump: {
          generatedAt: 0,
          entities: {
            [CLOUD_CHAR_ID]: { facts: [], tasks: [], events: [], edges: [] },
          },
        },
      },
    } as never)
    jest.mocked(getCurrentUser).mockReturnValue(makeUserMock() as never)

    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})
    const { saveAIMessage, sendMessage } = jest.requireMock('~/database/messageDatabase') as {
      saveAIMessage: jest.Mock
      sendMessage: jest.Mock
    }
    sendMessage.mockRejectedValueOnce(new Error('user save failed'))
    saveAIMessage.mockResolvedValue(undefined)

    const actor = spawn()
    await advanceToLive(actor)

    actor.send({ type: 'TRANSCRIPT_TOKEN', role: 'user', text: 'Question' })
    actor.send({ type: 'TRANSCRIPT_TOKEN', role: 'model', text: 'Answer' })
    actor.send({ type: 'END_CALL' })

    await waitFor(actor, (s) => s.matches('idle'), WAIT)
    await new Promise((r) => setTimeout(r, 50))

    expect(sendMessage).toHaveBeenCalledTimes(1)
    expect(saveAIMessage).toHaveBeenCalledTimes(1)
    expect(warnSpy).toHaveBeenCalledWith(
      'saveTranscriptActor: failed to persist message',
      expect.objectContaining({ characterId: 'char1', isAI: false }),
    )
    warnSpy.mockRestore()
  })

  test('saveTranscript failure → idle clears transcript, groundingMetadata, and socketError', async () => {
    const wiki = makeWikiMock()
    jest.mocked(getWiki).mockReturnValue(wiki as never)
    jest.mocked(wikiSync).mockResolvedValue({
      data: {
        remoteDump: {
          generatedAt: 0,
          entities: {
            [CLOUD_CHAR_ID]: { facts: [], tasks: [], events: [], edges: [] },
          },
        },
      },
    } as never)
    jest.mocked(getCurrentUser).mockReturnValue(makeUserMock() as never)

    const { saveAIMessage } = jest.requireMock('~/database/messageDatabase') as {
      saveAIMessage: jest.Mock
    }
    saveAIMessage.mockRejectedValue(new Error('save failed'))

    const googleHtml = '<style>.gs-chip{color:#1a73e8}</style><div>Suggestions</div>'
    const actor = spawn()
    await advanceToLive(actor)

    actor.send({ type: 'TRANSCRIPT_TOKEN', role: 'model', text: 'Hello!' })
    actor.send({
      type: 'GROUNDING_METADATA',
      groundingMetadata: { searchEntryPoint: { renderedContent: googleHtml } },
    })
    actor.send({ type: 'END_CALL' })

    await waitFor(actor, (s) => s.matches('idle'), WAIT)
    await new Promise((r) => setTimeout(r, 50))

    const ctx = actor.getSnapshot().context
    expect(ctx.transcript).toHaveLength(0)
    expect(ctx.groundingMetadata).toBeNull()
    expect(ctx.socketError).toBeNull()
  })

  test('SOCKET_ERROR → error state with message', async () => {
    const wiki = makeWikiMock()
    jest.mocked(getWiki).mockReturnValue(wiki as never)
    jest.mocked(wikiSync).mockResolvedValue({
      data: {
        remoteDump: {
          generatedAt: 0,
          entities: {
            [CLOUD_CHAR_ID]: { facts: [], tasks: [], events: [], edges: [] },
          },
        },
      },
    } as never)
    jest.mocked(getCurrentUser).mockReturnValue(makeUserMock() as never)

    const actor = spawn()
    await advanceToLive(actor)

    actor.send({ type: 'SOCKET_ERROR', message: 'Network unreachable' })

    await waitFor(actor, (s) => s.matches('error'), WAIT)
    expect(actor.getSnapshot().context.socketError).toBe('Network unreachable')
  })

  test('RETRY from error → syncing_memory → session.connecting, increments retryCount', async () => {
    const wiki = makeWikiMock()
    jest.mocked(getWiki).mockReturnValue(wiki as never)
    jest.mocked(wikiSync).mockResolvedValue({
      data: {
        remoteDump: {
          generatedAt: 0,
          entities: {
            [CLOUD_CHAR_ID]: { facts: [], tasks: [], events: [], edges: [] },
          },
        },
      },
    } as never)
    jest.mocked(getCurrentUser).mockReturnValue(makeUserMock() as never)

    const actor = spawn()
    await advanceToLive(actor)

    actor.send({ type: 'SOCKET_ERROR', message: 'Dropped' })
    await waitFor(actor, (s) => s.matches('error'), WAIT)

    actor.send({ type: 'RETRY' })
    await waitFor(actor, (s) => s.matches({ session: 'connecting' }), WAIT)
    expect(actor.getSnapshot().context.retryCount).toBe(1)
    expect(mockLogEvent).toHaveBeenCalledTimes(1)
  })
})

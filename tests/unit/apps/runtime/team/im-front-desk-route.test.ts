/**
 * Regression test for the IM front desk's woken turns.
 *
 * A team-backed IM chat is served by ONE bound member, and that member's turns
 * arrive by two different routes: the person's message (dispatch-inbound) and a
 * later teammate reply that wakes it (this file's session deps). Both land on
 * the SAME session key.
 *
 * The bug this pins: the woken route resolved the chat's framing but not its
 * file-send capability, so the two routes handed app-chat different tool sets.
 * A session is rebuilt whenever its tool set changes, and a rebuild during a
 * turn's start-up settles that turn's round as failed — so the woken turn threw
 * before it could push anything, and the person waiting in the chat never got
 * the teammate's answer. Nothing logged an error the user could see: the model
 * even produced the reply, on a session whose caller had already given up.
 *
 * The invariant, therefore: for one chat, both routes resolve the IM route in
 * full or not at all.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest'

const { channel, appChatCalls, turn, communication } = vi.hoisted(() => ({
  channel: {
    config: undefined as Record<string, unknown> | undefined,
    instance: undefined as Record<string, unknown> | undefined,
    session: undefined as Record<string, unknown> | undefined,
    registryAvailable: true,
    registryFailure: undefined as Error | undefined,
  },
  appChatCalls: [] as Record<string, unknown>[],
  /**
   * How the woken turn answers: its text, how it ended if it stopped short, or
   * how it failed. `joined`: it joined a turn whose reply another caller sends.
   */
  turn: { reply: 'answer for the person', ending: undefined as AppChatTurnEnding | undefined, failure: undefined as Error | undefined, joined: false },
  communication: [] as Record<string, unknown>[],
}))

vi.mock('../../../../../src/main/apps/runtime/app-chat-live-turn', () => ({
  isAppChatConversationGenerating: () => false,
  getAppChatTurnIdentity: () => 'owner',
  injectIntoAppChatBatch: () => true,
}))

vi.mock('../../../../../src/main/apps/manager', () => ({
  getAppManager: () => ({ getApp: () => ({ spaceId: 'space-1' }) }),
}))

vi.mock('../../../../../src/main/services/space.service', () => ({
  getSpaceDir: () => '/tmp/space-1',
}))

vi.mock('../../../../../src/main/apps/runtime/im-channels', () => ({
  getActiveImChannelManager: () => ({
    getInstanceConfig: () => channel.config,
    getInstance: () => channel.instance,
  }),
}))

vi.mock('../../../../../src/main/apps/runtime/im-session-registry', () => ({
  getImSessionRegistry: () => channel.registryAvailable ? {
    findSession: () => {
      if (channel.registryFailure) throw channel.registryFailure
      return channel.session
    },
  } : null,
}))

// What a chat is told of a refused local connection is im-error-reply.test's.
vi.mock('../../../../../src/main/services/agent', () => ({ isRefusedLocalConnection: () => false, isEngineSetupError: () => false }))

vi.mock('../../../../../src/main/services/analytics/team-events', () => ({
  trackDigitalHumanCommunication: (input: Record<string, unknown>) => { communication.push(input) },
}))

vi.mock('../../../../../src/main/apps/runtime/app-chat', () => ({
  sendAppChatMessage: async (request: Record<string, unknown>) => {
    appChatCalls.push(request)
    if (turn.failure) throw turn.failure
    type Answer = ((s: string, ending?: AppChatTurnEnding) => void) | undefined
    for (const answer of [request.onResult as Answer, turn.joined ? undefined : request.onReply as Answer]) {
      if (turn.ending) answer?.(turn.reply, turn.ending)
      else answer?.(turn.reply)
    }
  },
}))

import { createDefaultSessionDeps } from '../../../../../src/main/apps/runtime/team'
import { ImWakeOutsideScopeError } from '../../../../../src/main/apps/runtime/im-sender-standing'
import type { TeamStore } from '../../../../../src/main/apps/team'
import { buildImEntry, type ImSessionContext } from '../../../../../src/main/apps/runtime/im-channels/im-prompt'
import { AppChatTurnInterrupted, withTurnEndingNote, type AppChatTurnEnding } from '../../../../../src/main/apps/runtime/turn-ending'

const TEAM_ID = 'team-1'
const EPOCH_ID = 'epoch-1'
const MEMBER_APP_ID = 'member-app'
const INSTANCE_ID = 'inst-1'
const CHAT_ID = 'chat-9'
const SESSION_KEY = `app-chat:${MEMBER_APP_ID}:team:${TEAM_ID}:${EPOCH_ID}`

/** A store whose epoch is the IM conversation of CHAT_ID, unless overridden. */
function storeWithEpoch(chatKey: string | null = `${INSTANCE_ID}:direct:${CHAT_ID}`): TeamStore {
  return {
    getEpochById: () => ({
      id: EPOCH_ID,
      teamId: TEAM_ID,
      lifecycle: 'conversation',
      chatKey,
    }),
  } as unknown as TeamStore
}

const pushToChat = vi.fn(() => true)

function wake(store: TeamStore) {
  return createDefaultSessionDeps(store).sendAppChatMessage({
    appId: MEMBER_APP_ID,
    spaceId: 'space-1',
    message: '[Team message from Lead] ...',
    conversationId: SESSION_KEY,
    teamContext: { teamId: TEAM_ID, epochId: EPOCH_ID, correlationId: 'c1', fromAppId: 'lead-app', wait: false },
  })
}

beforeEach(() => {
  appChatCalls.length = 0
  communication.length = 0
  pushToChat.mockClear()
  turn.reply = 'answer for the person'
  turn.ending = undefined
  turn.failure = undefined
  turn.joined = false
  channel.session = undefined
  channel.registryAvailable = true
  channel.registryFailure = undefined
  channel.config = { id: INSTANCE_ID, teamId: TEAM_ID, appId: MEMBER_APP_ID }
  channel.instance = {
    providerType: 'wecom-bot',
    pushToChat,
    fileCapability: { sendFile: vi.fn(async () => true) },
  }
})

describe('woken front-desk turn — the IM route is resolved in full', () => {
  it('carries the chat file-send capability, not just the framing', async () => {
    await wake(storeWithEpoch())

    const request = appChatCalls[0]
    expect(request.imSession).toMatchObject({ channel: 'wecom-bot', chatType: 'direct' })
    // The half that was missing. Its ABSENCE is what changed the tool set
    // between the two routes and destroyed the turn.
    expect(typeof request.imFileSend).toBe('function')
  })

  it('counts the accepted front-desk reply once, after the IM chat takes it', async () => {
    await wake(storeWithEpoch())

    expect(pushToChat).toHaveBeenCalled()
    expect(communication).toEqual([expect.objectContaining({
      scope: 'team',
      teamId: TEAM_ID,
      senderType: 'digital_human',
      recipientType: 'human',
      senderAppId: MEMBER_APP_ID,
      channel: 'im',
      imProvider: 'wecom-bot',
      messageKind: 'reply',
    })])
  })

  it.each([
    { resolvedName: 'Resolved contact', customName: 'My custom label', lastSender: 'Platform contact' },
    { resolvedName: undefined, customName: 'My custom label', lastSender: 'Platform contact' },
    { resolvedName: undefined, customName: undefined, lastSender: undefined },
  ])('keeps direct contact framing identical to human dispatch with $resolvedName', async (names) => {
    const contactId = 'contact-42'
    channel.session = { contactId, displayName: CHAT_ID, ...names }
    await wake(storeWithEpoch())

    const humanSession: ImSessionContext = {
      channel: 'wecom-bot', chatType: 'direct', sessionId: `${INSTANCE_ID}:${CHAT_ID}`,
      displayName: names.customName || names.resolvedName || CHAT_ID,
      senderIdentity: { id: contactId, name: names.resolvedName ?? names.lastSender ?? contactId },
    }
    const wokenSession = appChatCalls[0].imSession as ImSessionContext
    expect(wokenSession).toEqual(humanSession)
    expect(buildImEntry(wokenSession, [contactId])).toBe(buildImEntry(humanSession, [contactId]))
    expect(wokenSession.senderIdentity?.id).not.toBe('lead-app')
  })

  it('never promotes a group’s last sender to a fixed contact', async () => {
    channel.session = { contactId: 'group-contact', resolvedName: 'Resolved group', lastSender: 'Latest person' }
    await wake(storeWithEpoch(`${INSTANCE_ID}:group:${CHAT_ID}`))
    expect(appChatCalls[0].imSession).toMatchObject({ displayName: 'Resolved group', senderIdentity: undefined })
  })

  it('does not guess a missing direct contact from a display label or wake sender', async () => {
    channel.session = { customName: 'Custom label', lastSender: 'Latest person' }
    await wake(storeWithEpoch())
    expect((appChatCalls[0].imSession as ImSessionContext).senderIdentity).toBeUndefined()
  })

  it('logs a registry exception once without leaking its content and keeps the route fallback', async () => {
    channel.registryFailure = new Error('private-contact-and-path-marker')
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await wake(storeWithEpoch())
      expect(warnings.mock.calls).toEqual([[
        `[TeamRuntime] IM route identity unavailable: conversation=${SESSION_KEY}, stage=registry-context, fallback=chat-id`,
      ]])
      expect(appChatCalls[0].imSession).toMatchObject({ displayName: CHAT_ID, senderIdentity: undefined })
      expect(typeof appChatCalls[0].imFileSend).toBe('function')
    } finally {
      warnings.mockRestore()
    }
  })

  it('keeps an optional absent registry quiet', async () => {
    channel.registryAvailable = false
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await wake(storeWithEpoch())
      expect(warnings).not.toHaveBeenCalled()
      expect(appChatCalls[0].imSession).toMatchObject({ displayName: CHAT_ID, senderIdentity: undefined })
    } finally {
      warnings.mockRestore()
    }
  })

  it('reports a scope refusal only to the team, not to the excluded chat', async () => {
    turn.failure = new ImWakeOutsideScopeError()
    await expect(wake(storeWithEpoch())).rejects.toBe(turn.failure)
    expect(pushToChat).not.toHaveBeenCalled()
  })

  it('pushes the reply back to that chat', async () => {
    const result = await wake(storeWithEpoch())

    expect(result.finalMessage).toBe('answer for the person')
    expect(pushToChat).toHaveBeenCalledWith(CHAT_ID, 'answer for the person', 'direct')
  })

  it('gives the team the answer of a turn it joined, without pushing that reply to the chat a second time', async () => {
    turn.joined = true

    const result = await wake(storeWithEpoch())

    expect(result.finalMessage).toBe('answer for the person')
    expect(pushToChat).not.toHaveBeenCalled()
  })

  it('tells the chat a woken turn stopped at the step limit, and gives the team the text as written', async () => {
    turn.reply = 'half of the analysis'
    turn.ending = { kind: 'max_turns', limit: 3 }

    const result = await wake(storeWithEpoch())

    expect(result.finalMessage).toBe('half of the analysis')
    expect(pushToChat).toHaveBeenCalledWith(
      CHAT_ID,
      'half of the analysis\n\n（已达到单次最多 3 步的上限，回复“继续”可接着做）',
      'direct',
    )
  })

  it('tells the chat even when the step limit came before any text', async () => {
    turn.reply = ''
    turn.ending = { kind: 'max_turns', limit: 3 }

    await wake(storeWithEpoch())

    expect(pushToChat).toHaveBeenCalledWith(CHAT_ID, '（已达到单次最多 3 步的上限，回复“继续”可接着做）', 'direct')
  })

  it('tells the chat a woken turn was cut off before writing anything, and the team still gets the failure', async () => {
    turn.failure = new AppChatTurnInterrupted()

    await expect(wake(storeWithEpoch())).rejects.toBeInstanceOf(AppChatTurnInterrupted)

    expect(pushToChat).toHaveBeenCalledWith(CHAT_ID, withTurnEndingNote('', { kind: 'interrupted' }), 'direct')
  })

  it('tells the chat a woken turn failed, as it is told of a turn of its own, without this computer\'s paths', async () => {
    turn.failure = new Error("ENOENT: no such file or directory, open '/Users/lin/space/plan.md'")

    await expect(wake(storeWithEpoch())).rejects.toThrow('ENOENT')

    expect(pushToChat).toHaveBeenCalledWith(CHAT_ID, "⚠️ Error: ENOENT: no such file or directory, open '<local path>'", 'direct')
  })

  it('tells the chat what a woken turn wrote before its request failed, then the failure; the team gets the failure', async () => {
    turn.reply = 'half of the analysis'
    turn.ending = { kind: 'failed', error: 'API Error: 529 overloaded' }

    await expect(wake(storeWithEpoch())).rejects.toThrow('API Error: 529 overloaded')

    expect(pushToChat.mock.calls).toEqual([[CHAT_ID, 'half of the analysis\n\n⚠️ Error: API Error: 529 overloaded', 'direct']])
  })

  it('leaves that failure to the caller sending the reply when the woken turn joined another turn', async () => {
    turn.reply = 'half of the analysis'
    turn.ending = { kind: 'failed', error: 'API Error: 529 overloaded' }
    turn.joined = true

    await expect(wake(storeWithEpoch())).rejects.toThrow('API Error: 529 overloaded')

    expect(pushToChat).not.toHaveBeenCalled()
  })

  it('logs a push the chat would not take, and does not try again', async () => {
    pushToChat.mockReturnValueOnce(false)
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {})

    await wake(storeWithEpoch())

    expect(pushToChat).toHaveBeenCalledTimes(1)
    expect(warnings.mock.calls.some(([line]) => String(line).includes('not taken') && String(line).includes(CHAT_ID))).toBe(true)
    warnings.mockRestore()
  })

  it('leaves file send undefined for a text-only channel — the same answer the inbound route gives', async () => {
    channel.instance = { providerType: 'wecom-bot', pushToChat }

    await wake(storeWithEpoch())

    const request = appChatCalls[0]
    expect(request.imSession).toBeDefined()
    expect(request.imFileSend).toBeUndefined()
  })
})

describe('woken turns that are NOT the front desk stay internal', () => {
  it('resolves nothing when the instance binds a different member', async () => {
    channel.config = { id: INSTANCE_ID, teamId: TEAM_ID, appId: 'someone-else' }

    await wake(storeWithEpoch())

    const request = appChatCalls[0]
    expect(request.imSession).toBeUndefined()
    expect(request.imFileSend).toBeUndefined()
    expect(pushToChat).not.toHaveBeenCalled()
  })

  it('tells no chat when such a turn fails', async () => {
    channel.config = { id: INSTANCE_ID, teamId: TEAM_ID, appId: 'someone-else' }
    turn.failure = new AppChatTurnInterrupted()

    await expect(wake(storeWithEpoch())).rejects.toBeInstanceOf(AppChatTurnInterrupted)

    expect(pushToChat).not.toHaveBeenCalled()
  })

  it('resolves nothing for a native team conversation', async () => {
    await wake(storeWithEpoch('native:9f21ac'))

    const request = appChatCalls[0]
    expect(request.imSession).toBeUndefined()
    expect(request.imFileSend).toBeUndefined()
    expect(pushToChat).not.toHaveBeenCalled()
  })
})

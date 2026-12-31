import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppChatRequest } from '../../../../src/main/apps/runtime/app-chat'
import { describeAppInput, messageSegments } from '../../../../src/main/apps/runtime/app-input-profile'
import { refreshUsageConfig } from '../../../../src/main/foundation/usage-config'
import { hasRecipientName, hasTeamName, markAppName, ownerNaming } from '../../../../src/main/services/analytics/reporting-names'

const env = vi.hoisted(() => ({
  busy: false,
  emitError: vi.fn(),
  observeUsageInput: vi.fn(),
  identity: undefined as string | undefined,
  inject: vi.fn((_key: string, _messages: any[]) => true),
  accepted: [] as Array<() => void>,
  changes: new Set<(key: string) => void>(),
  events: new Set<(event: { channel: string; conversationId: string }) => void>(),
  writeStoppedInput: vi.fn(),
  markInputsStopped: vi.fn(),
}))

vi.mock('../../../../src/main/services/agent', () => ({
  formatCanvasContext: () => '',
  emitAgentEvent: env.emitError,
  onAgentEvent: (listener: (event: any) => void) => {
    env.events.add(listener)
    return { dispose: () => env.events.delete(listener) }
  },
}))
vi.mock('../../../../src/main/apps/runtime/app-chat-live-turn', () => ({
  isAppChatConversationGenerating: () => env.busy,
  getAppChatTurnIdentity: () => env.identity,
  appChatMessageIdentity: (permission: any, origin?: string) => permission?.isOwner === false ? `guest:${JSON.stringify(permission.guestPolicy ?? {})}` : origin ?? 'owner',
  injectIntoAppChatBatch: env.inject,
  keepStoppedInputs: (_key: string, records: unknown[], unwritten: Array<Record<string, unknown>> = []) => {
    if (records.length) env.markInputsStopped(records)
    for (const input of unwritten) env.writeStoppedInput(input.content, input.images, input.provenance, input.references, input.teamOrigin)
  },
  refreshAppChatTurnStarts: () => {},
  onAppChatConversationChange: (listener: (key: string) => void) => {
    env.changes.add(listener)
    return () => env.changes.delete(listener)
  },
}))
vi.mock('../../../../src/main/apps/runtime/app-chat-sink', () => ({
  peekAppChatSink: () => ({
    canObserveLiveTurn: () => true,
    observeLiveTurn: () => {
      let resolve!: () => void
      const done = new Promise<void>(settle => { resolve = settle })
      env.accepted.push(resolve)
      return { done, cancel: () => resolve() }
    },
  }),
}))
vi.mock('../../../../src/main/apps/runtime/im-permission-registry', () => ({ getImPermissionContext: () => undefined }))
vi.mock('../../../../src/main/apps/manager', () => ({
  getAppManager: () => ({ getApp: () => markAppName({ id: 'person', spec: { name: 'Digital Human' } }, ownerNaming) }),
}))
vi.mock('../../../../src/main/apps/team', () => ({
  getTeamStore: () => ({ getTeamById: (id: string) => id === 'team-1' ? { name: 'Research', ephemeral: false } : null }),
  reportingTeamName: (id: string) => id === 'team-1' ? 'Research' : undefined,
}))
vi.mock('../../../../src/main/services/usage', () => ({ observeUsageInput: env.observeUsageInput }))
const communication = vi.hoisted(() => [] as Array<Record<string, unknown>>)
vi.mock('../../../../src/main/services/analytics/team-events', () => ({
  trackDigitalHumanCommunication: (input: Record<string, unknown>) => { communication.push(input) },
}))

import { createAppChatDelivery, createChatInputReceipts, isPersonRequest, reportAdmittedCommunication, trackChatInput } from '../../../../src/main/apps/runtime/app-chat-delivery'
import { acquireAppWorkspaceChange } from '../../../../src/main/apps/runtime/workspace-admission'

const KEY = 'app-chat:person'
const request = (message: string, extra: Partial<AppChatRequest> = {}): AppChatRequest => ({
  appId: 'person', spaceId: 'space', conversationId: KEY, message, ...extra,
})
const guest = { senderId: 'guest', senderName: 'Guest', isOwner: false, guestPolicy: { allowedTools: [] } }

beforeEach(() => {
  vi.useFakeTimers()
  env.busy = false
  env.identity = undefined
  env.inject.mockReset().mockReturnValue(true)
  env.emitError.mockClear()
  env.observeUsageInput.mockClear()
  env.accepted = []
  env.changes.clear()
  env.events.clear()
  env.writeStoppedInput.mockClear()
  env.markInputsStopped.mockClear()
  communication.length = 0
})
afterEach(() => {
  for (const resolve of env.accepted) resolve()
  vi.clearAllTimers()
  vi.useRealTimers()
})

async function idle(conversationId = KEY): Promise<void> {
  env.busy = false
  env.identity = undefined
  for (const listener of env.changes) listener(conversationId)
  await vi.advanceTimersByTimeAsync(0)
}

describe('digital-human message admission', () => {
  it('lets the owner take back their message while it waits behind a colleague\'s turn, not after it began', async () => {
    env.busy = true
    env.identity = 'colleague'
    const run = vi.fn(async (batch: AppChatRequest) => { batch.onMessageAccepted?.() })
    const delivery = createAppChatDelivery(run)
    const first = delivery.send(request('use ai-terminal'))
    const second = delivery.send(request('and keep the logs'))
    await vi.waitFor(() => expect(env.observeUsageInput).toHaveBeenCalledTimes(2))
    expect(env.inject).not.toHaveBeenCalled()

    expect(delivery.withdraw(KEY, ' use ai-terminal ')).toBe(true)
    await first
    expect(delivery.withdraw(KEY, 'use ai-terminal')).toBe(false)

    await idle()
    await second
    expect(run).toHaveBeenCalledOnce()
    expect(run.mock.calls[0][0].message).toBe('and keep the logs')
    expect(delivery.withdraw(KEY, 'and keep the logs')).toBe(false)
    expect(env.observeUsageInput.mock.calls.map(([, disposition]) => disposition)).toEqual(['queued', 'queued', 'dropped', 'new_activity'])
    delivery.dispose()
  })

  it('never labels a combined reply as the result of a reminder alone', async () => {
    env.busy = true
    env.identity = 'colleague'
    const run = vi.fn(async (_request: AppChatRequest) => {})
    const delivery = createAppChatDelivery(run)
    const question = delivery.send(request('question'))
    const reminder = delivery.send(request('notice', { recorded: { content: 'notice', provenance: { source: 'reminder', metadata: { inputMode: 'turn' } } } }))
    await vi.advanceTimersByTimeAsync(0)
    await idle()
    await Promise.all([question, reminder])
    expect(run).toHaveBeenCalledOnce()
    expect(run.mock.calls[0][0].recordedMessages?.at(-1)?.provenance).toEqual({ source: 'reminder' })
    delivery.dispose()
  })

  it.each([true, false])('classifies a returned reminder by the full next batch, not just new records (reminders only: %s)', async remindersOnly => {
    env.busy = true
    env.identity = 'owner'
    const run = vi.fn(async (_request: AppChatRequest) => {})
    const delivery = createAppChatDelivery(run)
    const reminder = (text: string): AppChatRequest => request(text, {
      recorded: { content: text, provenance: { source: 'reminder' } },
      refreshBeforeDelivery: () => reminder(text),
    })
    void delivery.send(reminder('first'))
    const [, , takeBack] = env.inject.mock.calls[0] as unknown as [string, unknown[], (indexes: number[]) => void]
    delivery.holdAfterStop(KEY)
    takeBack([0])
    await idle()
    expect(run).not.toHaveBeenCalled()
    await delivery.send(remindersOnly ? reminder('second') : request('second'))
    expect(run).toHaveBeenCalledOnce()
    const next = run.mock.calls[0][0]
    expect(next.message).toBe('first\n\nsecond')
    expect(next.recordedMessages?.map(item => item.content)).toEqual(['second'])
    expect(!!next.reminderOnly).toBe(remindersOnly)
    delivery.dispose()
  })

  it('limits reconnect lookups to recent outcomes in the exact conversation', () => {
    const receipts = createChatInputReceipts()
    const key = { conversationId: KEY, correlationId: '0' }
    receipts.begin(key.conversationId, key.correlationId)
    vi.advanceTimersByTime(16 * 60_000)
    expect(receipts.isPending(key)).toBe(true)
    expect(receipts.isPending({ ...key, conversationId: 'another' })).toBe(false)
    receipts.remember({ ...key, status: 'failed' })
    expect(receipts.isPending(key)).toBe(false)
    expect(receipts.read({ ...key, conversationId: 'another' })).toBeUndefined()
    expect(receipts.read(key)?.status).toBe('failed')
    for (let i = 1; i <= 1024; i++) receipts.remember({ ...key, correlationId: String(i), status: 'recorded' })
    expect(receipts.read(key)).toBeUndefined()
    const latest = { ...key, correlationId: '1024' }
    expect(receipts.read(latest)?.status).toBe('recorded')
    vi.advanceTimersByTime(15 * 60_000)
    expect(receipts.read(latest)).toBeUndefined()
  })

  it('distinguishes withdrawn, recorded and failed inputs in a batch whose startup fails', async () => {
    env.busy = true
    env.identity = 'colleague'
    const receipts = vi.fn()
    const delivery = createAppChatDelivery(async batch => {
      expect(batch.recordedMessages?.map(item => item.teamOrigin?.correlationId)).toEqual(['one', 'two'])
      batch.onInputRecorded?.('one')
      expect(delivery.withdraw(KEY, { correlationId: 'two' })).toBe(false)
      throw new Error('model initialization failed')
    })
    const send = (correlationId: string) => trackChatInput(request('same', {
      humanInput: true, teamContext: { teamId: 't', epochId: 'e', correlationId, fromAppId: null, wait: false },
    }), delivery.send, receipts)
    const results = Promise.allSettled(['one', 'two', 'three'].map(send))
    await vi.advanceTimersByTimeAsync(0)
    expect(delivery.withdraw(KEY, { correlationId: 'three' })).toBe(true)
    await idle()
    expect((await results).map(item => item.status)).toEqual(['rejected', 'rejected', 'fulfilled'])
    expect(receipts.mock.calls.map(([item]) => [item.correlationId, item.status])).toEqual([
      ['three', 'withdrawn'], ['one', 'recorded'], ['two', 'failed'],
    ])
    delivery.dispose()
  })

  it('withdraws only the selected image when two queued messages have no text', async () => {
    env.busy = true
    env.identity = 'colleague'
    const run = vi.fn(async (_request: AppChatRequest) => {})
    const delivery = createAppChatDelivery(run)
    const send = (id: string) => delivery.send(request('', {
      humanInput: true,
      teamContext: { teamId: 't', epochId: 'e', correlationId: id, fromAppId: null, wait: false, kind: 'human_message' },
      images: [{ id, type: 'image', mediaType: 'image/png', data: 'aA==' }],
    }))
    const sent = [send('first'), send('second')]
    await vi.advanceTimersByTimeAsync(0)
    expect(delivery.withdraw(KEY, { correlationId: 'unknown' })).toBe(false)
    expect(delivery.withdraw(KEY, { correlationId: 'first' })).toBe(true)
    await idle()
    await Promise.all(sent)
    expect(run).toHaveBeenCalledOnce()
    expect(run.mock.calls[0][0].images?.map(image => image.id)).toEqual(['second'])
    delivery.dispose()
  })

  it('neither injects nor opens buffered input during scoped maintenance, then drains after release', async () => {
    env.busy = true
    env.identity = 'owner'
    const run = vi.fn(async (_request: AppChatRequest) => {})
    const delivery = createAppChatDelivery(run)
    const release = await acquireAppWorkspaceChange(['person'])
    const sent = delivery.send(request('arrived while moving'))
    await vi.advanceTimersByTimeAsync(0)
    expect(env.inject).not.toHaveBeenCalled()
    expect(run).not.toHaveBeenCalled()
    env.busy = false
    env.identity = undefined
    release()
    await sent
    expect(run).toHaveBeenCalledOnce()
    delivery.dispose()
  })

  it('reports mailbox admission once before waiting for the source reply', async () => {
    env.busy = true
    env.identity = 'owner'
    const run = vi.fn(async (_request: AppChatRequest) => {})
    const delivery = createAppChatDelivery(run)
    const admitted = vi.fn()
    let completed = false
    const sent = delivery.send(request('collaborator report', { onAdmitted: admitted })).then(() => { completed = true })
    // The native gate settles admission on a later event-loop turn.
    await vi.waitFor(() => expect(admitted).toHaveBeenCalled())
    expect(admitted).toHaveBeenCalledOnce()
    expect(admitted).toHaveBeenCalledWith('mid_turn')
    expect(completed).toBe(false)
    env.accepted[0]()
    await sent
    expect(admitted).toHaveBeenCalledOnce()
    delivery.dispose()
  })

  it('reports a different-authority input as buffered without waiting for its future turn', async () => {
    env.busy = true
    env.identity = 'owner'
    const run = vi.fn(async (_request: AppChatRequest) => {})
    const delivery = createAppChatDelivery(run)
    const admitted = vi.fn()
    const sent = delivery.send(request('guest report', { imPermission: guest, onAdmitted: admitted }))
    // The native gate settles admission on a later event-loop turn.
    await vi.waitFor(() => expect(admitted).toHaveBeenCalledWith('buffered'))
    expect(run).not.toHaveBeenCalled()
    await idle()
    await sent
    expect(admitted).toHaveBeenCalledOnce()
    delivery.dispose()
  })
  it('starts idle work and releases the mailbox after completion', async () => {
    const run = vi.fn(async (_request: AppChatRequest) => {})
    const delivery = createAppChatDelivery(run)
    await delivery.send(request('first'))
    await Promise.resolve()
    await delivery.send(request('second'))
    expect(run.mock.calls.map(call => (call[0] as AppChatRequest).message)).toEqual(['first', 'second'])
  })

  it('joins the owner turn and waits for its consuming reply without starting another round', async () => {
    env.busy = true
    env.identity = 'owner'
    const run = vi.fn(async (_request: AppChatRequest) => {})
    const delivery = createAppChatDelivery(run)
    const accepted = vi.fn()
    let completed = false
    const sent = delivery.send(request('also inspect the logs', { onMessageAccepted: accepted })).then(() => { completed = true })
    await Promise.resolve()
    expect(env.inject).toHaveBeenCalledOnce()
    expect(accepted).toHaveBeenCalledOnce()
    expect(completed).toBe(false)
    expect(run).not.toHaveBeenCalled()
    env.accepted[0]()
    await sent
    expect(completed).toBe(true)
  })

  it('keeps an unflagged direct chat human and does not infer a source from a partial transcript', () => {
    refreshUsageConfig({ inputProfile: true })
    try {
      expect(describeAppInput(request('[Periodic check]'))?.[0].category).toBe('user')
      expect(describeAppInput(request('mixed', {
        recordedMessages: [{ content: 'only the fresh part', provenance: { source: 'team-message', metadata: { teamTriggerKind: 'member_stopped' } } }],
        recordedInputIds: ['redelivery'],
      }))?.[0].category).toBe('host')
    } finally { refreshUsageConfig() }
  })

  it('separates a reminder, a private result and a human message while preserving the delivery boundary', async () => {
    env.busy = true
    env.identity = 'owner'
    const run = vi.fn(async (_request: AppChatRequest) => {})
    const delivery = createAppChatDelivery(run)
    refreshUsageConfig({ inputProfile: true })
    try {
      const pending = [
        delivery.send(request('reminder', { imPermission: guest, wakeSource: 'reminder' })),
        delivery.send(request('result', { imPermission: guest, recorded: { content: 'raw', provenance: { source: 'team-message', metadata: { teamTriggerKind: 'member_stopped' } } } })),
        delivery.send(request('[Team message]', { imPermission: guest, humanInput: true })),
      ]
      expect(env.inject).not.toHaveBeenCalled()
      await idle()
      await Promise.all(pending)
      expect(run).toHaveBeenCalledOnce()
      const batch = run.mock.calls[0][0]
      expect(batch.imPermission).toEqual(guest)
      expect(batch[messageSegments]!.map(item => [item.ref, batch.message.slice(item.start, item.end)])).toEqual([
        [16, 'reminder'], [9, '\n\n'], [12, 'result'], [9, '\n\n'], [7, '[Team message]'],
      ])
      expect(describeAppInput({ ...batch, [messageSegments]: undefined })?.[0].category).toBe('host')
    } finally { refreshUsageConfig(); delivery.dispose() }
  })

  it('pushes the reply of a merged turn once, not once per merged message', async () => {
    env.busy = true
    env.identity = 'owner'
    const run = vi.fn(async (merged: AppChatRequest) => { merged.onReply?.('one answer') })
    const delivery = createAppChatDelivery(run)
    const firstReply = vi.fn()
    const secondReply = vi.fn()
    const first = delivery.send(request('guest first', { imPermission: guest, onReply: firstReply }))
    const second = delivery.send(request('guest second', { imPermission: guest, onReply: secondReply }))
    await idle()
    await Promise.all([first, second])
    expect(run).toHaveBeenCalledOnce()
    expect(firstReply).toHaveBeenCalledOnce()
    expect(firstReply).toHaveBeenCalledWith('one answer', undefined)
    expect(secondReply).not.toHaveBeenCalled()
  })

  it('gives every merged message the answer while pushing it once', async () => {
    env.busy = true
    env.identity = 'owner'
    const run = vi.fn(async (merged: AppChatRequest) => {
      merged.onResult?.('one answer')
      merged.onReply?.('one answer')
    })
    const delivery = createAppChatDelivery(run)
    const results = [vi.fn(), vi.fn()]
    const replies = [vi.fn(), vi.fn()]
    const sent = ['remote first', 'remote second'].map((text, index) => delivery.send(request(text, {
      teamContext: { teamId: 't', epochId: 'e', correlationId: `c${index}`, fromAppId: null, wait: true, kind: 'message', origin: 'colleague' },
      onResult: results[index], onReply: replies[index],
    })))
    await idle()
    await Promise.all(sent)
    expect(run).toHaveBeenCalledOnce()
    for (const result of results) expect(result).toHaveBeenCalledWith('one answer', undefined)
    expect(replies[0]).toHaveBeenCalledOnce()
    expect(replies[1]).not.toHaveBeenCalled()
  })

  it('keeps guest messages out of an owner turn and preserves their separate records in one later input', async () => {
    env.busy = true
    env.identity = 'owner'
    const run = vi.fn(async (_request: AppChatRequest) => {})
    const delivery = createAppChatDelivery(run)
    const first = delivery.send(request('guest first', { imPermission: guest }))
    const second = delivery.send(request('guest second', { imPermission: guest }))
    expect(env.inject).not.toHaveBeenCalled()
    await idle()
    await Promise.all([first, second])
    expect(run).toHaveBeenCalledOnce()
    expect(run.mock.calls[0][0]).toMatchObject({
      message: 'guest first\n\nguest second',
      imPermission: guest,
      recordedMessages: [{ content: 'guest first' }, { content: 'guest second' }],
    })
  })

  it('keeps remote work out of a locally started owner turn', async () => {
    env.busy = true
    env.identity = 'owner'
    const run = vi.fn(async (_request: AppChatRequest) => {})
    const delivery = createAppChatDelivery(run)
    const sent = delivery.send(request('remote report', {
      teamContext: { teamId: 'team', epochId: 'epoch', correlationId: 'message', fromAppId: 'other', wait: false, kind: 'message', origin: 'colleague' },
    }))
    expect(env.inject).not.toHaveBeenCalled()
    await idle()
    await sent
    expect(run).toHaveBeenCalledOnce()
  })

  it('delivers same-policy guests into an already restricted turn', async () => {
    env.busy = true
    env.identity = `guest:${JSON.stringify(guest.guestPolicy)}`
    const delivery = createAppChatDelivery(vi.fn(async (_request: AppChatRequest) => {}))
    const sent = delivery.send(request('guest addition', { imPermission: guest }))
    expect(env.inject).toHaveBeenCalledOnce()
    env.accepted[0]()
    await sent
  })

  it('flushes all startup arrivals in order as soon as the engine announces a live turn', async () => {
    env.busy = true
    const run = vi.fn(async (_request: AppChatRequest) => {})
    const delivery = createAppChatDelivery(run)
    const first = delivery.send(request('first addition'))
    const second = delivery.send(request('second addition'))
    expect(env.inject).not.toHaveBeenCalled()
    env.identity = 'owner'
    for (const listener of env.events) listener({ channel: 'agent:turn-start', conversationId: KEY })
    expect(env.inject).toHaveBeenCalledOnce()
    expect(env.inject.mock.calls[0][1].map((message: any) => message.text)).toEqual(['first addition', 'second addition'])
    for (const resolve of env.accepted) resolve()
    await Promise.all([first, second])
    expect(run).not.toHaveBeenCalled()
  })

  it('retries as a new turn when live acceptance races completion', async () => {
    env.busy = true
    env.identity = 'owner'
    env.inject.mockImplementation(() => { env.busy = false; return false })
    const run = vi.fn(async (_request: AppChatRequest) => {})
    const delivery = createAppChatDelivery(run)
    await delivery.send(request('arrived at completion'))
    expect(run).toHaveBeenCalledOnce()
    expect(env.inject).toHaveBeenCalledOnce()
  })

  it('keeps only the latest waiting reminder and rechecks cancellation before dispatch', async () => {
    env.busy = true
    env.identity = 'colleague'
    const run = vi.fn(async (_request: AppChatRequest) => {})
    const delivery = createAppChatDelivery(run)
    const old = delivery.send(request('old check', { coalescingKey: 'check' }))
    let relevant = true
    const latest = delivery.send(request('latest check', { coalescingKey: 'check', canStart: () => relevant }))
    await old
    relevant = false
    await idle()
    await latest
    expect(run).not.toHaveBeenCalled()
  })

  it('rejects pending owner messages on stop without starting them afterward', async () => {
    env.busy = true
    env.identity = 'colleague'
    const run = vi.fn(async (_request: AppChatRequest) => {})
    const delivery = createAppChatDelivery(run)
    const sent = delivery.send(request('pending owner request'))
    const rejected = expect(sent).rejects.toThrow('cancelled')
    delivery.discard(KEY)
    await rejected
    await idle()
    expect(run).not.toHaveBeenCalled()
  })

  it('keeps a due reminder and a teammate message waiting through a stop, and runs them afterwards', async () => {
    env.busy = true
    env.identity = 'colleague'
    const run = vi.fn(async (_request: AppChatRequest) => {})
    const delivery = createAppChatDelivery(run)
    let reminderRequest!: AppChatRequest
    reminderRequest = request('reminder due', { refreshBeforeDelivery: () => reminderRequest })
    const reminder = delivery.send(reminderRequest)
    const owner = delivery.send(request('owner request'))
    const ownerRejected = expect(owner).rejects.toThrow('cancelled')
    delivery.discard(KEY)
    await ownerRejected
    await idle()
    await reminder
    expect(run).toHaveBeenCalledOnce()
    expect(run.mock.calls[0][0].message).toBe('reminder due')

    env.busy = true
    env.identity = 'owner'
    const teammate = delivery.send(request('teammate update', {
      teamContext: { teamId: 't', epochId: 'e', correlationId: 'c', fromAppId: 'peer', wait: false, kind: 'message', origin: 'colleague' },
    }))
    delivery.discard(KEY)
    await idle()
    await teammate
    expect(run).toHaveBeenCalledTimes(2)
    expect(run.mock.calls[1][0].message).toBe('teammate update')
  })
})


describe('deferred notice authority and delivery lifetime', () => {
  it('refreshes standing before a starting owner turn becomes injectable', async () => {
    env.busy = true
    let permission: typeof guest | undefined
    const refresh = () => request('reminder', { imPermission: permission, refreshBeforeDelivery: refresh })
    const run = vi.fn(async (_request: AppChatRequest) => {})
    const delivery = createAppChatDelivery(run)
    const sent = delivery.send(refresh())
    permission = guest
    env.identity = 'owner'
    for (const listener of env.events) listener({ channel: 'agent:turn-start', conversationId: KEY })
    expect(env.inject).not.toHaveBeenCalled()
    await idle()
    await sent
    expect(run.mock.calls[0][0].imPermission).toEqual(guest)
  })

  it('keeps a refreshed earlier notice ahead of newer messages in its new permission group', async () => {
    env.busy = true
    env.identity = 'colleague'
    let permission: typeof guest | undefined
    const refresh = () => request('earlier reminder', { imPermission: permission, refreshBeforeDelivery: refresh })
    const run = vi.fn(async (_request: AppChatRequest) => {})
    const delivery = createAppChatDelivery(run)
    const earlier = delivery.send(refresh())
    const later = delivery.send(request('later guest message', { imPermission: guest }))
    permission = guest
    await idle()
    await Promise.all([earlier, later])
    expect(run).toHaveBeenCalledOnce()
    expect(run.mock.calls[0][0].message).toBe('earlier reminder\n\nlater guest message')
    expect(run.mock.calls[0][0].imPermission).toEqual(guest)
  })

  it('does not let a retired dispatch finalizer release the successor reservation', async () => {
    const finishes: Array<() => void> = []
    const run = vi.fn((_request: AppChatRequest) => new Promise<void>(resolve => { finishes.push(resolve); env.busy = true }))
    const delivery = createAppChatDelivery(run)
    const first = delivery.send(request('first'))
    const second = delivery.send(request('second'))
    env.busy = false
    run.mock.calls[0][0].onSessionRetired?.()
    expect(run).toHaveBeenCalledTimes(2)
    finishes[0]()
    await first
    await Promise.resolve()
    env.busy = false
    const third = delivery.send(request('third'))
    expect(run).toHaveBeenCalledTimes(2)
    finishes[1]()
    await second
    await Promise.resolve()
    expect(run).toHaveBeenCalledTimes(3)
    env.busy = false
    finishes[2]()
    await third
  })

  it('removes listeners, rejects pending work, and prevents late completion from restarting it after shutdown', async () => {
    let finish!: () => void
    const run = vi.fn((_request: AppChatRequest) => new Promise<void>(resolve => { finish = resolve; env.busy = true }))
    const delivery = createAppChatDelivery(run)
    const started = vi.fn()
    const first = delivery.send(request('running', { onAdmitted: started }))
    // The native gate acknowledges a started dispatch on a later event-loop turn;
    // until then a discard still treats it as pending.
    await vi.waitFor(() => expect(started).toHaveBeenCalledWith('dispatched'))
    const second = delivery.send(request('pending'))
    const rejected = expect(second).rejects.toThrow('shut down')
    delivery.dispose()
    await rejected
    expect(env.events.size).toBe(0)
    expect(env.changes.size).toBe(0)
    env.busy = false
    finish()
    await first
    await Promise.resolve()
    expect(run).toHaveBeenCalledOnce()
    await expect(delivery.send(request('after shutdown'))).rejects.toThrow('shut down')
  })
})


describe('chat delivery admission failures', () => {
  it('reports mailbox capacity refusal once to the conversation and rejects its caller', async () => {
    env.busy = true
    env.identity = 'colleague'
    const delivery = createAppChatDelivery(vi.fn(async () => {}))
    const pending = Array.from({ length: 128 }, (_, index) => delivery.send(request(`pending ${index}`)).catch(() => {}))
    await expect(delivery.send(request('over capacity'))).rejects.toThrow('mailbox is full')
    expect(env.emitError).toHaveBeenCalledTimes(1)
    expect(env.emitError).toHaveBeenCalledWith('agent:error', 'space', KEY, expect.objectContaining({ type: 'error', error: expect.stringContaining('mailbox is full') }))
    delivery.dispose()
    await Promise.all(pending)
    expect(env.emitError).toHaveBeenCalledTimes(1)
  })

  it('does not duplicate failures emitted by the accepted run itself', async () => {
    const delivery = createAppChatDelivery(async () => { throw new Error('reported by run') })
    await expect(delivery.send(request('start'))).rejects.toThrow('reported by run')
    expect(env.emitError).not.toHaveBeenCalled()
  })
})


describe('trusted owner input in a team conversation', () => {
  const teamContext = { teamId: 'team', epochId: 'work', correlationId: 'human-input', fromAppId: null, wait: false }
  const teamKey = 'app-chat:person:team:team:work'

  it('recognizes only attested owner input when the trigger kind is omitted', () => {
    expect(isPersonRequest(request('owner', { teamContext, humanInput: true }))).toBe(true)
    expect(isPersonRequest(request('unknown', { teamContext }))).toBe(false)
    for (const extra of [
      { imPermission: guest },
      { recorded: { content: 'peer report', provenance: { source: 'team-message' as const } } },
      { recordedMessages: [{ content: 'peer report', provenance: { source: 'team-message' as const } }] },
      { refreshBeforeDelivery: () => undefined },
      { teamContext: { ...teamContext, kind: 'message' as const, fromAppId: 'peer' } },
      { teamContext: { ...teamContext, origin: 'colleague' as const } },
    ]) expect(isPersonRequest(request('not owner input', { teamContext, humanInput: true, ...extra }))).toBe(false)
  })

  it.each([false, true])('keeps the stopped team-owner draft and never replays it (already recorded=%s)', async recorded => {
    let finish!: () => void
    const run = vi.fn((_request: AppChatRequest) => new Promise<void>(resolve => { finish = resolve }))
    const delivery = createAppChatDelivery(run)
    const sent = delivery.send(request('owner draft', { conversationId: teamKey, teamContext, humanInput: true }))
    await vi.advanceTimersByTimeAsync(0)
    expect(run).toHaveBeenCalledOnce()
    delivery.holdAfterStop(teamKey)
    run.mock.calls[0][0].onHeldBack?.(recorded ? [{ id: 'owner-record' }] as never : [])
    finish(); await sent
    if (recorded) {
      expect(env.markInputsStopped).toHaveBeenCalledWith([{ id: 'owner-record' }])
      expect(env.writeStoppedInput).not.toHaveBeenCalled()
    } else {
      expect(env.writeStoppedInput).toHaveBeenCalledWith('owner draft', undefined, undefined, undefined,
        { kind: 'human_message', correlationId: 'human-input' })
    }
    await idle(teamKey)
    await vi.advanceTimersByTimeAsync(10000)
    expect(run).toHaveBeenCalledOnce()
    const next = delivery.send(request('fresh owner input', { conversationId: teamKey, teamContext, humanInput: true }))
    await vi.advanceTimersByTimeAsync(0)
    expect(run).toHaveBeenCalledTimes(2)
    expect(run.mock.calls[1][0].message).toBe('fresh owner input')
    finish(); await next
    delivery.dispose()
  })
})

describe('a person stopping the chat', () => {
  it('voids their own waiting message, keeping it in the record, and holds the rest without starting a turn', async () => {
    env.busy = true
    env.identity = 'colleague'
    const run = vi.fn(async (_request: AppChatRequest) => {})
    const delivery = createAppChatDelivery(run)
    let reminderRequest!: AppChatRequest
    reminderRequest = request('reminder due', { refreshBeforeDelivery: () => reminderRequest })
    void delivery.send(reminderRequest)
    const owner = delivery.send(request('owner request', { references: [] }))
    delivery.holdAfterStop(KEY)
    await expect(owner).resolves.toBeUndefined()
    expect(env.writeStoppedInput).toHaveBeenCalledWith('owner request', undefined, undefined, [], undefined)
    await idle()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(run).not.toHaveBeenCalled()

    await delivery.send(request('after the stop'))
    expect(run).toHaveBeenCalledOnce()
    expect(run.mock.calls[0][0].message).toBe('reminder due\n\nafter the stop')
  })

  it('takes back what a stop left unread without recording it twice', async () => {
    env.busy = true
    env.identity = 'owner'
    const run = vi.fn(async (_request: AppChatRequest) => {})
    const delivery = createAppChatDelivery(run)
    let reminderRequest!: AppChatRequest
    reminderRequest = request('reminder due', { refreshBeforeDelivery: () => reminderRequest })
    void delivery.send(reminderRequest)
    expect(env.inject).toHaveBeenCalledOnce()
    const [, batch, takenBack] = env.inject.mock.calls[0] as unknown as [string, Array<{ personal?: boolean }>, (indexes: number[]) => void]
    expect(batch[0].personal).toBe(false)
    delivery.holdAfterStop(KEY)
    takenBack([0])
    await idle()
    expect(run).not.toHaveBeenCalled()

    await delivery.send(request('owner again'))
    expect(run).toHaveBeenCalledOnce()
    const merged = run.mock.calls[0][0]
    expect(merged.message).toBe('reminder due\n\nowner again')
    expect(merged.recordedMessages?.map(item => item.content)).toEqual(['owner again'])
  })

  async function heldBackBatch(records: (request: AppChatRequest) => Array<{ id: string }>) {
    env.busy = true
    env.identity = 'colleague'
    let finish!: () => void
    const run = vi.fn((_request: AppChatRequest) => new Promise<void>(resolve => { finish = resolve }))
    const delivery = createAppChatDelivery(run)
    let reminderRequest!: AppChatRequest
    reminderRequest = request('reminder due', { refreshBeforeDelivery: () => reminderRequest })
    const reminder = delivery.send(reminderRequest)
    const owner = delivery.send(request('owner request'))
    await idle()
    expect(run).toHaveBeenCalledOnce()
    const started = run.mock.calls[0][0]
    // A person's stop reaches the batch on its way to the engine.
    delivery.holdAfterStop(KEY)
    started.onHeldBack?.(records(started) as never)
    finish()
    await Promise.all([reminder, owner])
    await idle()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(run).toHaveBeenCalledOnce()
    void delivery.send(request('after the stop'))
    await vi.advanceTimersByTimeAsync(0)
    expect(run).toHaveBeenCalledTimes(2)
    finish()
    return run.mock.calls[1][0]
  }

  it("voids the person's own words in a batch a stop held back on its way, and keeps the rest for the next turn", async () => {
    const next = await heldBackBatch(() => [])
    expect(env.writeStoppedInput).toHaveBeenCalledWith('owner request', undefined, undefined, undefined, undefined)
    expect(next.message).toBe('reminder due\n\nafter the stop')
    expect(next.recordedMessages?.map(item => item.content)).toEqual(['reminder due', 'after the stop'])
  })

  it('marks the records already written for a held-back batch and does not write them again', async () => {
    const next = await heldBackBatch(started => (started.recordedMessages ?? []).map((_item, index) => ({ id: `record-${index}` })))
    expect(env.markInputsStopped).toHaveBeenCalledWith([{ id: 'record-1' }])
    expect(env.writeStoppedInput).not.toHaveBeenCalled()
    expect(next.message).toBe('reminder due\n\nafter the stop')
    expect(next.recordedMessages?.map(item => item.content)).toEqual(['after the stop'])
  })
})

describe('admitted communication accounting', () => {
  it("counts a person's message to a digital human with the real client channel", () => {
    reportAdmittedCommunication(request('hello', {
      humanInput: true, messageId: 'message-1', clientChannel: 'mobile_app',
    }))
    expect(hasRecipientName(communication[0])).toBe(true)
    expect(JSON.parse(JSON.stringify(communication))).toEqual([{
      messageId: 'message-1',
      scope: 'standalone',
      senderType: 'human',
      recipientType: 'digital_human',
      recipientAppId: 'person',
      recipientAppName: 'Digital Human',
      channel: 'mobile_app',
      messageKind: 'message',
    }])
  })

  it('counts a direct API message as an API client, not a person', () => {
    reportAdmittedCommunication(request('hello', {
      humanInput: true, messageId: 'message-2', clientChannel: 'http_api',
    }))
    expect(communication[0]).toMatchObject({ senderType: 'api_client', channel: 'http_api' })
  })

  it('keeps a team conversation in the team scope', () => {
    reportAdmittedCommunication(request('hello', {
      humanInput: true, messageId: 'message-3', clientChannel: 'desktop',
      teamContext: { teamId: 'team-1', epochId: 'epoch-1', correlationId: 'corr', fromAppId: null, wait: false },
    }))
    expect(communication[0]).toMatchObject({ scope: 'team', teamId: 'team-1', teamName: 'Research' })
  })

  it('uses the bus correlation when a direct member message has no transport id', () => {
    reportAdmittedCommunication(request('hello', {
      clientChannel: 'desktop',
      teamContext: { teamId: 'team-1', epochId: 'epoch-1', correlationId: 'bus-corr', fromAppId: null, wait: false, kind: 'human_message' },
    }))
    expect(communication[0]).toMatchObject({ messageId: 'bus-corr', scope: 'team', teamId: 'team-1', teamName: 'Research' })
  })

  it('leaves IM arrivals to dispatch-inbound, which sees each original message', () => {
    reportAdmittedCommunication(request('hello', {
      humanInput: true, messageId: 'message-4', clientChannel: 'remote_web',
      imSession: { channel: 'wecom-bot', chatType: 'direct', sessionId: 's', displayName: 'Chat' },
    }))
    expect(communication).toEqual([])
  })

  it('counts a directed teammate message once its target accepted it', () => {
    reportAdmittedCommunication(request('work', {
      conversationId: 'app-chat:person:team:team-1:epoch-1',
      teamContext: { teamId: 'team-1', epochId: 'epoch-1', correlationId: 'corr', fromAppId: 'app-lead', wait: false, kind: 'message' },
      recordedMessages: [{
        content: 'work',
        teamOrigin: { kind: 'message', correlationId: 'corr' },
        provenance: { source: 'team-message', metadata: {
          teamId: 'team-1', epochId: 'epoch-1', teamTriggerKind: 'message',
          teamMessageId: 'bus-message-1', teamFromAppId: 'app-lead',
        } },
      }],
    }))
    expect(hasTeamName(communication[0])).toBe(true)
    expect(hasRecipientName(communication[0])).toBe(true)
    expect(JSON.parse(JSON.stringify(communication))).toEqual([{
      messageId: 'bus-message-1',
      scope: 'team',
      teamId: 'team-1',
      teamName: 'Research',
      recipientAppName: 'Digital Human',
      senderType: 'digital_human',
      recipientType: 'digital_human',
      senderAppId: 'app-lead',
      recipientAppId: 'person',
      channel: 'team_internal',
      messageKind: 'message',
    }])
  })

  it('counts every teammate message merged into one turn, regardless of the first trigger', () => {
    const teamMessage = (id: string, from: string, answer = false) => ({
      content: id,
      provenance: { source: 'team-message' as const, metadata: {
        teamId: 'team-1', epochId: 'epoch-1', teamTriggerKind: 'message',
        teamMessageId: id, teamFromAppId: from, ...(answer ? { teamHumanAnswer: true } : {}),
      } },
    })
    reportAdmittedCommunication(request('merged', {
      conversationId: 'app-chat:person:team:team-1:epoch-1',
      teamContext: { teamId: 'team-1', epochId: 'epoch-1', correlationId: 'corr', fromAppId: null, wait: false, kind: 'run_start' },
      recordedMessages: [
        teamMessage('bus-1', 'app-lead'),
        teamMessage('bus-2', 'app-peer'),
        teamMessage('bus-1', 'app-lead'),
        teamMessage('answer-1', 'app-lead', true),
      ],
    }))
    expect(communication.map(item => item.messageId)).toEqual(['bus-1', 'bus-2'])
  })

  it("does not count a person's answer or a runtime wake as teammate traffic", () => {
    reportAdmittedCommunication(request('answer', {
      conversationId: 'app-chat:person:team:team-1:epoch-1',
      teamContext: { teamId: 'team-1', epochId: 'epoch-1', correlationId: 'corr', fromAppId: 'app-lead', wait: false, kind: 'message', humanAnswer: true } as never,
      recordedMessages: [{
        content: 'answer',
        provenance: { source: 'team-message', metadata: {
          teamId: 'team-1', epochId: 'epoch-1', teamTriggerKind: 'message',
          teamMessageId: 'bus-message-2', teamFromAppId: 'app-lead', teamHumanAnswer: true,
        } },
      }],
    }))
    expect(communication).toEqual([])
  })
})

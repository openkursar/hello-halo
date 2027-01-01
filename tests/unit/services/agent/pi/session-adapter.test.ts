/**
 * Unit Tests: services/agent/pi — Session Adapter.
 *
 * Covers the two things the adapter owns beyond the normalizer: the turn
 * interval (an accepted prompt's first `agent_start` through its
 * `agent_settled`) and the live-input surface (steer / abort / withdraw). The
 * RPC client is faked through the `PiRpcClient` seam, so no child process is
 * involved.
 */

import { describe, expect, it, vi } from 'vitest'
import { PiSession } from '../../../../../src/main/services/agent/pi/session-adapter'
import { PiCommandRejectedError, type PiRpcClient, type PiSessionEvent } from '../../../../../src/main/services/agent/pi/types'

const SESSION = 'pi-sess-a'

class FakeRpcClient implements PiRpcClient {
  readonly prompts: Array<{ message: string; streamingBehavior?: string }> = []
  readonly aborted: number = 0
  abortCount = 0
  cleared = 0
  closed = false
  state: { sessionId: string; messageCount?: number } = { sessionId: SESSION, messageCount: 2 }
  disposition: string = 'started'
  promptError: Error | null = null
  /** Emit events before the prompt response resolves. */
  promptHook: (() => void) | null = null
  removedQueue: { steering: string[]; followUp: string[] } = { steering: [], followUp: [] }
  private handlers = new Set<(event: PiSessionEvent) => void>()
  private exitHandlers = new Set<(error?: Error) => void>()
  private childExited = false

  async getState(): Promise<{ sessionId: string; messageCount?: number }> {
    return this.state
  }

  async prompt(params: { message: string; streamingBehavior?: 'steer' | 'followUp' }): Promise<{ disposition: 'started' | 'queued' | 'handled' }> {
    this.prompts.push({ message: params.message, streamingBehavior: params.streamingBehavior })
    if (this.promptError) throw this.promptError
    this.promptHook?.()
    return { disposition: this.disposition as 'started' | 'queued' | 'handled' }
  }

  async abort(): Promise<void> {
    this.abortCount++
  }

  async clearQueue(): Promise<{ steering: string[]; followUp: string[] }> {
    this.cleared++
    return this.removedQueue
  }

  async setModel(): Promise<void> {}

  onEvent(handler: (event: PiSessionEvent) => void): () => void {
    this.handlers.add(handler)
    return () => this.handlers.delete(handler)
  }

  onExit(handler: (error?: Error) => void): () => void {
    this.exitHandlers.add(handler)
    return () => this.exitHandlers.delete(handler)
  }

  isAlive(): boolean {
    return !this.closed && !this.childExited
  }

  async close(): Promise<void> {
    this.closed = true
  }

  get pid(): number | null {
    return 12345
  }

  /** Push events the way the transport would. */
  emit(...events: PiSessionEvent[]): void {
    for (const event of events) {
      for (const handler of Array.from(this.handlers)) handler(event)
    }
  }

  crash(error = new Error('pi exited unexpectedly')): void {
    this.childExited = true
    for (const handler of Array.from(this.exitHandlers)) handler(error)
  }
}

function textTurnEvents(text: string): PiSessionEvent[] {
  return [
    { type: 'turn_start' },
    { type: 'message_update', assistantMessageEvent: { type: 'text_start', contentIndex: 0 } },
    { type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: text } },
    { type: 'message_update', assistantMessageEvent: { type: 'text_end', contentIndex: 0, content: text } },
    {
      type: 'turn_end',
      message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text }] },
      toolResults: [],
    },
  ]
}

async function createSession(): Promise<{ session: PiSession; client: FakeRpcClient }> {
  const client = new FakeRpcClient()
  const session = await PiSession.create({
    resume: SESSION,
    model: 'claude-sonnet-4-20250514',
    provider: 'anthropic',
    cwd: '/tmp',
    command: 'pi',
    args: ['--mode', 'rpc'],
    env: {},
    clientFactory: () => client,
  })
  return { session, client }
}

/** Collect one turn's frames; `stream()` returns of its own accord at `result`. */
async function collectTurn(session: PiSession): Promise<any[]> {
  const frames: any[] = []
  for await (const frame of session.stream()) frames.push(frame)
  return frames
}

/** Let the microtask queue settle so `send()`'s async dispatch has run. */
function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

describe('PiSession — turn interval', () => {
  it('marks only the unread queue tail unconfirmed after a crash', async () => {
    const { session, client } = await createSession()
    client.emit({ type: 'agent_start' })
    client.disposition = 'queued'
    const read = vi.fn()
    const pending = vi.fn()
    session.sendIntoLiveTurn('same', { onDeliveryFailed: read })
    session.sendIntoLiveTurn('same', { onDeliveryFailed: pending })
    await settle()
    client.emit({ type: 'queue_update', steering: ['same'], followUp: [] })
    client.crash()
    expect(read).not.toHaveBeenCalled()
    expect(pending.mock.calls).toEqual([['unconfirmed']])
  })

  it('keeps the last queue snapshot separate from a later unacknowledged send', async () => {
    const { session, client } = await createSession()
    client.emit({ type: 'agent_start' })
    client.disposition = 'queued'
    const first = vi.fn()
    const second = vi.fn()
    session.sendIntoLiveTurn('A', { onDeliveryFailed: first })
    await settle()
    client.emit({ type: 'queue_update', steering: ['A'] })
    client.promptError = new Error('pipe closed')
    session.sendIntoLiveTurn('B', { onDeliveryFailed: second })
    client.crash()
    await settle()
    expect(first.mock.calls).toEqual([['unconfirmed']])
    expect(second.mock.calls).toEqual([['unconfirmed']])
  })

  it.each(['B', 'A'])('matches the first queued send before either acknowledgement when the next text is %s', async next => {
    const { session, client } = await createSession()
    client.emit({ type: 'agent_start' })
    client.disposition = 'queued'
    const first = vi.fn()
    const second = vi.fn()
    session.sendIntoLiveTurn('A', { onDeliveryFailed: first })
    let reject!: (error: Error) => void
    client.prompt = () => new Promise((_, fail) => { reject = fail })
    session.sendIntoLiveTurn(next, { onDeliveryFailed: second })
    client.emit({ type: 'queue_update', steering: ['A'] })
    await settle()
    client.crash()
    reject(new Error('pipe closed'))
    await settle()
    expect(first.mock.calls).toEqual([['unconfirmed']])
    expect(second.mock.calls).toEqual([['unconfirmed']])
  })

  it('retires the child instead of running unread input when withdrawal fails', async () => {
    const { session, client } = await createSession()
    client.emit({ type: 'agent_start' })
    client.disposition = 'queued'
    const failed = vi.fn()
    session.sendIntoLiveTurn('pending', { onDeliveryFailed: failed })
    await settle()
    client.emit({ type: 'queue_update', steering: ['pending'] })
    client.clearQueue = async () => { throw new PiCommandRejectedError('queue unavailable') }
    await session.withdrawUnreadInput()
    await session.interrupt()
    expect(client.closed).toBe(true)
    expect(client.abortCount).toBe(0)
    expect(failed.mock.calls).toEqual([['unconfirmed']])
  })

  it('opens the turn on agent_start and closes it on agent_settled with one result', async () => {
    const { session, client } = await createSession()
    const collected = collectTurn(session)

    session.send('hello')
    await settle()
    expect(client.prompts).toHaveLength(1)
    expect(client.prompts[0].streamingBehavior).toBeUndefined()

    client.emit(
      { type: 'agent_start' },
      ...textTurnEvents('Hi there'),
      { type: 'agent_end', messages: [], willRetry: false },
      { type: 'agent_settled', aborted: false },
    )
    const frames = await collected

    expect(frames[0]).toMatchObject({ type: 'system', subtype: 'init', session_id: SESSION })
    expect(frames.filter((f) => f.type === 'system' && f.subtype === 'init')).toHaveLength(1)
    expect(frames.find((f) => f.event?.delta?.text === 'Hi there')).toBeDefined()
    const result = frames.at(-1)
    expect(result).toMatchObject({ type: 'result', subtype: 'success', result: 'Hi there', stop_reason: 'end_turn' })
  })

  it('a handled disposition settles an empty turn immediately', async () => {
    const { session, client } = await createSession()
    client.disposition = 'handled'
    const collected = collectTurn(session)

    session.send('/some-extension-command')
    const frames = await collected
    expect(frames[0]).toMatchObject({ type: 'system', subtype: 'init' })
    expect(frames.at(-1)).toMatchObject({ type: 'result', subtype: 'success', is_error: false })
  })

  it('a rejected idle prompt settles an error turn instead of hanging', async () => {
    const { session, client } = await createSession()
    client.promptError = new Error('no model')
    const collected = collectTurn(session)

    session.send('hello')
    const frames = await collected
    expect(frames.at(-1)).toMatchObject({ type: 'result', subtype: 'error_during_execution', is_error: true })
  })

  it('drops events that race the run start, then opens on agent_start', async () => {
    const { session, client } = await createSession()
    const collected = collectTurn(session)
    session.send('hello')
    await settle()
    // Late frames from earlier work, arriving before pi started our run.
    client.emit(...textTurnEvents('stray'))
    client.emit({ type: 'agent_start' }, ...textTurnEvents('real'), { type: 'agent_settled', aborted: false })
    const frames = await collected
    expect(frames.filter((f) => f.type === 'system' && f.subtype === 'init')).toHaveLength(1)
    expect(frames.at(-1)).toMatchObject({ type: 'result', subtype: 'success', result: 'real' })
  })
})

describe('PiSession — live input and interrupt', () => {
  it('returns a rejected supplement even when the turn settles before the RPC response', async () => {
    const { session, client } = await createSession()
    client.emit({ type: 'agent_start' }, ...textTurnEvents('original reply'))
    const onDeliveryFailed = vi.fn()
    const onWithdrawn = vi.fn()
    client.promptError = new PiCommandRejectedError('cannot steer')
    expect(session.sendIntoLiveTurn('extra', { onDeliveryFailed, onWithdrawn })).toBe(true)
    client.emit({ type: 'agent_settled' })
    expect(session.hasPendingInput()).toBe(true)
    await settle()
    expect(onDeliveryFailed.mock.calls).toEqual([['rejected']])
    expect(onWithdrawn).not.toHaveBeenCalled()
    expect(client.prompts).toHaveLength(1)
    expect((await collectTurn(session)).at(-1)).toMatchObject({ result: 'original reply', is_error: false })
    expect(session.hasPendingInput()).toBe(false)
  })

  it('reports uncertain delivery without resending a timed-out prompt', async () => {
    const { session, client } = await createSession()
    client.emit({ type: 'agent_start' })
    client.promptError = new Error('pi command "prompt" timed out')
    const onDeliveryFailed = vi.fn()
    session.sendIntoLiveTurn('extra', { onDeliveryFailed })
    await settle()
    client.emit({ type: 'agent_settled' })
    await settle()
    expect(onDeliveryFailed.mock.calls).toEqual([['unconfirmed']])
    expect(client.prompts).toHaveLength(1)
    expect(session.hasPendingInput()).toBe(false)
  })

  it('surfaces rejection in the result when the sender has no delivery callback', async () => {
    const { session, client } = await createSession()
    client.emit({ type: 'agent_start' })
    client.promptError = new PiCommandRejectedError('cannot steer')
    session.sendIntoLiveTurn('extra')
    await settle()
    expect(await session.withdrawUnreadInput()).toBe(0)
    expect(client.cleared).toBe(0)
    client.emit({ type: 'agent_settled' })
    expect((await collectTurn(session)).at(-1)).toMatchObject({
      is_error: true, result: expect.stringContaining('send it again'),
    })
    client.emit({ type: 'agent_start' }, ...textTurnEvents('next'), { type: 'agent_settled' })
    expect((await collectTurn(session)).at(-1)).toMatchObject({ result: 'next', is_error: false })
  })

  it('does not let a rejected duplicate claim the withdrawal of an earlier queued copy', async () => {
    const { session, client } = await createSession()
    client.emit({ type: 'agent_start' })
    client.disposition = 'queued'
    const first = vi.fn()
    const second = vi.fn()
    const failed = vi.fn()
    session.sendIntoLiveTurn('same', { onWithdrawn: first })
    client.promptError = new PiCommandRejectedError('cannot steer')
    session.sendIntoLiveTurn('same', { onWithdrawn: second, onDeliveryFailed: failed })
    client.removedQueue = { steering: ['same'], followUp: [] }
    expect(await session.withdrawUnreadInput()).toBe(1)
    expect(first).toHaveBeenCalledOnce()
    expect(second).not.toHaveBeenCalled()
    expect(failed.mock.calls).toEqual([['rejected']])
  })

  it('withdraws only the unread occurrences in order, excluding sends after the stop', async () => {
    const { session, client } = await createSession()
    client.emit({ type: 'agent_start' })
    client.disposition = 'queued'
    const withdrawn: number[] = []
    const send = (text: string, id: number) => session.sendIntoLiveTurn(text, {
      onWithdrawn: () => { withdrawn.push(id) },
    })
    send('same', 1)
    send('other', 2)
    send('same', 3)
    await settle()
    client.removedQueue = { steering: ['other', 'same'], followUp: [] }
    const stopping = session.withdrawUnreadInput()
    send('same', 4)
    expect(await stopping).toBe(2)
    expect(withdrawn).toEqual([2, 3])
    client.removedQueue = { steering: ['same'], followUp: [] }
    expect(await session.withdrawUnreadInput()).toBe(1)
    expect(withdrawn).toEqual([2, 3, 4])
  })

  it('steers live input during an open turn', async () => {
    const { session, client } = await createSession()
    session.send('start')
    await settle()
    client.emit({ type: 'agent_start' }, { type: 'turn_start' })

    const accepted = session.sendIntoLiveTurn('wait, also do this')
    expect(accepted).toBe(true)
    await settle()
    expect(client.prompts).toHaveLength(2)
    expect(client.prompts[1].streamingBehavior).toBe('steer')
    expect(session.hasPendingInput()).toBe(true)
  })

  it('withdraws queued live input through clear_queue', async () => {
    const { session, client } = await createSession()
    session.send('start')
    await settle()
    client.emit({ type: 'agent_start' }, { type: 'turn_start' })

    let withdrawn = 0
    session.sendIntoLiveTurn('reconsider', { onWithdrawn: () => { withdrawn++ } })
    await settle()
    client.removedQueue = { steering: ['reconsider'], followUp: [] }

    const count = await session.withdrawUnreadInput()
    expect(count).toBe(1)
    expect(withdrawn).toBe(1)
    expect(client.cleared).toBe(1)
  })

  it('interrupt sends abort and the settled event ends the turn', async () => {
    const { session, client } = await createSession()
    const collected = collectTurn(session)
    session.send('long work')
    await settle()
    client.emit({ type: 'agent_start' }, { type: 'turn_start' })

    await session.interrupt()
    expect(client.abortCount).toBe(1)
    client.emit({ type: 'agent_settled', aborted: true })

    const frames = await collected
    expect(frames.at(-1)).toMatchObject({ type: 'result', subtype: 'success' })
  })

  it('hasPendingInput tracks the pi queue', async () => {
    const { session, client } = await createSession()
    expect(session.hasPendingInput()).toBe(false)
    session.send('hello')
    await settle()
    client.emit({ type: 'agent_start' }, { type: 'turn_start' })
    expect(session.hasPendingInput()).toBe(false)
    client.emit({ type: 'queue_update', steering: ['x'], followUp: [] })
    expect(session.hasPendingInput()).toBe(true)
    client.emit({ type: 'queue_update', steering: [], followUp: [] })
    expect(session.hasPendingInput()).toBe(false)
    client.emit({ type: 'agent_settled', aborted: false })
    expect(session.hasPendingInput()).toBe(false)
  })
})

describe('PiSession — lifecycle', () => {
  it('reports liveness through query.transport and the child pid', async () => {
    const { session } = await createSession()
    expect(session.query.transport.isReady()).toBe(true)
    expect(session.query.transport.ready).toBe(true)
    expect(session.pid).toBe(12345)
    const commands = await session.query.supportedCommands()
    expect(commands).toEqual([])
  })

  it('close ends the child and notifies exit listeners once', async () => {
    const { session, client } = await createSession()
    const exits: Array<string | undefined> = []
    session.query.transport.onExit?.((error) => exits.push(error?.message))

    await session.close()
    expect(client.closed).toBe(true)
    expect(session.query.transport.isReady()).toBe(false)
    expect(exits).toEqual([undefined])
    await session.close()
    expect(exits).toHaveLength(1)
  })

  it('settles the open stream when the child exits between events', async () => {
    const { session, client } = await createSession()
    const reading = collectTurn(session)
    session.send('hello')
    client.emit({ type: 'agent_start' }, { type: 'turn_start' })
    client.crash()
    const frames = await reading
    expect(frames.filter(frame => frame.type === 'result')).toMatchObject([{ is_error: true }])
    expect(session.hasPendingInput()).toBe(false)
  })

  it('a crash is announced through onExit', async () => {
    const { session, client } = await createSession()
    const exits: string[] = []
    session.query.transport.onExit?.((error) => exits.push(error?.message ?? 'unknown'))
    client.crash()
    expect(exits).toHaveLength(1)
    expect(session.query.transport.isReady()).toBe(false)
  })

  it('abort signal releases the child and ends stream() with no further frame', async () => {
    const client = new FakeRpcClient()
    const abortController = new AbortController()
    const session = await PiSession.create({
      resume: SESSION,
      model: 'claude-sonnet-4-20250514',
      provider: 'anthropic',
      cwd: '/tmp',
      command: 'pi',
      args: [],
      env: {},
      clientFactory: () => client,
      abortController,
    })
    const reading = collectTurn(session)

    session.send('hello')
    await settle()
    client.emit({ type: 'agent_start' }, { type: 'turn_start' })
    abortController.abort()

    await Promise.race([
      reading,
      new Promise((_, reject) => setTimeout(() => reject(new Error('stream did not end on abort')), 2000)),
    ])
    expect(client.closed).toBe(true)
    expect(client.abortCount).toBe(0)
    expect(session.query.transport.isReady()).toBe(false)
  })

  it('abort signal during startup closes the child and rejects create()', async () => {
    class SlowStateClient extends FakeRpcClient {
      private rejectState?: (error: Error) => void
      override async getState(): Promise<{ sessionId: string }> {
        return new Promise((_, reject) => { this.rejectState = reject })
      }
      override async close(): Promise<void> {
        await super.close()
        this.rejectState?.(new Error('closed'))
      }
    }
    const client = new SlowStateClient()
    const abortController = new AbortController()
    const creating = PiSession.create({
      resume: SESSION,
      cwd: '/tmp',
      command: 'pi',
      args: [],
      env: {},
      clientFactory: () => client,
      abortController,
    })

    await settle()
    abortController.abort()

    await expect(creating).rejects.toBeTruthy()
    expect(client.closed).toBe(true)
  })

  it('an already-aborted signal spawns nothing', async () => {
    const factory = vi.fn()
    const abortController = new AbortController()
    abortController.abort()

    await expect(PiSession.create({ clientFactory: factory, abortController })).rejects.toBeTruthy()
    expect(factory).not.toHaveBeenCalled()
  })

  it('resumes an existing Pi session natively from its stored id', async () => {
    const client = new FakeRpcClient()
    client.state = { sessionId: SESSION, messageCount: 14 }
    const session = await PiSession.create({
      resume: SESSION, cwd: '/tmp', command: 'pi', args: [], env: {}, clientFactory: () => client,
    })
    expect(session.sessionId).toBe(SESSION)
    await session.close()
  })

  it('rejects resume with NativeSessionResumeError and closes the child when Pi started an empty session', async () => {
    const client = new FakeRpcClient()
    client.state = { sessionId: SESSION, messageCount: 0 }

    const error = await PiSession.create({
      resume: SESSION, cwd: '/tmp', command: 'pi', args: [], env: {}, clientFactory: () => client,
    }).catch(err => err)

    const { isNativeSessionResumeError } = await import('../../../../../src/shared/types/engine-session')
    expect(isNativeSessionResumeError(error)).toBe(true)
    expect(client.closed).toBe(true)
  })

  it('allows a fresh session with zero initial messages when resume was not requested', async () => {
    const client = new FakeRpcClient()
    client.state = { sessionId: 'fresh-pi-id', messageCount: 0 }
    const session = await PiSession.create({
      cwd: '/tmp', command: 'pi', args: [], env: {}, clientFactory: () => client,
    })
    expect(session.sessionId).toBe('fresh-pi-id')
    await session.close()
  })
})

/**
 * Unit Tests: services/agent/pi — Session Adapter.
 *
 * Covers the two things the adapter owns beyond the normalizer: the turn
 * interval (an accepted prompt's first `agent_start` through its
 * `agent_settled`) and the live-input surface (steer / abort / withdraw). The
 * RPC client is faked through the `PiRpcClient` seam, so no child process is
 * involved.
 */

import { describe, expect, it } from 'vitest'
import { PiSession } from '../../../../../src/main/services/agent/pi/session-adapter'
import type { PiRpcClient, PiSessionEvent } from '../../../../../src/main/services/agent/pi/types'

const SESSION = 'pi-sess-a'

class FakeRpcClient implements PiRpcClient {
  readonly prompts: Array<{ message: string; streamingBehavior?: string }> = []
  readonly aborted: number = 0
  abortCount = 0
  cleared = 0
  closed = false
  state: { sessionId: string } = { sessionId: SESSION }
  disposition: string = 'started'
  promptError: Error | null = null
  /** Emit events before the prompt response resolves. */
  promptHook: (() => void) | null = null
  removedQueue: { steering: string[]; followUp: string[] } = { steering: [], followUp: [] }
  private handlers = new Set<(event: PiSessionEvent) => void>()
  private exitHandlers = new Set<(error?: Error) => void>()
  private childExited = false

  async getState(): Promise<{ sessionId: string }> {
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
    expect(session.hasPendingInput()).toBe(true)
    client.emit({ type: 'queue_update', steering: ['x'], followUp: [] })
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
})

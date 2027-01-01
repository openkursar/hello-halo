/**
 * pi session adapter.
 *
 * Bridges Halo's V2SDKSession contract (the Claude Code SDK shape) onto one pi
 * child process running in RPC mode. One adapter instance == one pi session.
 *
 * Two properties of the pi protocol shape everything here:
 *
 *   1. A `prompt` response only reports acceptance (`started` / `queued` /
 *      `handled`), never a turn result — the turn is the activity interval
 *      from the first `agent_start` after our prompt through the next
 *      `agent_settled` (pi docs: retries and recovery can follow `agent_end`,
 *      so `agent_settled` is the only authoritative "no more automatic
 *      work"). This adapter owns that interval.
 *
 *   2. pi has a real cancel (`abort`) and a real live-input queue (`steer`),
 *      so stopping a turn is an interrupt that keeps the session, and input
 *      accepted mid-turn is delivered before the next model call — matching
 *      Halo's live-input contract instead of approximating it.
 *
 * The adapter reads only what the resolve step (`options.ts`, run by
 * `module.ts`) folds into the SDK options — launch spec, model, provider,
 * system-prompt file — so it stays free of ambient state and testable through
 * the `PiClientFactory` seam without a subprocess.
 *
 * Like the other adapters, `stream()` is PER-TURN: each call yields one turn's
 * frames and returns once it has yielded the `result`. Halo's
 * session-consumer re-enters `stream()` for the next turn and emits
 * `agent:complete` in between; an iterator that never returns leaves the UI
 * in the thinking state forever. The frame queue is instance state, so nothing
 * is lost across calls.
 */

import { randomUUID } from 'crypto'
import { rmSync } from 'fs'
import { PiEventNormalizer } from './event-normalizer'
import type { SessionLiveInputOptions } from '../types'
import { PiCommandRejectedError, type PiLaunchSpec, type PiRpcClient, type PiSessionEvent } from './types'
import { NativeSessionResumeError } from '../../../../shared/types/engine-session'

/**
 * Builds the wire client for one pi child process. The transport half of the
 * adapter registers its implementation at wire-up; this half only ever sees the
 * `PiRpcClient` seam, which is what keeps the turn-interval logic testable
 * without a subprocess.
 */
export type PiClientFactory = (launch: PiLaunchSpec) => PiRpcClient | Promise<PiRpcClient>

let registeredClientFactory: PiClientFactory | null = null

/** Register the transport's client factory. Called once at engine wire-up. */
export function setPiClientFactory(factory: PiClientFactory): void {
  registeredClientFactory = factory
}

interface LiveInput {
  text: string
  options?: SessionLiveInputOptions
  withdrawn?: boolean
  notQueued?: boolean
  acknowledged?: boolean
}

export class PiSession {
  private readonly normalizer: PiEventNormalizer
  private readonly sessionDir: string | null
  private readonly provider: string
  /** Requested native resume id; Pi verifies continuation from get_state. */
  private readonly resumeId: string | null = null
  /** The id reported by `get_state`; set at start. */
  sessionId: string

  private client: PiRpcClient | null = null
  private unsubscribe: (() => void) | null = null
  private unsubscribeExit: (() => void) | null = null
  private closed = false
  private closing: Promise<void> | null = null
  private starting: Promise<void> | null = null
  private abortDisposer: (() => void) | null = null

  private frameQueue: any[] = []
  private frameWaiters: Array<() => void> = []
  private exitListeners = new Set<(error?: Error) => void>()
  private exitNotified = false

  /** True between the first `agent_start` of our run and its `agent_settled`. */
  private turnOpen = false
  private reachedLimit?: number
  private dispatching = 0
  private readonly livePending = new Set<LiveInput>()
  private liveFailure?: string
  private queued: LiveInput[] = []
  private queuedInputCount = 0

  /**
   * Implements V2SDKSession.query — the CC SDK shape session-manager and
   * `ensureSessionWarm` probe:
   *
   *   - `transport.{isReady, ready, onExit}` drive liveness polling and
   *     teardown, and both answer for the child rather than for this object:
   *     a pi process that died on its own must not be handed back as a warm
   *     session, because it cannot be restarted.
   *   - `supportedCommands()` populates the slash-command palette during
   *     warmup. pi's slash commands live behind its own input expansion and
   *     are not surfaced over RPC, so this is a stable empty stub; without it
   *     warmup logs a TypeError on every conversation switch.
   */
  readonly query: {
    transport: {
      isReady: () => boolean
      ready: boolean
      onExit?: (cb: (error?: Error) => void) => () => void
    }
    supportedCommands: () => Promise<unknown[]>
  }

  private constructor(
    sessionId: string,
    sessionDir: string | null,
    model: string,
    provider: string,
    resumeId: string | null = null,
    private readonly hostTools?: PiLaunchSpec['hostTools'],
  ) {
    this.sessionId = sessionId
    this.sessionDir = sessionDir
    this.provider = provider
    this.resumeId = resumeId
    this.normalizer = new PiEventNormalizer({ sessionId, model, servers: hostTools?.servers, tools: hostTools?.descriptors.map(tool => tool.name) })

    const isReady = (): boolean => !this.closed && this.client !== null && this.client.isAlive()
    this.query = {
      transport: {
        isReady,
        get ready() { return isReady() },
        onExit: (cb) => {
          this.exitListeners.add(cb)
          return () => this.exitListeners.delete(cb)
        },
      },
      supportedCommands: async () => [],
    }
  }

  static async create(sdkOptions: Record<string, any>): Promise<PiSession> {
    const signal = sdkOptions.abortController?.signal as AbortSignal | undefined
    signal?.throwIfAborted()
    const factory = (sdkOptions.clientFactory as PiClientFactory | undefined) ?? registeredClientFactory
    if (!factory) {
      throw new Error('[pi] No RPC client factory registered. Call setPiClientFactory() at engine wire-up.')
    }

    const launch: PiLaunchSpec = {
      command: sdkOptions.command || 'pi',
      args: Array.isArray(sdkOptions.args) ? sdkOptions.args : [],
      env: (sdkOptions.env as Record<string, string>) || {},
      cwd: sdkOptions.cwd || process.cwd(),
      bootstrap: sdkOptions.bootstrap,
      hostTools: sdkOptions.hostTools,
    }
    const provider = typeof sdkOptions.provider === 'string' && sdkOptions.provider ? sdkOptions.provider : 'anthropic'
    const model = typeof sdkOptions.model === 'string' ? sdkOptions.model : ''
    const client = await factory(launch)
    // A replayed Halo session id reopens the stored pi session via the
    // module's `--session-id` launch arg; get_state in start() normalizes this
    // to the session's real id.
    const sessionId = (typeof sdkOptions.resume === 'string' && sdkOptions.resume) || randomUUID()
    const session = new PiSession(
      sessionId,
      (sdkOptions.sessionDir as string | undefined) ?? null,
      model,
      provider,
      (typeof sdkOptions.resume === 'string' && sdkOptions.resume) || null,
      launch.hostTools,
    )
    session.client = client
    if (signal) {
      const abort = () => { void session.close() }
      signal.addEventListener('abort', abort, { once: true })
      session.abortDisposer = () => signal.removeEventListener('abort', abort)
      if (signal.aborted) abort()
    }
    try {
      signal?.throwIfAborted()
      await session.start(client, model)
      signal?.throwIfAborted()
      return session
    } catch (error) {
      await session.close()
      throw error
    }
  }

  // --------------------------------------------------------------------------
  // Lifecycle
  // --------------------------------------------------------------------------

  private async start(client: PiRpcClient, model: string): Promise<void> {
    if (this.starting) return this.starting
    this.starting = this.doStart(client, model)
    return this.starting
  }

  private async doStart(client: PiRpcClient, model: string): Promise<void> {
    try {
      this.unsubscribe = client.onEvent((event) => this.onEvent(event))
      this.unsubscribeExit = client.onExit(error => {
        if (this.closed) return
        for (const input of this.queued) {
          if (input.acknowledged && this.livePending.has(input)) this.reportLiveFailure(input, 'unconfirmed')
        }
        if (this.turnOpen || this.dispatching) {
          const frames = this.turnOpen ? [] : this.normalizer.beginTurn()
          this.turnOpen = false
          this.pushFrames([...frames, ...this.normalizer.endTurn(error?.message || 'Pi stopped unexpectedly')])
        }
        this.notifyExit(error)
        void this.close()
      })
      const state = await client.getState()
      if (this.sessionDir && (state.provider !== this.provider || state.model !== model)) {
        throw new Error('Pi did not select the requested Halo provider and model')
      }
      if (state.sessionId) {
        // The resumed session may carry pi's own id (e.g. a --session-id
        // reopen normalizes to the stored session's id) — report the real one.
        this.sessionId = state.sessionId
        this.normalizer.setSessionId(state.sessionId)
      }
      if (state.model) this.normalizer.setModel(state.model)
      // Pi's --session-id creates an empty session when no stored session has
      // that id. Report a missing record through Halo's resume-recovery path
      // instead of continuing a new session while claiming the old history.
      if (this.resumeId && (state.messageCount ?? 0) === 0) {
        throw new NativeSessionResumeError('pi', this.resumeId)
      }
    } catch (err) {
      // The factory spawned the child before it returns, so only this scope
      // still refers to it. Throwing out of here would abandon the session
      // before any caller owns it — the child would keep running with
      // nothing left to stop it.
      this.detachClient()
      try {
        await client.close()
      } catch (closeErr) {
        console.error('[pi][session] failed to stop the child after a failed start:', closeErr)
      }
      this.cleanupSessionDir()
      throw err
    }
  }

  private notifyExit(error?: Error): void {
    if (this.exitNotified) return
    this.exitNotified = true
    for (const cb of Array.from(this.exitListeners)) {
      try { cb(error) } catch { /* best-effort */ }
    }
  }

  private detachClient(): void {
    try { this.unsubscribe?.() } catch { /* best-effort */ }
    try { this.unsubscribeExit?.() } catch { /* best-effort */ }
    this.unsubscribe = null
    this.unsubscribeExit = null
    this.client = null
  }

  // --------------------------------------------------------------------------
  // V2SDKSession surface
  // --------------------------------------------------------------------------

  get ocrAvailable(): boolean {
    return this.hostTools?.descriptors.some(tool => tool.name === 'mcp__ocr__ocr_image') ?? false
  }

  get pid(): number | null {
    return this.client?.pid ?? null
  }

  send(message: any): void {
    this.dispatch(toPromptInput(message))
  }

  sendIntoLiveTurn(message: any, options?: SessionLiveInputOptions): boolean {
    if (!this.query.transport.isReady()) return false
    const input = toPromptInput(message)
    this.dispatch(input, { text: input.message, options })
    return true
  }

  /**
   * pi can only take back input still in its steering/follow-up queues: a
   * steered message the engine already delivered to the model cannot be
   * unread. `clear_queue` returns exactly the removed text, which is matched
   * against what Halo dispatched; matched live input is withdrawn and its
   * `onWithdrawn` runs. Delivered input stays read, like every other engine.
   */
  async withdrawUnreadInput(): Promise<number> {
    if (this.livePending.size === 0) return 0
    const client = this.client
    if (!client) return 0
    const candidates = Array.from(this.livePending)
    let removed: { steering: string[]; followUp: string[] }
    try {
      removed = await client.clearQueue()
    } catch (error) {
      console.error(`[pi][session] clear_queue failed: session=${this.sessionId}`, error)
      // Pi's abort resumes queued input. A failed withdrawal must retire this child.
      if (!this.closed && this.livePending.size) {
        for (const input of candidates) {
          if (this.livePending.has(input) && input.acknowledged) this.reportLiveFailure(input, 'unconfirmed')
        }
        await this.close()
      }
      return 0
    }
    // Pi reads FIFO and returns only text. Match from the back so an older
    // identical input already consumed by the model stays read.
    const remaining = new Map<string, number>()
    for (const text of [...removed.steering, ...removed.followUp]) {
      remaining.set(text, (remaining.get(text) ?? 0) + 1)
    }
    const withdrawn: LiveInput[] = []
    for (const input of candidates.reverse()) {
      this.livePending.delete(input)
      const count = remaining.get(input.text)
      if (!count || input.notQueued || input.withdrawn) continue
      remaining.set(input.text, count - 1)
      input.withdrawn = true
      withdrawn.push(input)
    }
    for (const input of withdrawn.reverse()) {
      try {
        input.options?.onWithdrawn?.()
      } catch (err) {
        console.error(`[pi][session] Withdrawn-input handler failed: session=${this.sessionId}`, err)
      }
    }
    return withdrawn.length
  }

  hasPendingInput(): boolean {
    return !this.closed && (this.dispatching > 0 || this.queuedInputCount > 0 || this.livePending.size > 0)
  }

  /**
   * One `stream()` call == one turn. Terminates as soon as it yields the
   * `result` frame so the consumer's outer loop can emit `agent:complete`.
   */
  async *stream(): AsyncIterable<any> {
    while (!this.closed || this.frameQueue.length > 0) {
      if (this.frameQueue.length === 0) {
        await new Promise<void>((resolve) => {
          this.frameWaiters.push(resolve)
          if (this.closed) resolve()
        })
        continue
      }
      const frame = this.frameQueue.shift()
      yield frame
      if (frame && frame.type === 'result') return
    }
  }

  close(): Promise<void> {
    if (this.closing) return this.closing
    this.closed = true
    this.livePending.clear()
    const client = this.client
    this.detachClient()
    this.abortDisposer?.()
    this.abortDisposer = null
    this.cleanupSessionDir()
    this.notifyExit()
    this.wakeFrameWaiters()
    this.closing = (async () => {
      await Promise.all([client?.close(), this.hostTools?.close()])
    })()
    return this.closing
  }

  /**
   * pi has a real cancel: `abort` stops the current operation and resolves
   * once the session is idle, and the settled event that follows ends the
   * turn normally — the session survives, queued follow-ups stay queued, and
   * the partial turn text stays visible.
   */
  async interrupt(): Promise<void> {
    const client = this.client
    if (!client || this.closed) return
    if (!this.turnOpen && !this.dispatching) return
    try {
      this.hostTools?.interrupt()
      await client.abort()
    } catch (error) {
      // The process is gone or refusing commands — nothing gentler remains.
      console.error(`[pi][session] abort failed, closing the child: session=${this.sessionId}`, error)
      await this.close()
    }
  }

  async setModel(model: string | undefined): Promise<void> {
    if (!model) return
    await this.client?.setModel(this.provider, model)
    this.normalizer.setModel(model)
  }

  async setMaxThinkingTokens(_maxThinkingTokens: number | null): Promise<void> {}

  async setPermissionMode(_mode: 'default' | 'acceptEdits' | 'bypassPermissions' | 'plan'): Promise<void> {}

  // --------------------------------------------------------------------------
  // Turn interval
  // --------------------------------------------------------------------------

  private dispatch(input: { message: string; images?: unknown[] }, live?: LiveInput): void {
    if (this.closed) throw new Error('pi session is closed')
    const client = this.client
    if (!client) throw new Error('pi session is not started')
    const steering = this.turnOpen
    const response = client.prompt({ ...input, ...(steering ? { streamingBehavior: 'steer' as const } : {}) })
    this.dispatching++
    if (live) this.livePending.add(live)
    response
      .then(({ disposition }) => {
        if (live && disposition === 'queued') live.acknowledged = true
        if (live && disposition === 'handled') {
          live.notQueued = true
          this.livePending.delete(live)
        }
        if (!this.closed && disposition === 'handled' && !steering) {
          // An extension consumed the input without starting a run — close the
          // turn immediately so the consumer is not left waiting for events
          // that will never arrive.
          this.pushFrames([...this.normalizer.beginTurn(), ...this.normalizer.endTurn()])
        }
      }, (error) => {
        if (live) {
          this.reportLiveFailure(live, error instanceof PiCommandRejectedError ? 'rejected' : 'unconfirmed')
          return
        }
        if (this.closed) return
        console.error(`[pi][session] prompt dispatch failed: session=${this.sessionId}`, error)
        if (!steering) {
          // A rejected idle prompt never opens a turn — settle an empty one
          // explicitly so the consumer is not left in the thinking state.
          this.pushFrames([
            ...this.normalizer.beginTurn(),
            ...this.normalizer.endTurn(error instanceof Error ? error.message : String(error)),
          ])
        }
      })
      .finally(() => {
        this.dispatching--
      })
  }

  private reportLiveFailure(input: LiveInput, outcome: 'rejected' | 'unconfirmed'): void {
    if (input.withdrawn) return
    const rejected = outcome === 'rejected'
    input.notQueued = rejected
    if (rejected || !this.turnOpen) this.livePending.delete(input)
    console.error(`[pi][session] Live input ${outcome}: session=${this.sessionId}`)
    // Settlement can precede the RPC response. The callback belongs to this
    // specific send, even if a different turn is already running.
    if (input.options?.onDeliveryFailed) {
      try {
        input.options.onDeliveryFailed(outcome)
        return
      } catch (err) {
        console.error(`[pi][session] Delivery failure handler failed: session=${this.sessionId}`, err)
      }
    }
    if (this.closed) return
    const reason = rejected
      ? 'Pi rejected a follow-up message. Please send it again.'
      : 'Pi did not confirm delivery of a follow-up message. Check the reply before resending.'
    if (this.turnOpen) this.liveFailure = reason
    else this.pushFrames([...this.normalizer.beginTurn(), ...this.normalizer.endTurn(reason)])
  }

  private onEvent(event: PiSessionEvent): void {
    if (this.closed) return

    if (event.type === 'extension_ui_request' && event.method === 'notify' && typeof event.message === 'string' && event.message.startsWith('halo:turn-limit:')) {
      this.reachedLimit = Number(event.message.slice('halo:turn-limit:'.length))
      console.warn(`[Pi][session] Tool turn limit reached: session=${this.sessionId}`)
      return
    }

    if (event.type === 'agent_start') {
      if (this.turnOpen) return
      this.turnOpen = true
      this.hostTools?.startTurn()
      this.pushFrames(this.normalizer.beginTurn())
      return
    }

    if (PiEventNormalizer.isSettled(event)) {
      if (!this.turnOpen) return
      this.turnOpen = false
      // Input pi took into the run is read; only still-queued items remain.
      // `settled` means no automatic work is left, which also means pi's
      // steering/follow-up queues drained (anything left would have kept the
      // run going), so the pending-input counters reset here.
      this.livePending.clear()
      this.queuedInputCount = 0
      this.queued = []
      this.pushFrames(this.normalizer.endTurn(this.liveFailure, this.reachedLimit))
      this.reachedLimit = undefined
      this.liveFailure = undefined
      return
    }

    if (event.type === 'queue_update') {
      const texts = [...(Array.isArray(event.steering) ? event.steering : []), ...(Array.isArray(event.followUp) ? event.followUp : [])]
      this.queuedInputCount = texts.length
      // Pi consumes acknowledged copies FIFO, but can report the first enqueue
      // before either of two consecutive prompt commands has been acknowledged.
      const counts = new Map<string, number>()
      for (const text of texts) counts.set(text, (counts.get(text) ?? 0) + 1)
      const previous = new Set(this.queued)
      this.queued = []
      const match = (input: LiveInput) => {
        const count = counts.get(input.text) ?? 0
        if (!count) return false
        counts.set(input.text, count - 1)
        this.queued.push(input)
        return true
      }
      for (const input of [...this.livePending].reverse()) {
        if ((input.acknowledged || previous.has(input)) && !match(input)) this.livePending.delete(input)
      }
      for (const input of this.livePending) {
        if (!input.acknowledged && !previous.has(input)) match(input)
      }
      return
    }

    if (!this.turnOpen) return
    this.pushFrames(this.normalizer.handle(event))
  }

  private pushFrames(frames: any[]): void {
    if (frames.length === 0) return
    for (const frame of frames) this.frameQueue.push(frame)
    this.wakeFrameWaiters()
  }

  private wakeFrameWaiters(): void {
    const waiters = this.frameWaiters.splice(0)
    for (const waiter of waiters) waiter()
  }

  private cleanupSessionDir(): void {
    if (!this.sessionDir) return
    try {
      rmSync(this.sessionDir, { recursive: true, force: true })
    } catch {
      // Best-effort cleanup of a temp dir.
    }
  }
}

// ============================================================================
// Helpers
// ============================================================================

/** Raster types pi admits inline on the `prompt` command. */
const PROMPT_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

/**
 * Project a Halo outbound message onto pi's prompt shape. Halo has already
 * replaced images with a text block when the model cannot read them
 * (`prepareNonVisionImageFallback`), so what arrives here travels inline.
 */
function toPromptInput(message: any): { message: string; images?: unknown[] } {
  if (typeof message === 'string') return { message }
  const content = message?.message?.content
  if (typeof content === 'string') return { message: content }
  if (!Array.isArray(content)) return { message: JSON.stringify(message) }

  let text = ''
  const images: unknown[] = []
  for (const block of content) {
    if (block?.type === 'text' && block.text) {
      text += (text ? '\n' : '') + block.text
    } else if (
      block?.type === 'image'
      && block.source?.type === 'base64'
      && PROMPT_IMAGE_TYPES.has(block.source.media_type)
    ) {
      images.push({ type: 'image', data: block.source.data, mimeType: block.source.media_type })
    }
  }
  return { message: text, ...(images.length > 0 ? { images } : {}) }
}

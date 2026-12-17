/**
 * Codex app-server session adapter.
 *
 * Bridges Halo's V2SDKSession contract (the Claude Code SDK shape) onto
 * a long-running `codex app-server` JSON-RPC connection. One adapter
 * instance == one Codex thread. Across the lifetime of a conversation, the
 * adapter:
 *
 *   - spawns the app-server child once (transport/connection.ts)
 *   - performs the JSON-RPC handshake (initialize / initialized)
 *   - starts or resumes a thread (thread/start or thread/resume)
 *   - starts idle turns and steers active ones with ordered input batches
 *   - normalizes notifications into a CC-shaped event stream that Halo's
 *     stream-processor consumes verbatim
 *
 * The big change versus the old subprocess-per-turn adapter:
 *   - send() no longer spawns; it just enqueues a turn and notifies stream()
 *   - stream() is PER-TURN: each call yields one turn's events and returns
 *     when the turn's `result` frame is yielded. The consumer's outer loop
 *     re-enters stream() to pick up the next turn. This matches Halo's
 *     session-consumer contract (session-consumer.ts:13-15) that processes
 *     emit `agent:complete` between turns. Notification queue is instance
 *     state and persists across stream() calls, so nothing is lost.
 *   - interrupt() sends turn/interrupt; the app-server cancels the in-flight
 *     turn and the next turn can be queued normally
 *   - the `query.transport.{isReady, ready, onExit}` shim is now BACKED by
 *     the real child process, not faked
 */

import { randomUUID } from 'crypto'
import { resolveExternalRuntimeLaunch, type RuntimeLaunch } from '../../external-runtime'
import { EngineUnavailableError } from '../resolved-sdk'
import { NativeSessionResumeError } from '../../../../shared/types/engine-session'
import {
  createCodexConnection,
  type CodexConnection,
} from './transport/connection'
import { JsonRpcClient } from './transport/jsonrpc-client'
import {
  registerServerRequestHandlers,
  type AskQuestionPayload,
  type AskQuestionAnswers,
} from './transport/server-request-handler'
import { CodexEventNormalizer } from './event-normalizer'
import { resolveCodexOptions, type CodexResolvedOptions } from './options'
import { resolveCodexReasoningEffort } from '../reasoning-effort'
import {
  ClientMethods,
  ServerNotifications,
  type InitializeParams,
  type InitializeResponse,
  type ThreadStartResponse,
  type TurnStartParams,
  type UserInput,
} from './types/codex-protocol'
import { emitAgentEvent } from '../events'
import { resolveQuestion } from '../permission-handler'
import { observeSdkWait } from '../sdk-frame-observer'
import type { SessionLiveInputOptions } from '../types'

interface AdapterOptions {
  /** Optional spaceId/conversationId for AskUserQuestion event routing. */
  spaceId?: string
  conversationId?: string
  /** Optional thread id for resume (set by Halo when a conversation has prior history). */
  resume?: string
  strictNativeResume?: boolean
}

interface QueuedInput {
  input: UserInput[]
  /** Present when accepted through sendIntoLiveTurn; only such input can be withdrawn. */
  live?: SessionLiveInputOptions
}

export class CodexAppServerSession {
  private connection: CodexConnection | null = null
  private rpc: JsonRpcClient | null = null
  private normalizer: CodexEventNormalizer
  private readonly initialSessionId: string
  private readonly options: CodexResolvedOptions
  private readonly opts: AdapterOptions
  private threadId: string | null = null
  private currentTurnId: string | null = null
  private closed = false
  private closePromise?: Promise<void>
  private starting: Promise<void> | null = null
  private notificationQueue: any[] = []
  private queuedTurnStarts = 0
  private notificationWaiters: Array<() => void> = []
  private queue: QueuedInput[] = []
  /** The batch a turn/start or turn/steer request is carrying right now. */
  private inFlight: QueuedInput[] = []
  private withdrawals = 0
  private dispatching = false
  private dispatchScheduled = false
  private dispatchWaiters: Array<() => void> = []
  private turnActive = false
  private steeringDeferred = false
  private exitListeners = new Set<(error?: Error) => void>()
  private pendingHaloQuestionIds = new Set<string>()
  private serverHandlerDisposer: (() => void) | null = null
  private abortDisposer: (() => void) | null = null

  /**
   * Implements V2SDKSession.query — the CC SDK shape Halo's session-manager
   * and `ensureSessionWarm` consume:
   *
   *   - `query.transport.{isReady, ready, onExit}`:
   *     liveness probes used by session-manager polling + onExit cleanup.
   *     Backed by the real child process state.
   *
   *   - `query.supportedCommands()`:
   *     called by `ensureSessionWarm` to populate the slash-command palette
   *     without starting a turn. Codex has no slash commands, so this is a
   *     stable empty stub. Without the stub, ensureSessionWarm would log a
   *     `TypeError: query.supportedCommands is not a function` (caught,
   *     non-fatal) on every conversation switch.
   */
  readonly query: {
    transport: {
      isReady: () => boolean
      ready: boolean
      onExit?: (cb: (error?: Error) => void) => () => void
    }
    supportedCommands: () => Promise<unknown[]>
  }

  private constructor(options: CodexResolvedOptions, sessionId: string, opts: AdapterOptions, private readonly launch: RuntimeLaunch) {
    this.initialSessionId = sessionId
    this.options = options
    this.opts = opts
    this.normalizer = new CodexEventNormalizer({
      sessionId,
      model: options.model,
      mcpServers: options.mcpServers,
      includePartialMessages: options.includePartialMessages,
      observeUsage: options.observeUsage,
    })

    const isReady = (): boolean =>
      !this.closed && this.connection !== null && this.connection.isAlive() && this.rpc !== null && this.rpc.isOpen()

    this.query = {
      transport: {
        isReady,
        get ready() { return isReady() },
        onExit: (cb) => {
          this.exitListeners.add(cb)
          return () => this.exitListeners.delete(cb)
        },
      },
      // Codex has no slash-command surface; return an empty list so
      // Halo's warmup path doesn't trip on a missing method.
      supportedCommands: async () => [],
    }
  }

  get sessionId(): string {
    return this.threadId ?? this.initialSessionId
  }

  static async create(sdkOptions: Record<string, any>): Promise<CodexAppServerSession> {
    const signal = sdkOptions.abortController?.signal as AbortSignal | undefined
    signal?.throwIfAborted()
    const launch = await resolveExternalRuntimeLaunch('codex', { signal })
    if (!launch) throw new EngineUnavailableError('codex', 'No compatible Codex installation is selected')
    const options = await resolveCodexOptions(sdkOptions)
    if (signal?.aborted) {
      await options.mcpBridge?.close()
      signal.throwIfAborted()
    }
    const sessionId = (sdkOptions.resume as string | undefined) || randomUUID()
    const adapter = new CodexAppServerSession(options, sessionId, {
      spaceId: sdkOptions.spaceId,
      conversationId: sdkOptions.conversationId,
      resume: sdkOptions.resume,
      strictNativeResume: sdkOptions.strictNativeResume === true,
    }, launch)
    if (signal) {
      const abort = () => {
        console.warn('[Codex][session] Execution cancelled; closing owned native resources')
        void adapter.close().catch(error => console.error('[Codex][session] Cancelled execution cleanup failed:', error))
      }
      signal.addEventListener('abort', abort, { once: true })
      adapter.abortDisposer = () => signal.removeEventListener('abort', abort)
      if (signal.aborted) abort()
    }
    try {
      signal?.throwIfAborted()
      await adapter.start()
      signal?.throwIfAborted()
      return adapter
    } catch (error) {
      await adapter.close()
      throw error
    }
  }

  // --------------------------------------------------------------------------
  // Lifecycle
  // --------------------------------------------------------------------------

  private async start(): Promise<void> {
    if (this.starting) return this.starting
    this.starting = this.doStart().catch(async error => {
      console.warn(`[Codex][session] Startup failed; closing native resources: resume=${Boolean(this.opts.resume)}`)
      await this.close()
      throw error
    })
    return this.starting
  }

  private async doStart(): Promise<void> {
    if (this.closed) throw new Error('Codex session creation was cancelled')
    const connection = createCodexConnection({
      launch: this.launch,
      env: this.options.env,
      cwd: this.options.cwd,
      onStderr: (line) => {
        // Codex's stderr is structured Rust logs; surface as debug.
        if (process.env.HALO_CODEX_LOG_STDERR) {
          console.log(`[Codex][stderr] ${line}`)
        }
      },
    })
    this.connection = connection
    await connection.start()
    if (this.closed) {
      await connection.stop()
      throw new Error('Codex session creation was cancelled')
    }

    const rpc = new JsonRpcClient({
      stdin: connection.stdin,
      stdout: connection.stdout,
      onParseError: (raw, err) => {
        console.warn(`[Codex][rpc] parse error: ${err.message} | line=${raw.slice(0, 200)}`)
      },
      onClose: (reason) => {
        console.log(`[Codex][rpc] closed (${reason})`)
        this.handleConnectionExit(undefined)
      },
    })
    this.rpc = rpc

    connection.onExit((code, signal) => {
      const err = code === 0 ? undefined : new Error(`codex app-server exited code=${code} signal=${signal}`)
      this.handleConnectionExit(err)
    })

    // Wire the bidirectional server-request handlers (approvals + elicitation).
    this.serverHandlerDisposer = registerServerRequestHandlers(rpc, {
      conversationId: this.opts.conversationId || this.sessionId,
      askQuestion: (payload) => this.askQuestion(payload),
    })

    // Subscribe to streaming notifications. Each handler funnels into the
    // shared notificationQueue that stream() drains.
    this.subscribeNotifications(rpc)

    // Handshake.
    const initParams: InitializeParams = {
      clientInfo: { name: 'halo', version: process.env.npm_package_version || '0.0.0' },
      capabilities: { experimentalApi: true },
    }
    const initResult = await rpc.request<InitializeResponse>(ClientMethods.Initialize, initParams)
    console.log(`[Codex][session] initialized: codexHome=${initResult?.codexHome} platform=${initResult?.platformOs}`)
    rpc.notify(ClientMethods.Initialized, {})

    // Start (or resume) the thread.
    const threadStartParams = { ...this.options.threadParams }
    let response: ThreadStartResponse | undefined
    if (this.opts.resume) {
      try {
        response = await rpc.request<ThreadStartResponse>(ClientMethods.ThreadResume, {
          ...threadStartParams,
          threadId: this.opts.resume,
        })
      } catch (err) {
        if (this.opts.strictNativeResume) throw new NativeSessionResumeError('codex', this.opts.resume, err)
        // A thread that cannot be resumed (cleared Codex home, another machine)
        // must not fail every later message: continue on a fresh thread.
        console.warn(`[Codex][session] thread/resume failed, starting a fresh thread: thread=${this.opts.resume}; ${(err as Error).message}`)
      }
    }
    response ??= await rpc.request<ThreadStartResponse>(ClientMethods.ThreadStart, threadStartParams)
    this.threadId = response?.thread?.id ?? null
    if (!this.threadId) {
      throw new Error('[Codex] thread/start did not return a thread id')
    }

    // Tag the normalizer with the real thread id so any lazy `system.init`
    // emitted later carries the persistable id rather than our
    // pre-handshake random UUID. This keeps session resume working: Halo
    // persists `system.init.session_id` as `conversation.sessionId`, which
    // we replay as `thread/resume.id`.
    this.normalizer.setSessionId(this.threadId)

    // DO NOT push system:init here. Per the Claude Code SDK contract,
    // `system:init` is a per-TURN event (the first frame of a streaming
    // turn), not a session-lifecycle event. Halo's stream-processor reads
    // an init message as "a new turn started" and flips chat.store into
    // isStreaming=true; with no result frame to follow on warmup, the UI
    // freezes in the "thinking…" state forever and the user (rationally) presses Stop,
    // putting the consumer into silent-drain mode and breaking the next
    // real send.
    //
    // Init is emitted lazily by the normalizer's handleTurnStarted /
    // handleItemStarted on the first notification AFTER the user sends
    // their first message — exactly the moment a turn actually begins,
    // matching CC's behavior. Halo's `ensureSessionWarm` independently
    // surfaces session metadata via `agent:session-info`, so the UI is
    // not deprived of slash-command / model info during warmup.
  }

  private subscribeNotifications(rpc: JsonRpcClient): void {
    const reflect = (method: string) => (params: unknown) => {
      try {
        for (const msg of this.normalizer.handle(method, params)) {
          this.pushNotification(msg)
        }
      } catch (err) {
        console.error(`[Codex][session] normalizer threw on "${method}":`, err)
      }
    }

    rpc.onNotification(ServerNotifications.ThreadStarted, reflect(ServerNotifications.ThreadStarted))
    rpc.onNotification(ServerNotifications.TurnStarted, (params) => {
      // Track current turnId for interrupt routing.
      const tp = params as { turnId?: string; turn?: { id?: string } } | undefined
      this.currentTurnId = tp?.turn?.id ?? tp?.turnId ?? this.currentTurnId
      this.turnActive = true
      reflect(ServerNotifications.TurnStarted)(params)
    })
    rpc.onNotification(ServerNotifications.ItemStarted, reflect(ServerNotifications.ItemStarted))
    rpc.onNotification(ServerNotifications.ItemCompleted, reflect(ServerNotifications.ItemCompleted))
    rpc.onNotification(ServerNotifications.AgentMessageDelta, reflect(ServerNotifications.AgentMessageDelta))
    rpc.onNotification(ServerNotifications.ReasoningTextDelta, reflect(ServerNotifications.ReasoningTextDelta))
    rpc.onNotification(ServerNotifications.ReasoningSummaryTextDelta, reflect(ServerNotifications.ReasoningSummaryTextDelta))
    rpc.onNotification(ServerNotifications.CommandExecutionOutputDelta, reflect(ServerNotifications.CommandExecutionOutputDelta))
    rpc.onNotification(ServerNotifications.ThreadTokenUsageUpdated, reflect(ServerNotifications.ThreadTokenUsageUpdated))
    rpc.onNotification(ServerNotifications.ThreadCompacted, reflect(ServerNotifications.ThreadCompacted))
    rpc.onNotification(ServerNotifications.TurnCompleted, (params) => {
      reflect(ServerNotifications.TurnCompleted)(params)
      this.currentTurnId = null
      this.turnActive = false
      this.steeringDeferred = false
      this.scheduleDispatch()
    })
    rpc.onNotification(ServerNotifications.TurnFailed, (params) => {
      reflect(ServerNotifications.TurnFailed)(params)
      this.currentTurnId = null
      this.turnActive = false
      this.steeringDeferred = false
      this.scheduleDispatch()
    })
    rpc.onNotification(ServerNotifications.Error, reflect(ServerNotifications.Error))
    rpc.onNotification(ServerNotifications.Warning, reflect(ServerNotifications.Warning))
  }

  // --------------------------------------------------------------------------
  // V2SDKSession surface
  // --------------------------------------------------------------------------

  get pid(): number | null {
    return this.connection?.pid ?? null
  }

  send(message: any): void {
    this.enqueue({ input: normalizeMessageInput(message) })
  }

  sendIntoLiveTurn(message: any, options?: SessionLiveInputOptions): boolean {
    if (!this.query.transport.isReady()) return false
    this.enqueue({ input: normalizeMessageInput(message), live: options ?? {} })
    return true
  }

  hasPendingInput(): boolean {
    return !this.closed && (this.dispatching || this.queue.length > 0 || this.queuedTurnStarts > 0)
  }

  /**
   * Live input still queued here (including steering the server refused and
   * deferred) has not been read; a steer the server accepted has. A request in
   * flight is waited out: it either lands or comes back to the queue.
   */
  async withdrawUnreadInput(): Promise<number> {
    const accepted = new Set([...this.queue, ...this.inFlight].filter(item => item.live))
    if (accepted.size === 0) return 0
    this.withdrawals++
    try {
      if (this.dispatching) await new Promise<void>(resolve => this.dispatchWaiters.push(resolve))
      const withdrawn = this.queue.filter(item => accepted.has(item))
      this.queue = this.queue.filter(item => !accepted.has(item))
      for (const item of withdrawn) {
        try {
          item.live?.onWithdrawn?.()
        } catch (err) {
          console.error(`[Codex][session] Withdrawn-input handler failed: thread=${this.threadId}`, err)
        }
      }
      return withdrawn.length
    } finally {
      this.withdrawals--
      if (this.withdrawals === 0 && this.queue.length > 0 && !this.steeringDeferred) this.scheduleDispatch()
    }
  }

  private enqueue(item: QueuedInput): void {
    if (this.closed) throw new Error('Codex session is closed')
    this.queue.push(item)
    this.scheduleDispatch()
  }

  /**
   * One stream() call == one turn, per Halo's session-consumer contract:
   *
   *   "Each stream() call yields events for one CC turn and completes when
   *   CC produces a `result`. The loop then re-enters stream() to wait for
   *   the next turn."   — session-consumer.ts:13-15
   *
   * Halo's `stream-processor.processStream` consumes via `for await`. That
   * loop only exits when this iterator returns. The consumer's outer
   * `while` then emits `agent:complete`, which the renderer reads as
   * "turn finished, stop showing the thinking indicator". If we yield-and-loop forever,
   * processStream never returns, agent:complete never fires, and the UI
   * stays in thinking state forever even though the result event was
   * pushed.
   *
   * We therefore TERMINATE the iterator as soon as we yield a frame whose
   * `type === 'result'`. The notification queue is instance state, so the
   * next `stream()` invocation picks up any leftover frames and waits for
   * new ones; nothing is lost across turns.
   */
  async *stream(): AsyncIterable<any> {
    while (!this.closed || this.notificationQueue.length > 0) {
      if (this.notificationQueue.length === 0) {
        await new Promise<void>((resolve) => {
          this.notificationWaiters.push(resolve)
          if (this.closed) resolve()
        })
        continue
      }
      const next = this.notificationQueue.shift()
      // A terminal notification may beat the steering response. Settle input
      // ownership before consumers decide whether this result is really idle.
      if (next?.type === 'result' && this.dispatching) {
        await new Promise<void>(resolve => this.dispatchWaiters.push(resolve))
      }
      try {
        yield next
      } finally {
        // Ownership transfers only after the consumer has processed init.
        if (next?.type === 'system' && next.subtype === 'init') this.queuedTurnStarts = Math.max(0, this.queuedTurnStarts - 1)
      }
      // Terminal frame closes the per-turn iterator. The consumer's outer
      // loop re-enters stream() to await / drain the next turn.
      if (next && next.type === 'result') return
    }
  }

  async close(): Promise<void> {
    this.closePromise ??= this.disposeResources()
    return this.closePromise
  }

  private async disposeResources(): Promise<void> {
    this.closed = true
    this.abortDisposer?.()
    this.abortDisposer = null

    // Reject any AskUserQuestion bridges waiting on user input.
    for (const id of this.pendingHaloQuestionIds) {
      try { resolveQuestion(id, {}) } catch { /* best-effort */ }
    }
    this.pendingHaloQuestionIds.clear()

    // Drain any in-flight turns.
    this.queue = []

    try { this.serverHandlerDisposer?.() } catch { /* best-effort */ }
    this.serverHandlerDisposer = null

    try { this.rpc?.close('shutdown') } catch { /* best-effort */ }
    this.rpc = null

    try { await this.connection?.stop() } catch { /* best-effort */ }
    this.connection = null

    try { await this.options.mcpBridge?.close() } catch { /* best-effort */ }

    // Wake any pending stream() consumer so they observe end-of-stream.
    this.wakeNotificationWaiters()
  }

  async interrupt(): Promise<void> {
    if (!this.rpc || !this.threadId) return
    if (!this.currentTurnId) return
    try {
      await this.rpc.request(ClientMethods.TurnInterrupt, {
        threadId: this.threadId,
        turnId: this.currentTurnId,
      })
    } catch (err) {
      // The server may already have completed the turn — log and proceed.
      console.warn(`[Codex][session] turn/interrupt failed: ${(err as Error).message}`)
    }
  }

  async setMaxThinkingTokens(maxThinkingTokens: number | null): Promise<void> {
    this.options.threadParams.config = {
      ...(this.options.threadParams.config || {}),
      model_reasoning_effort: maxThinkingTokens === null
        ? resolveCodexReasoningEffort('off')
        : this.options.reasoningEffort,
    }
  }

  async setPermissionMode(mode: 'default' | 'acceptEdits' | 'bypassPermissions' | 'plan'): Promise<void> {
    this.options.threadParams.approvalPolicy = mode === 'bypassPermissions' ? 'never' : 'on-request'
  }

  // --------------------------------------------------------------------------
  // Internals
  // --------------------------------------------------------------------------

  private scheduleDispatch(): void {
    if (this.dispatchScheduled || this.closed) return
    this.dispatchScheduled = true
    queueMicrotask(() => {
      this.dispatchScheduled = false
      void this.dispatchInput()
    })
  }

  private async dispatchInput(): Promise<void> {
    if (this.dispatching || this.withdrawals > 0 || this.closed || !this.rpc || !this.threadId || this.queue.length === 0) return
    if (this.turnActive && (!this.currentTurnId || this.steeringDeferred)) return
    this.dispatching = true
    const batch = this.queue.splice(0)
    this.inFlight = batch
    const input = batch.flatMap(item => item.input)
    const expectedTurnId = this.currentTurnId
    const steering = this.turnActive
    try {
      if (steering) {
        await this.rpc.request(ClientMethods.TurnSteer, {
          threadId: this.threadId, input, expectedTurnId,
        })
      } else {
        this.normalizer.resetTurn()
        this.turnActive = true
        const response = await this.rpc.request<{ turn: { id: string } }>(ClientMethods.TurnStart, {
          threadId: this.threadId, input,
        } satisfies TurnStartParams)
        // Completion may overtake the start response on the same transport.
        if (this.turnActive) this.currentTurnId = response.turn.id
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      if (steering && !this.closed) {
        this.queue.unshift(...batch)
        this.steeringDeferred = this.turnActive && this.currentTurnId === expectedTurnId
        console.warn(`[Codex][session] Steering deferred until turn completion: thread=${this.threadId} turn=${expectedTurnId} messages=${batch.length}; ${reason}`)
      } else {
        this.turnActive = false
        this.currentTurnId = null
        console.error(`[Codex][session] Turn dispatch failed: thread=${this.threadId} messages=${batch.length}; ${reason}`)
        for (const frame of this.normalizer.handle(ServerNotifications.TurnStarted, { threadId: this.threadId, turn: { id: 'failed-dispatch' } })) this.pushNotification(frame)
        this.pushNotification(this.normalizer.createResult(true, reason))
      }
    } finally {
      this.dispatching = false
      this.inFlight = []
      for (const resolve of this.dispatchWaiters.splice(0)) resolve()
      if (this.queue.length > 0 && !this.steeringDeferred) this.scheduleDispatch()
    }
  }

  private pushNotification(msg: any): void {
    if (msg?.type === 'system' && msg.subtype === 'init') this.queuedTurnStarts++
    this.notificationQueue.push(msg)
    this.wakeNotificationWaiters()
  }

  private wakeNotificationWaiters(): void {
    const waiters = this.notificationWaiters.splice(0)
    for (const w of waiters) w()
  }

  private handleConnectionExit(err: Error | undefined): void {
    if (this.closed) return
    // Surface a synthetic terminal error so the consumer's current turn
    // doesn't hang; the session-manager will tear down on the next health
    // poll (transport.isReady → false) and the next user message will
    // create a fresh session.
    if (this.notificationQueue.length === 0 || !this.normalizer.isTerminal()) {
      this.pushNotification(this.normalizer.createResult(true, err?.message || 'Codex app-server exited'))
    }
    this.closed = true
    void this.options.mcpBridge?.close().catch(() => {})
    for (const cb of this.exitListeners) {
      try { cb(err) } catch { /* best-effort */ }
    }
    this.wakeNotificationWaiters()
  }

  // --------------------------------------------------------------------------
  // AskUserQuestion bridge
  // --------------------------------------------------------------------------

  private askQuestion(payload: AskQuestionPayload): Promise<AskQuestionAnswers> {
    if (!this.opts.spaceId || !this.opts.conversationId) {
      // No conversation context — auto-deny by returning empty answers (the
      // server-request handler will translate this to "Cancel" / reject).
      return Promise.resolve({})
    }
    const started = Date.now()
    const id = `codex-ask-${started}-${Math.random().toString(36).slice(2, 8)}`
    const conversationId = this.opts.conversationId
    return new Promise<AskQuestionAnswers>((resolve, reject) => {
      // Register with permission-handler so the existing IPC path
      // (`agent:answer-question` → resolveQuestion) routes user answers back
      // to us. Bypass the strict CC `tool_use` callback flow — we are an
      // independent question source.
      const wrapped = {
        resolve: (answers: Record<string, string>) => {
          this.pendingHaloQuestionIds.delete(id)
          resolve(answers)
        },
        reject: (err: unknown) => {
          this.pendingHaloQuestionIds.delete(id)
          reject(err instanceof Error ? err : new Error(String(err)))
        },
      }
      registerCodexPendingQuestion(id, wrapped)
      this.pendingHaloQuestionIds.add(id)

      emitAgentEvent('agent:ask-question', this.opts.spaceId!, this.opts.conversationId!, {
        id,
        questions: payload.questions,
      })
    }).finally(() => observeSdkWait(conversationId, id, 'elicitation', started))
  }
}

// ============================================================================
// Helpers
// ============================================================================

function normalizeMessageInput(message: any): UserInput[] {
  if (typeof message === 'string') {
    return [{ type: 'text', text: message, text_elements: [] }]
  }
  const content = message?.message?.content ?? message?.content
  if (typeof content === 'string') return [{ type: 'text', text: content, text_elements: [] }]
  if (Array.isArray(content)) {
    const inputs: UserInput[] = []
    const textParts: string[] = []
    for (const block of content) {
      if (block?.type === 'text') textParts.push(block.text || '')
      if (block?.type === 'image' && block.source?.type === 'base64') {
        const path = block.source.path || block.path
        if (path) inputs.push({ type: 'localImage', path })
        else inputs.push({ type: 'image', url: `data:${block.source.media_type};base64,${block.source.data}` })
      }
    }
    if (textParts.length > 0) inputs.unshift({ type: 'text', text: textParts.join('\n\n'), text_elements: [] })
    return inputs.length > 0 ? inputs : [{ type: 'text', text: '', text_elements: [] }]
  }
  return [{ type: 'text', text: typeof message === 'string' ? message : JSON.stringify(message), text_elements: [] }]
}

// ============================================================================
// External pending-question registration
// ============================================================================

/**
 * Map of Codex-issued AskUserQuestion ids → pending resolvers. Separate from
 * `permission-handler.pendingQuestions` because that map is module-private,
 * and our requests aren't gated by a CC `canUseTool` callback.
 *
 * The IPC handler `agent:answer-question` calls `resolveCodexPendingQuestion`
 * (re-exported via permission-handler integration below) when a user submits.
 */
const codexPendingQuestions = new Map<string, {
  resolve: (answers: Record<string, string>) => void
  reject: (err: unknown) => void
}>()

function registerCodexPendingQuestion(
  id: string,
  entry: {
    resolve: (answers: Record<string, string>) => void
    reject: (err: unknown) => void
  },
): void {
  codexPendingQuestions.set(id, entry)
}

/**
 * Try to resolve a Codex-bridged pending question. Returns `true` if a
 * matching question was found and resolved. The IPC layer should call this
 * BEFORE falling back to permission-handler.resolveQuestion so Codex
 * elicitations don't get crossed with CC AskUserQuestion calls.
 */
export function resolveCodexPendingQuestion(id: string, answers: Record<string, string>): boolean {
  const entry = codexPendingQuestions.get(id)
  if (!entry) return false
  codexPendingQuestions.delete(id)
  entry.resolve(answers)
  return true
}

/** Reject all outstanding Codex questions (e.g. on session close). */
export function rejectAllCodexPendingQuestions(reason = 'Session closed'): void {
  for (const [id, entry] of Array.from(codexPendingQuestions.entries())) {
    try { entry.reject(new Error(reason)) } catch { /* ignore */ }
    codexPendingQuestions.delete(id)
  }
}

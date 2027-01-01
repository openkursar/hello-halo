/**
 * pi RPC transport — owns the child process and the wire.
 *
 * pi runs as `pi --mode rpc`, a long-lived child speaking newline-delimited
 * JSON records on stdio: commands carry an optional `id`, a matching
 * `response` reports the command result, and session events stream
 * asynchronously in between. The framing contract is strict: one record per
 * LF, and only LF — Node's `readline` also splits on U+2028/U+2029, which are
 * legal inside JSON strings, so the buffer is split on bytes here.
 *
 * Stdout is reserved for protocol records; pi writes diagnostics to stderr,
 * which this transport never parses as protocol data and reports only as
 * bounded per-stage byte counts, never raw content.
 *
 * Failure contract (a dead child must never hang or crash the main process):
 * - stdin carries an 'error' listener, so a write to a dead child (EPIPE)
 *   rejects pending commands instead of becoming an uncaught exception;
 * - a spawn failure emits 'error' without 'exit', so that path marks the
 *   connection dead itself — isAlive() reads false and close() settles;
 * - close() takes the whole process tree down (group kill on POSIX, taskkill
 *   on Windows), even when the direct child already exited, because pi's
 *   bash/MCP grandchildren outlive a lone child otherwise.
 */

import { spawn, type ChildProcess } from 'child_process'
import { piCommand } from '../resolve'
import { randomUUID } from 'crypto'
import { PiCommandRejectedError, type PiLaunchSpec, type PiPromptDisposition, type PiRpcClient, type PiSessionEvent } from '../types'

/** How long one command may go unanswered before the client fails it. */
const COMMAND_TIMEOUT_MS = 30_000

/** Grace between SIGTERM and SIGKILL when closing the process tree. */
const KILL_GRACE_MS = 3_000

interface PendingCommand {
  resolve: (data: any) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

export interface PiRpcClientParams {
  launch: PiLaunchSpec
}

export function createPiRpcClient({ launch }: PiRpcClientParams): PiRpcClient {
  return new PiRpcConnection(launch)
}

class PiRpcConnection implements PiRpcClient {
  private readonly launch: PiLaunchSpec
  private child: ChildProcess | null = null
  private buffer = ''
  private nextCommandId = 0
  private readonly pending = new Map<string, PendingCommand>()
  private readonly eventHandlers = new Set<(event: PiSessionEvent) => void>()
  private readonly exitHandlers = new Set<(error?: Error) => void>()
  private deliberateClose = false
  private exitNotified = false
  private exitWaiters: Array<() => void> = []
  private exited = false
  /** Set when spawn itself failed — no 'exit' event will ever arrive. */
  private startFailed = false
  private stage: 'starting' | 'ready' | 'closed' = 'starting'
  private stderrBytes = 0
  private readonly stderrStagesReported = new Set<string>()
  private readonly parseStagesReported = new Set<string>()

  constructor(launch: PiLaunchSpec) {
    this.launch = launch
    this.spawnChild()
  }

  get pid(): number | null {
    return this.child?.pid ?? null
  }

  isAlive(): boolean {
    return !this.exitNotified && !this.exited && this.child !== null
  }

  onEvent(handler: (event: PiSessionEvent) => void): () => void {
    this.eventHandlers.add(handler)
    return () => this.eventHandlers.delete(handler)
  }

  onExit(handler: (error?: Error) => void): () => void {
    this.exitHandlers.add(handler)
    return () => this.exitHandlers.delete(handler)
  }

  async getState(): Promise<{ sessionId: string; model?: string; provider?: string; messageCount?: number }> {
    const data = await this.command('get_state', {})
    if (this.stage === 'starting') {
      if (this.launch.bootstrap && (!this.bootstrapped || data?.steeringMode !== 'all')) {
        throw new Error('Pi did not load the Halo session extension and settings')
      }
      this.stage = 'ready'
    }
    return {
      sessionId: String(data?.sessionId ?? ''),
      provider: data?.model?.provider,
      model: typeof data?.model === 'object' && data.model ? String(data.model.id ?? '') : undefined,
      messageCount: typeof data?.messageCount === 'number' ? data.messageCount : undefined,
    }
  }

  async prompt(params: {
    message: string
    images?: unknown[]
    streamingBehavior?: 'steer' | 'followUp'
  }): Promise<{ disposition: PiPromptDisposition }> {
    const command: Record<string, unknown> = { message: params.message }
    if (params.images && params.images.length > 0) command.images = params.images
    if (params.streamingBehavior) command.streamingBehavior = params.streamingBehavior
    const data = await this.command('prompt', command)
    const disposition = String(data?.disposition ?? 'started')
    if (disposition !== 'started' && disposition !== 'queued' && disposition !== 'handled') {
      return { disposition: 'started' }
    }
    return { disposition: disposition as PiPromptDisposition }
  }

  async abort(): Promise<void> {
    await this.command('abort', {})
  }

  async clearQueue(): Promise<{ steering: string[]; followUp: string[] }> {
    const data = await this.command('clear_queue', {})
    return {
      steering: Array.isArray(data?.steering) ? data.steering.map(String) : [],
      followUp: Array.isArray(data?.followUp) ? data.followUp.map(String) : [],
    }
  }

  async setModel(provider: string, modelId: string): Promise<void> {
    await this.command('set_model', { provider, modelId })
  }

  async close(): Promise<void> {
    this.deliberateClose = true
    this.stage = 'closed'
    const child = this.child
    // A dead parent can leave live group children (bash/MCP servers); signal
    // the group even when the direct child has already exited or failed to start.
    if (this.exited || !child || child.exitCode !== null || child.signalCode !== null || this.startFailed) {
      if (child) killProcessTree(child)
      if (!this.exited) {
        this.exited = true
        this.notifyExit()
        for (const waiter of this.exitWaiters.splice(0)) waiter()
      }
      return
    }
    await new Promise<void>((resolve) => {
      this.exitWaiters.push(resolve)
      killProcessTree(child)
    })
  }

  // --------------------------------------------------------------------------
  // Process and wire
  // --------------------------------------------------------------------------

  private spawnChild(): void {
    const { command, args, windowsVerbatimArguments } = piCommand(this.launch.command, this.launch.args)
    // Own process group on POSIX so close() takes pi's bash/MCP grandchildren
    // down with it; Windows has no such groups, so taskkill walks the tree.
    const child = spawn(command, args, {
      cwd: this.launch.cwd,
      env: this.launch.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsVerbatimArguments,
      detached: process.platform !== 'win32',
      // Halo-owned launches never surface a background console on Windows.
      windowsHide: true,
    })
    this.child = child

    // A write to a dead child (EPIPE after an unexpected exit) surfaces as an
    // 'error' on stdin; left unhandled it becomes an uncaught exception in the
    // main process. It is the same liveness signal the exit handler reports.
    child.stdin?.on('error', (error) => {
      this.failAllPending(error)
      this.notifyExit(error)
    })

    child.stdout?.setEncoding('utf-8')
    child.stdout?.on('data', (chunk: string) => {
      this.buffer += chunk
      // Split ONLY on LF; strip a preceding CR. Unicode line/paragraph
      // separators inside JSON strings must never act as boundaries.
      let newlineIndex: number
      while ((newlineIndex = this.buffer.indexOf('\n')) !== -1) {
        let line = this.buffer.slice(0, newlineIndex)
        this.buffer = this.buffer.slice(newlineIndex + 1)
        if (line.endsWith('\r')) line = line.slice(0, -1)
        if (line.trim() === '') continue
        this.handleRecord(line)
      }
    })

    child.stderr?.setEncoding('utf-8')
    child.stderr?.on('data', (chunk: string) => {
      // Never log raw child stderr (may carry prompts, file contents or keys);
      // report bounded byte counts once per lifecycle stage.
      this.stderrBytes += Buffer.byteLength(String(chunk))
      if (!this.stderrStagesReported.has(this.stage)) {
        this.stderrStagesReported.add(this.stage)
        console.warn(`[Pi][transport] child stderr during ${this.stage} (${this.stderrBytes} bytes so far; content omitted)`)
      }
    })

    child.on('error', (error) => {
      // Spawn failure emits 'error' but no 'exit': mark the connection dead so
      // isAlive() reads false and close() settles, fail pending commands, and
      // release anyone waiting on process exit.
      this.startFailed = true
      this.exited = true
      this.failAllPending(error)
      this.notifyExit(error)
      for (const waiter of this.exitWaiters.splice(0)) waiter()
    })

    child.on('exit', (code, signal) => {
      this.exited = true
      if (!this.deliberateClose && code !== 0) {
        this.notifyExit(new Error(`pi exited (code=${code}, signal=${signal ?? 'none'})`))
      } else {
        this.notifyExit()
      }
      this.failAllPending(new Error('pi process exited before answering'))
      for (const waiter of this.exitWaiters.splice(0)) waiter()
    })
  }

  private bootstrapped = false

  private handleRecord(line: string): void {
    let record: Record<string, unknown>
    try {
      record = JSON.parse(line)
    } catch {
      if (!this.parseStagesReported.has(this.stage)) {
        this.parseStagesReported.add(this.stage)
        console.warn(`[Pi][transport] dropping unparseable record during ${this.stage} (${line.length} chars; content omitted)`)
      }
      return
    }

    if (record.type === 'extension_ui_request' && record.method === 'input' && typeof record.id === 'string') {
      const bootstrap = this.launch.bootstrap
      const tools = this.launch.hostTools
      if (tools && bootstrap && this.stage === 'ready' && record.title === `tools:${bootstrap.challenge}` && typeof record.placeholder === 'string') {
        void tools.call(record.placeholder).then(value => {
          if (this.stage === 'ready' && this.isAlive()) {
            this.child?.stdin?.write(JSON.stringify({ type: 'extension_ui_response', id: record.id, value }) + '\n')
          }
        })
        return
      }
      const trusted = bootstrap && this.stage === 'starting' && !this.bootstrapped && record.title === bootstrap.challenge
      if (trusted) this.bootstrapped = true
      else console.warn('[Pi][transport] Rejected unexpected extension input request')
      const response = trusted ? { value: bootstrap.apiKey } : { cancelled: true }
      this.child?.stdin?.write(JSON.stringify({ type: 'extension_ui_response', id: record.id, ...response }) + '\n')
      return
    }

    if (record.type === 'response') {
      const id = typeof record.id === 'string' ? record.id : null
      const entry = id ? this.pending.get(id) : undefined
      if (!entry) return
      this.pending.delete(id!)
      clearTimeout(entry.timer)
      if (record.success === false) {
        entry.reject(new PiCommandRejectedError(String(record.error ?? 'pi command failed')))
      } else {
        entry.resolve(record.data)
      }
      return
    }

    if (typeof record.type === 'string') {
      for (const handler of Array.from(this.eventHandlers)) {
        try {
          handler(record as unknown as PiSessionEvent)
        } catch (error) {
          console.error('[Pi][transport] event handler failed:', error)
        }
      }
    }
  }

  private command(command: string, params: Record<string, unknown>): Promise<any> {
    const child = this.child
    if (!this.isAlive() || !child?.stdin) {
      return Promise.reject(new Error('pi process is not running'))
    }
    const stdin = child.stdin
    const id = `halo-${this.nextCommandId++}-${randomUUID().slice(0, 8)}`
    const record = JSON.stringify({ id, type: command, ...params })

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`pi command "${command}" timed out after ${COMMAND_TIMEOUT_MS / 1000}s`))
      }, COMMAND_TIMEOUT_MS)
      this.pending.set(id, { resolve, reject, timer })

      // One complete record terminated by LF. `write()` queues the record even
      // when it returns false (pipe buffer full); the `drain` listener just
      // keeps the process flowing, the record must never be written twice.
      if (!stdin.write(record + '\n')) stdin.once('drain', () => { /* buffer flushed */ })
    })
  }

  private failAllPending(error: Error): void {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer)
      entry.reject(error)
    }
    this.pending.clear()
  }

  private notifyExit(error?: Error): void {
    if (this.exitNotified) return
    this.exitNotified = true
    for (const handler of Array.from(this.exitHandlers)) {
      try {
        handler(error)
      } catch {
        // Best-effort notification.
      }
    }
  }
}

/**
 * Take the child and its grandchildren down. POSIX children are spawned in
 * their own process group (`detached`), so the group receives the signal;
 * Windows has no process groups for this, so taskkill walks the tree.
 */
function killProcessTree(child: ChildProcess): void {
  if (process.platform === 'win32') {
    const stop = () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    }
    if (!child.pid) return stop()
    try {
      const task = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        windowsHide: true, timeout: KILL_GRACE_MS, stdio: 'ignore',
      })
      task.once('error', stop)
      task.once('close', code => { if (code !== 0) stop() })
    } catch { stop() }
    return
  }
  if (child.pid) {
    try {
      process.kill(-child.pid, 'SIGTERM')
    } catch {
      try { child.kill('SIGTERM') } catch { /* already gone */ }
    }
  }
  setTimeout(() => {
    try {
      if (child.pid) process.kill(-child.pid, 'SIGKILL')
    } catch { /* process group already gone */ }
    try {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    } catch { /* already gone */ }
  }, KILL_GRACE_MS).unref()
}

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
 * which this transport logs and never parses as protocol data.
 */

import { spawn, type ChildProcess } from 'child_process'
import { randomUUID } from 'crypto'
import type { PiLaunchSpec, PiPromptDisposition, PiRpcClient, PiSessionEvent } from '../types'

/** How long one command may go unanswered before the client fails it. */
const COMMAND_TIMEOUT_MS = 30_000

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

  constructor(launch: PiLaunchSpec) {
    this.launch = launch
    this.spawnChild()
  }

  get pid(): number | null {
    return this.child?.pid ?? null
  }

  isAlive(): boolean {
    return !this.exited && this.child !== null
  }

  onEvent(handler: (event: PiSessionEvent) => void): () => void {
    this.eventHandlers.add(handler)
    return () => this.eventHandlers.delete(handler)
  }

  onExit(handler: (error?: Error) => void): () => void {
    this.exitHandlers.add(handler)
    return () => this.exitHandlers.delete(handler)
  }

  async getState(): Promise<{ sessionId: string; model?: string }> {
    const data = await this.command('get_state', {})
    return {
      sessionId: String(data?.sessionId ?? ''),
      model: typeof data?.model === 'object' && data.model ? String(data.model.id ?? '') : undefined,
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
    if (this.exited) return
    this.deliberateClose = true
    const child = this.child
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      this.exited = true
      this.notifyExit()
      for (const waiter of this.exitWaiters.splice(0)) waiter()
      return
    }
    child.kill('SIGTERM')
    // Windows has no SIGTERM; give the child a moment, then force it.
    setTimeout(() => {
      if (!this.exited) {
        try { child.kill('SIGKILL') } catch { /* already gone */ }
      }
    }, 3_000).unref()
    await new Promise<void>((resolve) => {
      this.exitWaiters.push(resolve)
    })
  }

  // --------------------------------------------------------------------------
  // Process and wire
  // --------------------------------------------------------------------------

  private spawnChild(): void {
    const child = spawn(this.launch.command, this.launch.args, {
      cwd: this.launch.cwd,
      env: this.launch.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      // Halo-owned launches never surface a background console on Windows.
      windowsHide: true,
    })
    this.child = child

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
      // Diagnostics, not protocol data — log without parsing.
      console.error(`[Pi][child stderr] ${chunk.trimEnd()}`)
    })

    child.on('error', (error) => {
      this.failAllPending(error)
      this.notifyExit(error)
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

  private handleRecord(line: string): void {
    let record: Record<string, unknown>
    try {
      record = JSON.parse(line)
    } catch {
      console.warn('[Pi][transport] dropping unparseable record:', line.slice(0, 200))
      return
    }

    if (record.type === 'response') {
      const id = typeof record.id === 'string' ? record.id : null
      const entry = id ? this.pending.get(id) : undefined
      if (!entry) return
      this.pending.delete(id!)
      clearTimeout(entry.timer)
      if (record.success === false) {
        entry.reject(new Error(String(record.error ?? 'pi command failed')))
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
    if (this.exited || !child?.stdin) {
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

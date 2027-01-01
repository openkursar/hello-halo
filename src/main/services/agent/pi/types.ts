/**
 * Shared types for the pi agent engine adapter.
 *
 * pi (https://pi.dev) runs as a child process and speaks newline-delimited
 * JSON records over stdio in RPC mode: commands carry an optional `id`, a
 * matching `response` reports the command result, and session events stream
 * asynchronously in between (see pi docs `rpc.md` / `json.md`). This file
 * holds the seam between the two halves of the adapter: the transport owns
 * the process and the wire, the normalizer owns the translation into Halo's
 * per-turn frame contract (see `services/agent/DESIGN.md` §2). Neither half
 * imports the other's internals.
 */

import type { EngineCapabilities } from '../capabilities'

/** How the pi child process is started. */
export interface PiLaunchSpec {
  command: string
  args: string[]
  /** Full child environment. Callers own credential policy; never inherited blindly. */
  env: Record<string, string>
  cwd: string
}

/** Only an explicit negative RPC response proves the command was refused. */
export class PiCommandRejectedError extends Error {}

/** Disposition of an accepted input, straight from the pi `prompt` response. */
export type PiPromptDisposition = 'started' | 'queued' | 'handled'

/** A session event record as emitted by pi RPC mode (subset pi may send). */
export interface PiSessionEvent {
  type: string
  [key: string]: unknown
}

/**
 * The wire client the session adapter consumes. One instance owns one pi
 * child process; `close()` is the only way to abandon the process, `abort()`
 * is the protocol's cancel.
 */
export interface PiRpcClient {
  /** Current session id, from `get_state`. Available once the process answered. */
  getState(): Promise<{
    sessionId: string
    model?: string
    provider?: string
    messageCount?: number
    steeringMode?: 'all' | 'one-at-a-time'
  }>
  /** Override steering queue delivery mode for this session. */
  setSteeringMode?(mode: 'all' | 'one-at-a-time'): Promise<void>
  /**
   * Send a user prompt. `streamingBehavior` selects pi's steer (delivered
   * before the next model call of the running turn) or follow-up (delivered
   * when the agent stops) queue; absent starts a run on an idle session.
   */
  prompt(params: {
    message: string
    images?: unknown[]
    streamingBehavior?: 'steer' | 'followUp'
  }): Promise<{ disposition: PiPromptDisposition }>
  /** Abort the current operation; resolves once the session is idle again. */
  abort(): Promise<void>
  /** Remove queued steering/follow-up input, returning the removed text. */
  clearQueue(): Promise<{ steering: string[]; followUp: string[] }>
  setModel(provider: string, modelId: string): Promise<void>
  /** Returns an unsubscribe function. */
  onEvent(handler: (event: PiSessionEvent) => void): () => void
  /** Fires only when the child dies without `close()` asking it to. Returns an unsubscribe function. */
  onExit(handler: (error?: Error) => void): () => void
  /** False once the child is gone. Only ever goes true→false. */
  isAlive(): boolean
  /** Resolves once the child has actually exited. Idempotent. */
  close(): Promise<void>
  /** The child's process id while it runs. */
  readonly pid?: number | null
}

/** Halo-facing SDK module contract, same surface `resolved-sdk.ts` expects. */
export interface PiSdkModule {
  tool: (...args: any[]) => any
  createSdkMcpServer: (options: any) => any
  createSession: (options: Record<string, any>) => Promise<any>
  query: (params: any) => AsyncIterable<any>
  close?: () => Promise<void>
  capabilities: EngineCapabilities
}

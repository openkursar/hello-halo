/**
 * pi engine facade implementing Halo's SDK module contract.
 *
 * `resolved-sdk.ts` calls this factory during `initSdk()`. The session adapter
 * owns the pi child process, so the factory itself starts nothing — a process
 * is spawned on the first `createSession()`.
 *
 * This is the one place that composes both halves of the adapter: it registers
 * the transport's client factory into the session half's `setPiClientFactory()`
 * seam, and it runs the `resolvePiOptions()` step that turns Halo's SDK options
 * into a launch spec. Neither half reads ambient state on its own.
 */

import { PiSession, setPiClientFactory } from './session-adapter'
import { tool, createSdkMcpServer } from '../mcp/sdk-server'
import { PI_CAPABILITIES } from './capabilities'
import { resolvePiOptions } from './options'
import { createPiRpcClient } from './transport'
import { rmSync } from 'fs'
import path from 'path'
import type { PiSdkModule } from './types'

setPiClientFactory((launch) => createPiRpcClient({ launch }))

export function createPiSdkModule(): PiSdkModule {
  return {
    tool,
    createSdkMcpServer,
    capabilities: PI_CAPABILITIES,
    async createSession(options: Record<string, any>) {
      return createSession(options)
    },
    query(params: any) {
      return queryPi(params)
    },
  }
}

/**
 * Resolve, then hand the session everything it owns for the rest of its life.
 *
 * Every resolved launch field has to appear in the folded options — the
 * adapter rebuilds its launch from these values, so one left out is one the
 * child never receives, and it silently keeps its own default instead.
 */
async function createSession(options: Record<string, any>): Promise<PiSession> {
  const resolved = await resolvePiOptions(options)
  try {
    return await PiSession.create({
      ...options,
      command: resolved.launch.command,
      args: resolved.launch.args,
      env: resolved.launch.env,
      cwd: resolved.launch.cwd,
      model: resolved.model,
      provider: resolved.provider,
      systemPromptFile: resolved.systemPromptFile,
    })
  } catch (err) {
    // The session owns the file once created; on failure only this scope can.
    resolved.systemPromptFile && rmSync(path.dirname(resolved.systemPromptFile), { recursive: true, force: true })
    throw err
  }
}

async function* queryPi(params: any): AsyncGenerator<any> {
  const session = await createSession(params?.options || {})
  try {
    session.send(params?.prompt || 'hi')
    yield* session.stream()
  } finally {
    await session.close()
  }
}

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
import type { PiSdkModule } from './types'

setPiClientFactory((launch) => createPiRpcClient({ launch }))

export function createPiSdkModule(): PiSdkModule {
  const controllers = new Set<AbortController>()
  const sessions = new Set<PiSession>()
  const pending = new Set<Promise<PiSession>>()
  let closing: Promise<void> | undefined

  const create = (options: Record<string, any>): Promise<PiSession> => {
    if (closing) return Promise.reject(new Error('Pi runtime is closing'))
    const controller = new AbortController()
    const parent = options.abortController?.signal as AbortSignal | undefined
    const abort = () => controller.abort(parent?.reason)
    if (parent?.aborted) abort()
    else parent?.addEventListener('abort', abort, { once: true })
    controllers.add(controller)
    const release = () => { controllers.delete(controller); parent?.removeEventListener('abort', abort) }
    const creating = createSession({ ...options, abortController: controller }).then(async session => {
      if (controller.signal.aborted) {
        await session.close()
        controller.signal.throwIfAborted()
      }
      sessions.add(session)
      const close = session.close.bind(session)
      session.close = () => close().finally(() => { sessions.delete(session); release() })
      return session
    }).catch(error => { release(); throw error }).finally(() => { pending.delete(creating) })
    pending.add(creating)
    return creating
  }

  return {
    tool,
    createSdkMcpServer,
    capabilities: PI_CAPABILITIES,
    createSession: create,
    async *query(params: any) {
      const session = await create(params?.options ?? {})
      try {
        session.send(params?.prompt || 'hi')
        yield* session.stream()
      } finally { await session.close() }
    },
    close() {
      closing ??= (async () => {
        for (const controller of controllers) controller.abort()
        await Promise.allSettled([...pending, ...[...sessions].map(session => session.close())])
      })()
      return closing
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
      sessionDir: resolved.sessionDir,
    })
  } catch (err) {
    // A synchronous factory failure leaves the directory with the caller.
    rmSync(resolved.sessionDir, { recursive: true, force: true })
    throw err
  }
}

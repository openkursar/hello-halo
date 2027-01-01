/**
 * Pi module facade: cancellation from `query()` reaches a child whose prompt
 * was acknowledged but which never settles, without sending another frame.
 */

import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PiSessionEvent } from '../../../../../src/main/services/agent/pi/types'

const mocks = vi.hoisted(() => ({
  resolvePiOptions: vi.fn(),
  createPiRpcClient: vi.fn(),
}))

vi.mock('../../../../../src/main/services/agent/pi/options', () => ({
  resolvePiOptions: (options: Record<string, any>) => mocks.resolvePiOptions(options),
}))

vi.mock('../../../../../src/main/services/agent/pi/transport', () => ({
  createPiRpcClient: (options: Record<string, any>) => mocks.createPiRpcClient(options),
}))

const { createPiSdkModule } = await import('../../../../../src/main/services/agent/pi/module')

function fakeClient() {
  const handlers = new Set<(event: PiSessionEvent) => void>()
  const client = {
    closed: false,
    getState: vi.fn().mockResolvedValue({ sessionId: 'pi-1', provider: 'halo-loopback', model: 'test-model' }),
    prompt: vi.fn(async () => {
      for (const handler of handlers) handler({ type: 'agent_start' })
      return { disposition: 'started' as const }
    }),
    abort: vi.fn().mockResolvedValue(undefined),
    clearQueue: vi.fn().mockResolvedValue({ steering: [], followUp: [] }),
    setModel: vi.fn().mockResolvedValue(undefined),
    onEvent: (handler: (event: PiSessionEvent) => void) => { handlers.add(handler); return () => handlers.delete(handler) },
    onExit: () => () => {},
    isAlive: () => !client.closed,
    close: vi.fn(async () => { client.closed = true; handlers.clear() }),
    pid: 4242,
  }
  return client
}

describe('PiSdkModule — query cancellation', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'pi-module-test-'))
    mocks.resolvePiOptions.mockReset().mockResolvedValue({
      launch: { command: '/fake/pi', args: ['--mode', 'rpc'], env: {}, cwd: root },
      model: 'test-model',
      provider: 'halo-loopback',
      sessionDir: root,
    })
    mocks.createPiRpcClient.mockReset()
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('aborts an acknowledged prompt with no settlement and releases the child without another frame', async () => {
    const client = fakeClient()
    mocks.createPiRpcClient.mockReturnValue(client)
    const module = createPiSdkModule()
    const abortController = new AbortController()

    const consuming = (async () => {
      for await (const _msg of module.query({ prompt: 'consolidate', options: { cwd: root, abortController } })) {
        // Pi never settles; cancellation must end the iterator on its own.
      }
    })()

    await vi.waitFor(() => expect(client.prompt).toHaveBeenCalledTimes(1))
    abortController.abort()

    await Promise.race([
      consuming,
      new Promise((_, reject) => setTimeout(() => reject(new Error('query did not unblock on abort')), 2000)),
    ])
    expect(client.closed).toBe(true)
    expect(client.abort).not.toHaveBeenCalled()
    await module.close?.()
  })

  it('refuses an already-aborted session creation without spawning a child', async () => {
    const client = fakeClient()
    mocks.createPiRpcClient.mockReturnValue(client)
    const module = createPiSdkModule()
    const abortController = new AbortController()
    abortController.abort()

    await expect(module.createSession({ cwd: root, abortController })).rejects.toBeTruthy()
    expect(mocks.createPiRpcClient).not.toHaveBeenCalled()
    expect(client.closed).toBe(false)
    await module.close?.()
  })
})

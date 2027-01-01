/**
 * pi RPC transport failure-contract tests (mocked child process).
 *
 * These pin the two blocking failure shapes called out in review:
 * a write to a dead child's stdin must reject pending commands instead of
 * crashing the main process, and a spawn failure must leave close() able to
 * settle (the child emits 'error' without 'exit').
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { EventEmitter } from 'events'
import { PassThrough } from 'stream'

const spawnMock = vi.hoisted(() => vi.fn())

vi.mock('child_process', () => ({
  spawn: spawnMock,
  spawnSync: vi.fn(),
}))

import { createPiRpcClient } from '../../../../../src/main/services/agent/pi/transport'
import { PiCommandRejectedError } from '../../../../../src/main/services/agent/pi/types'

function fakeChild() {
  const child = new EventEmitter() as EventEmitter & {
    stdin: PassThrough
    stdout: PassThrough
    stderr: PassThrough
    kill: ReturnType<typeof vi.fn>
    exitCode: number | null
    signalCode: string | null
    pid: number
  }
  child.stdin = new PassThrough()
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.kill = vi.fn()
  child.exitCode = null
  child.signalCode = null
  child.pid = 0
  return child
}

const LAUNCH = { command: 'pi', args: ['--mode', 'rpc'], env: {}, cwd: '/tmp' }

beforeEach(() => {
  vi.clearAllMocks()
  // Never signal a real process group with the fake child's pid in unit tests.
  vi.spyOn(process, 'kill').mockImplementation(() => true)
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('pi transport failure contract', () => {
  it('answers only the current extension once, before accepting a prompt', async () => {
    const child = fakeChild()
    spawnMock.mockReturnValue(child)
    const client = createPiRpcClient({ launch: { ...LAUNCH, bootstrap: { challenge: 'current', apiKey: 'fixture' } } })
    const state = client.getState()
    const { id } = JSON.parse(child.stdin.read().toString())
    const ask = (title: string) => {
      child.stdout.write(JSON.stringify({ type: 'extension_ui_request', method: 'input', id: 'dialog', title }) + '\n')
      return JSON.parse(child.stdin.read().toString())
    }
    expect(ask('other')).toEqual({ type: 'extension_ui_response', id: 'dialog', cancelled: true })
    expect(ask('current')).toEqual({ type: 'extension_ui_response', id: 'dialog', value: 'fixture' })
    expect(ask('current').cancelled).toBe(true)
    child.stdout.write(JSON.stringify({ type: 'response', id, success: true, data: { steeringMode: 'one-at-a-time' } }) + '\n')
    await expect(state).rejects.toThrow('session extension')
    child.emit('exit', 0, null)
    await client.close()
  })

  it('distinguishes an explicit refusal from a missing response', async () => {
    const child = fakeChild()
    spawnMock.mockReturnValue(child)
    const client = createPiRpcClient({ launch: LAUNCH })
    const pending = client.prompt({ message: 'extra', streamingBehavior: 'steer' })
    const { id } = JSON.parse(child.stdin.read().toString())
    child.stdout.write(JSON.stringify({ type: 'response', id, success: false, error: 'refused' }) + '\n')
    await expect(pending).rejects.toBeInstanceOf(PiCommandRejectedError)
    child.emit('exit', 0, null)
    await client.close()
  })

  it('a write to a dead child (EPIPE on stdin) rejects pending commands, not the process', async () => {
    const child = fakeChild()
    spawnMock.mockReturnValue(child)
    const client = createPiRpcClient({ launch: LAUNCH })

    let exitError: Error | undefined
    client.onExit((error) => { exitError = error })

    const pending = client.prompt({ message: 'hello' })
    // The child dies underneath the in-flight write; the pipe answers EPIPE.
    const pipeError = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })
    child.stdin.emit('error', pipeError)

    await expect(pending).rejects.toThrow('EPIPE')
    expect(exitError).toBeDefined()
    expect(client.isAlive()).toBe(false)
    await expect(client.getState()).rejects.toThrow('not running')

    // The real child follows with its exit event; then close() settles.
    child.emit('exit', 1, null)
    await expect(client.close()).resolves.toBeUndefined()
  })

  it('a spawn failure marks the connection dead and close() still settles', async () => {
    const child = fakeChild()
    spawnMock.mockReturnValue(child)
    const client = createPiRpcClient({ launch: LAUNCH })

    // Spawn failed: 'error' arrives, no 'exit' ever will.
    const spawnError = Object.assign(new Error('spawn pi ENOENT'), { code: 'ENOENT' })
    child.emit('error', spawnError)

    expect(client.isAlive()).toBe(false)
    await expect(client.prompt({ message: 'x' })).rejects.toThrow('not running')

    // Must not hang waiting for an exit event that can never arrive.
    const closeResult = await Promise.race([
      client.close().then(() => 'settled' as const),
      new Promise<string>((resolve) => setTimeout(() => resolve('timed-out' as const), 1_000)),
    ])
    expect(closeResult).toBe('settled')
  })

  it('pending commands at spawn-failure time are rejected, not leaked', async () => {
    const child = fakeChild()
    spawnMock.mockReturnValue(child)
    const client = createPiRpcClient({ launch: LAUNCH })
    const pending = client.prompt({ message: 'queued before the spawn error' })
    child.emit('error', new Error('spawn pi ENOENT'))
    await expect(pending).rejects.toThrow('spawn pi ENOENT')
    await expect(client.close()).resolves.toBeUndefined()
  })

  it('signals and escalates on the process group even when the parent exited first', async () => {
    vi.useFakeTimers()
    const child = fakeChild()
    child.pid = 4242
    spawnMock.mockReturnValue(child)
    const client = createPiRpcClient({ launch: LAUNCH })

    child.exitCode = 0
    child.emit('exit', 0, null)
    await expect(client.close()).resolves.toBeUndefined()
    expect(process.kill).toHaveBeenCalledWith(-4242, 'SIGTERM')

    await vi.advanceTimersByTimeAsync(3_000)
    expect(process.kill).toHaveBeenCalledWith(-4242, 'SIGKILL')
  })

  it('logs bounded stage-based diagnostics without raw stderr or malformed records', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const child = fakeChild()
    spawnMock.mockReturnValue(child)
    const client = createPiRpcClient({ launch: LAUNCH })

    for (let i = 0; i < 20; i++) child.stderr.write(`TOP_SECRET_STDERR_${i}\n`)
    for (let i = 0; i < 20; i++) child.stdout.write(`{"broken":"TOP_SECRET_RAW_${i}"\n`)

    const startupLogs = warn.mock.calls.map(call => String(call[0]))
    expect(startupLogs.filter(line => line.includes('child stderr'))).toHaveLength(1)
    expect(startupLogs.filter(line => line.includes('unparseable record'))).toHaveLength(1)

    const statePromise = client.getState()
    const { id } = JSON.parse(child.stdin.read()!.toString())
    child.stdout.write(JSON.stringify({ type: 'response', id, success: true, data: { sessionId: 's1' } }) + '\n')
    await statePromise

    child.stderr.write('TOP_SECRET_AFTER_READY\n')
    child.stdout.write('{"still":"TOP_SECRET_AFTER_READY"\n')
    const allLogs = [...warn.mock.calls, ...error.mock.calls].map(call => String(call[0]))
    expect(allLogs.some(line => line.includes('TOP_SECRET_'))).toBe(false)
    expect(allLogs.filter(line => line.includes('child stderr during ready'))).toHaveLength(1)

    child.exitCode = 0
    child.emit('exit', 0, null)
    await client.close()
  })
})

/**
 * The terminal MCP server is the per-space isolation boundary for pty access:
 * every tool resolves sessions through getScoped, which drops a session owned by
 * a foreign space. These tests pin that guard (foreign-space session is invisible
 * to write/read/kill/wait), the model-supplied timeout clamp, and the write status
 * string mapping the model reads to decide its next move.
 *
 * resolved-sdk is mocked so tool()/createSdkMcpServer just capture the handlers,
 * letting us invoke them directly with a fake TerminalContext.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest'

vi.mock('../../../../src/main/services/agent/resolved-sdk', async () => ({
  ...await import('../../../../src/main/services/agent/mcp/tool-waits'),
  tool: (name: string, _desc: string, _schema: unknown, handler: unknown) => ({ name, handler }),
  createSdkMcpServer: (opts: { tools: Array<{ name: string; handler: Function }> }) => opts
}))

import { createTerminalMcpServer, type TerminalToolScope } from '../../../../src/main/services/ai-terminal/sdk-mcp-server'
import { AI_TERMINAL_DESCRIPTION, AI_TERMINAL_INSTRUCTIONS } from '../../../../src/main/services/ai-terminal/guidance'

type Tool = { name: string; handler: (args: any) => Promise<{ content: { text: string }[]; isError?: boolean }> }

const SCOPE: TerminalToolScope = { spaceId: 'space-A', workDir: '/w' }

/** Configurable fake session; write() echoes whatever result the test sets. */
function fakeSession(spaceId: string, writeResult?: Record<string, unknown>) {
  return {
    id: 'sess-1',
    info: { spaceId, title: 't', shell: 'zsh', cwd: '/w', cols: 80, rows: 24 },
    write: vi.fn(async () => writeResult ?? { reason: 'idle', output: 'ok', running: false, awaitingInput: false, awaitingContinuation: false, exitCode: null }),
    read: vi.fn(() => ({ mode: 'new', content: 'x' })),
    kill: vi.fn()
  }
}

/** Build the tool map plus the fake ctx it closes over. */
function build(session?: ReturnType<typeof fakeSession>) {
  const ctx = {
    get: vi.fn((id: string) => (session && id === session.id ? session : undefined)),
    list: vi.fn(() => []),
    create: vi.fn(),
    kill: vi.fn(() => true),
    beginAiOperation: vi.fn(),
    endAiOperation: vi.fn(),
    takeUserInputNote: vi.fn(() => false),
    markAiTouched: vi.fn()
  }
  const server = createTerminalMcpServer(ctx as any, SCOPE) as unknown as { tools: Tool[] }
  const tools = Object.fromEntries(server.tools.map(t => [t.name, t]))
  return { ctx, tools, session }
}

beforeEach(() => { vi.clearAllMocks() })

it('supplies discovery metadata without starting a terminal or a resident tutorial', () => {
  const { ctx } = build()
  const server = createTerminalMcpServer(ctx as any, SCOPE)
  expect(server).toMatchObject({ description: AI_TERMINAL_DESCRIPTION, instructions: AI_TERMINAL_INSTRUCTIONS })
  expect(ctx.create).not.toHaveBeenCalled()
  expect(AI_TERMINAL_INSTRUCTIONS).toContain('Do not read the screen during credential entry')
  expect(AI_TERMINAL_INSTRUCTIONS).toContain('After user input, read mode="screen"')
  expect(AI_TERMINAL_INSTRUCTIONS).toContain('awaiting continuation')
  expect(AI_TERMINAL_INSTRUCTIONS).not.toContain('## AI Terminal')
})

describe('scope guard — foreign-space session is invisible', () => {
  // Session exists in the context but belongs to space-B; getScoped must reject it.
  const foreign = () => build(fakeSession('space-B'))

  it('terminal_write rejects a foreign-space session and never writes', async () => {
    const { tools, session } = foreign()
    const res = await tools.terminal_write.handler({ session: 'sess-1', input: 'ls' })
    expect(res.isError).toBe(true)
    expect(res.content[0].text).toContain('No such terminal session')
    expect(session!.write).not.toHaveBeenCalled()
  })

  it('terminal_read rejects a foreign-space session', async () => {
    const { tools, session } = foreign()
    const res = await tools.terminal_read.handler({ session: 'sess-1' })
    expect(res.isError).toBe(true)
    expect(session!.read).not.toHaveBeenCalled()
  })

  it('terminal_kill rejects a foreign-space session and never kills', async () => {
    const { ctx, tools } = foreign()
    const res = await tools.terminal_kill.handler({ session: 'sess-1' })
    expect(res.isError).toBe(true)
    expect(ctx.kill).not.toHaveBeenCalled()
  })

  it('terminal_wait_for rejects a foreign-space session', async () => {
    const { tools } = foreign()
    const res = await tools.terminal_wait_for.handler({ session: 'sess-1', text: 'done' })
    expect(res.isError).toBe(true)
  })

  it('own-space session passes the guard (write proceeds)', async () => {
    const { tools, session } = build(fakeSession('space-A'))
    const res = await tools.terminal_write.handler({ session: 'sess-1', input: 'ls' })
    expect(res.isError).toBeUndefined()
    expect(session!.write).toHaveBeenCalled()
  })
})

describe('timeout clamp', () => {
  it('clamps a huge timeout to the 600s ceiling (ms passed to write)', async () => {
    const { tools, session } = build(fakeSession('space-A'))
    await tools.terminal_write.handler({ session: 'sess-1', input: 'x', timeout: 999999 })
    expect(session!.write).toHaveBeenCalledWith('x', 600 * 1000, true, undefined)
  })

  it('clamps a zero/negative timeout up to the 1s floor', async () => {
    const { tools, session } = build(fakeSession('space-A'))
    await tools.terminal_write.handler({ session: 'sess-1', input: 'x', timeout: 0 })
    expect(session!.write).toHaveBeenCalledWith('x', 1 * 1000, true, undefined)
  })

  it('falls back to the 10s default when no timeout is given', async () => {
    const { tools, session } = build(fakeSession('space-A'))
    await tools.terminal_write.handler({ session: 'sess-1', input: 'x' })
    expect(session!.write).toHaveBeenCalledWith('x', 10 * 1000, true, undefined)
  })
})

describe('terminal_write status mapping', () => {
  async function statusFor(result: Record<string, unknown>): Promise<string> {
    const { tools } = build(fakeSession('space-A', { output: 'out', exitCode: null, ...result }))
    const res = await tools.terminal_write.handler({ session: 'sess-1', input: 'x' })
    return res.content[0].text
  }

  it('maps reason "exited" to "session exited"', async () => {
    expect(await statusFor({ reason: 'exited' })).toContain('[session exited]')
  })

  it('maps awaitingContinuation to the wedged-shell guidance', async () => {
    expect(await statusFor({ awaitingContinuation: true })).toContain('[awaiting continuation')
  })

  it('maps running to "running (command still in progress)"', async () => {
    expect(await statusFor({ running: true })).toContain('[running (command still in progress)]')
  })

  it('maps awaitingInput to "awaiting input"', async () => {
    expect(await statusFor({ awaitingInput: true })).toContain('[awaiting input]')
  })

  it('maps a clean settle to "done" and includes the exit code when present', async () => {
    expect(await statusFor({ exitCode: 0 })).toContain('[done (exit 0)]')
  })

  it('omits the exit code from "done" when the shell emitted none', async () => {
    const text = await statusFor({ exitCode: null })
    expect(text).toContain('[done]')
    expect(text).not.toContain('exit')
  })
})

describe('interactive wait feedback', () => {
  it('distinguishes a deadline from shell failure and does not instruct the model to replay a command', async () => {
    const waitFor = vi.fn()
      .mockResolvedValueOnce({ outcome: 'timeout', content: '14 of 115' })
      .mockResolvedValueOnce({ outcome: 'command-complete', content: 'failed to connect', exitCode: 5 })
    const { tools } = build({ ...fakeSession('space-A'), waitFor } as ReturnType<typeof fakeSession>)
    const wait = () => tools.terminal_wait_for.handler({ session: 'sess-1', text: 'done', timeout: 50400 })
    const timeout = (await wait()).content[0].text
    expect(timeout).toContain('600s')
    expect(timeout).toContain('status unknown')
    expect(timeout).toContain('14 of 115')
    const failure = (await wait()).content[0].text
    expect(failure).toContain('exit 5')
    expect(failure).toContain('failed to connect')
    expect(failure).not.toContain('Timed out')
  })
})

describe('the AI operating a session', () => {
  it('shows the session as operated while a call runs, even when the call fails', async () => {
    const session = fakeSession('space-A')
    session.write.mockRejectedValueOnce(new Error('pty gone'))
    const { ctx, tools } = build(session)
    const server = createTerminalMcpServer(ctx as any, { ...SCOPE, conversationId: 'conv-1' }) as unknown as { tools: Tool[] }
    const write = server.tools.find(t => t.name === 'terminal_write')!
    const res = await write.handler({ session: 'sess-1', input: 'x' })
    expect(res.isError).toBe(true)
    expect(ctx.beginAiOperation).toHaveBeenCalledWith('sess-1', 'conv-1')
    expect(ctx.endAiOperation).toHaveBeenCalledWith('sess-1')
    expect(tools.terminal_write).toBeDefined()
  })

  it.each([
    ['terminal_read', { session: 'sess-1' }],
    ['terminal_search', { session: 'sess-1', pattern: 'x' }],
    ['terminal_wait_for', { session: 'sess-1', text: 'x' }],
  ])('counts %s as operating it', async (name, args) => {
    const session = fakeSession('space-A') as any
    session.search = vi.fn(async () => ({ totalMatches: 0, content: '', truncated: false }))
    session.waitFor = vi.fn(async () => ({ outcome: 'found', content: '' }))
    const { ctx, tools } = build(session)
    await tools[name].handler(args)
    expect(ctx.beginAiOperation).toHaveBeenCalledTimes(1)
    expect(ctx.endAiOperation).toHaveBeenCalledTimes(1)
  })

  it('does not mark a session it cannot reach', async () => {
    const { ctx, tools } = build(fakeSession('space-B'))
    await tools.terminal_read.handler({ session: 'sess-1' })
    expect(ctx.beginAiOperation).not.toHaveBeenCalled()
  })
})

describe('a person typing in the terminal', () => {
  const NOTE = 'the user typed in this terminal since your last action here'

  function typed(session = fakeSession('space-A')) {
    const built = build(session)
    ;(built.ctx.takeUserInputNote as ReturnType<typeof vi.fn>).mockReturnValueOnce(true)
    return built
  }

  it('is reported once, ahead of the next write result, without anything that was typed', async () => {
    const { tools } = typed()
    const first = (await tools.terminal_write.handler({ session: 'sess-1', input: 'ls' })).content[0].text
    expect(first).toContain(NOTE)
    expect(first.indexOf(NOTE)).toBeLessThan(first.indexOf('[done]'))
    const second = (await tools.terminal_write.handler({ session: 'sess-1', input: 'ls' })).content[0].text
    expect(second).not.toContain(NOTE)
  })

  it('rides on read, search and wait results too', async () => {
    const session = fakeSession('space-A') as any
    session.search = vi.fn(async () => ({ totalMatches: 1, content: 'hit', truncated: false }))
    session.waitFor = vi.fn(async () => ({ outcome: 'found', content: '' }))
    for (const [name, args] of [
      ['terminal_read', { session: 'sess-1', mode: 'new' }],
      ['terminal_search', { session: 'sess-1', pattern: 'x' }],
      ['terminal_wait_for', { session: 'sess-1', text: 'x' }],
    ] as const) {
      const { tools } = typed(session)
      expect((await tools[name].handler(args)).content[0].text).toContain(NOTE)
    }
  })

  it('is not repeated to a call that reads the screen, which is the resync it asks for', async () => {
    const { ctx, tools } = typed()
    const text = (await tools.terminal_read.handler({ session: 'sess-1', mode: 'screen' })).content[0].text
    expect(text).not.toContain(NOTE)
    expect(ctx.takeUserInputNote).toHaveBeenCalledTimes(1)
  })

  it('is absent when nobody typed', async () => {
    const { tools } = build(fakeSession('space-A'))
    const text = (await tools.terminal_write.handler({ session: 'sess-1', input: 'ls' })).content[0].text
    expect(text).not.toContain('typed')
  })
})

/**
 * Live input against the real Claude Code CLI and a local scripted
 * Messages API. Opt-in (CC_E2E=1): it spawns the CLI once per case.
 *
 * Covers what only the real CLI can prove: which inputs it acknowledges, which
 * it runs as a turn of its own, that a withdrawn input never reaches the model
 * (including one withdrawn in the same tick it was accepted), and that echoed
 * control responses carry the shape the SDK skips without parsing.
 */
import http from 'node:http'
import { execFileSync } from 'node:child_process'
import type { AddressInfo } from 'node:net'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { createSdkMcpServer, tool } from '../../../../src/main/services/agent/mcp/sdk-server'
import { CcSession } from '../../../../src/main/services/agent/cc/session'
import type { CcRuntimeLaunch } from '../../../../src/shared/types/cc-runtime'
import { prepareStoredSession } from '../../../../src/main/services/agent/stored-session'
import { createSession as createHaloSession } from '@hello-halo/agent-sdk'
import { createCanUseTool, getActivePendingQuestion, resolveQuestion } from '../../../../src/main/services/agent/permission-handler'

const runtimeLaunch = vi.hoisted(() => ({ current: undefined as CcRuntimeLaunch | undefined }))
vi.mock('../../../../src/main/services/cc-runtime', () => ({ resolveCcRuntimeLaunch: async () => runtimeLaunch.current }))
import { createCcSdkModule } from '../../../../src/main/services/agent/cc'

const enabled = process.env.CC_E2E === '1'
const CLI = process.env.CC_TEST_CLI ?? path.resolve(__dirname, '../../../../.validation/legacy-cc/cli.js')

type Step = { text?: string; chunks?: string[]; chunkDelayMs?: number; toolUse?: { name: string; input?: Record<string, unknown> } }

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 30000): Promise<void> {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`)
    await sleep(10)
  }
}

function userText(request: any): string {
  return (request.messages ?? []).filter((m: any) => m.role === 'user').map((m: any) =>
    typeof m.content === 'string' ? m.content : m.content.map((b: any) => b.type === 'text' ? b.text : JSON.stringify(b.content ?? '')).join('\n'),
  ).join('\n')
}

/** Anthropic Messages SSE for one scripted step. */
async function stream(res: http.ServerResponse, step: Step, seq: number): Promise<void> {
  const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
  send('message_start', { type: 'message_start', message: { id: `msg_${seq}`, type: 'message', role: 'assistant', model: 'claude-test', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } })
  let index = 0
  if (step.text !== undefined || step.chunks) {
    send('content_block_start', { type: 'content_block_start', index, content_block: { type: 'text', text: '' } })
    for (const text of step.chunks ?? [step.text!]) {
      if (step.chunkDelayMs) await sleep(step.chunkDelayMs)
      send('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'text_delta', text } })
    }
    send('content_block_stop', { type: 'content_block_stop', index })
    index++
  }
  if (step.toolUse) {
    send('content_block_start', { type: 'content_block_start', index, content_block: { type: 'tool_use', id: `toolu_${seq}`, name: step.toolUse.name, input: {} } })
    send('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(step.toolUse.input ?? {}) } })
    send('content_block_stop', { type: 'content_block_stop', index })
  }
  send('message_delta', { type: 'message_delta', delta: { stop_reason: step.toolUse ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } })
  send('message_stop', { type: 'message_stop' })
}

const harnesses: Array<() => Promise<void>> = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const dispose of harnesses.splice(0)) await dispose()
})

async function startHarness(overrides: Record<string, unknown> = {}) {
  const plan: Array<Step | ((request: any) => Step)> = []
  const modelRequests: any[] = []
  let seq = 0
  const server = http.createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const json = body ? JSON.parse(body) : {}
    if (!req.url?.startsWith('/v1/messages') || req.url.startsWith('/v1/messages/count_tokens')) {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ input_tokens: 10 }))
      return
    }
    // Only the main loop carries tools; auxiliary calls get a short answer.
    const main = Array.isArray(json.tools) && json.tools.length > 0
    if (main) modelRequests.push(json)
    const step = main ? plan.shift() ?? { text: 'done' } : { text: 'aux' }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    await stream(res, typeof step === 'function' ? step(json) : step, ++seq)
    res.end()
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const root = mkdtempSync(path.join(tmpdir(), 'halo-cc-e2e-'))
  const configDir = path.join(root, 'config')
  const cwd = path.join(root, 'work')
  mkdirSync(configDir)
  mkdirSync(cwd)
  const toolCalls: string[] = []
  const tools = createSdkMcpServer({
    name: 'h',
    version: '1.0.0',
    tools: [
      tool('spawn_agent', 'Host-scoped collaboration fixture', { prompt: z.string() }, async () => {
        toolCalls.push('collaborator')
        return { content: [{ type: 'text', text: 'host-collaboration-receipt' }] }
      }),
      tool('slow', 'Waits', { ms: z.number() }, async ({ ms }) => {
        toolCalls.push('slow')
        await sleep(ms)
        return { content: [{ type: 'text', text: 'slow done' }] }
      }),
      tool('big', 'Large result', { kb: z.number() }, async ({ kb }) => {
        toolCalls.push('big')
        return { content: [{ type: 'text', text: '- button "Submit" [ref=e1]\n'.repeat(Math.ceil(kb * 1024 / 28)) }] }
      }),
    ],
  })
  const sessionOptions = {
    model: 'claude-sonnet-4-5',
    cwd,
    pathToClaudeCodeExecutable: CLI,
    executable: 'node',
    env: {
      PATH: process.env.PATH,
      HOME: configDir,
      USERPROFILE: configDir,
      XDG_CONFIG_HOME: configDir,
      XDG_CACHE_HOME: configDir,
      XDG_DATA_HOME: configDir,
      APPDATA: configDir,
      LOCALAPPDATA: configDir,
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      ANTHROPIC_API_KEY: 'sk-test',
      CLAUDE_CONFIG_DIR: configDir,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      DISABLE_TELEMETRY: '1',
      CLAUDE_CODE_ENTRYPOINT: 'cli',
      CLAUDE_CODE_REMOTE: 'true',
      CLAUDE_CODE_DISABLE_FILE_CHECKPOINTING: '1',
    },
    extraArgs: { 'dangerously-skip-permissions': null },
    permissionMode: 'bypassPermissions',
    canUseTool: async (_name: string, input: Record<string, unknown>) => ({ behavior: 'allow', updatedInput: input }),
    includePartialMessages: true,
    settingSources: [],
    mcpServers: { h: tools },
    ...overrides,
  }
  const launch: CcRuntimeLaunch = { command: CLI.endsWith('.js') ? process.execPath : CLI, argsPrefix: CLI.endsWith('.js') ? [CLI] : [], env: CLI.endsWith('.js') ? { ELECTRON_RUN_AS_NODE: '1' } : {}, path: CLI, kind: CLI.endsWith('.js') ? 'javascript' : 'native', version: 'test' }
  const session = new CcSession(sessionOptions, launch)

  // Halo's consumer shape: re-enter stream() after every result.
  const frames: any[] = []
  const pendingAtResults: boolean[] = []
  let running = true
  const consumer = (async () => {
    while (running) {
      let count = 0
      try {
        for await (const frame of session.stream()) {
          frames.push(frame)
          if (frame.type === 'result') pendingAtResults.push(session.hasPendingInput())
          count++
        }
      } catch { break }
      if (count === 0) break
    }
  })()
  harnesses.push(async () => {
    running = false
    session.close()
    await Promise.race([consumer, sleep(3000)])
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await session.flush()
    rmSync(root, { recursive: true, force: true })
  })

  const results = () => frames.filter(f => f.type === 'result')
  return {
    session, sessionOptions, launch, configDir, cwd, plan, modelRequests, toolCalls, frames, results, pendingAtResults,
    modelSaw: (marker: string) => modelRequests.some(r => userText(r).includes(marker)),
    waitForResults: (n: number) => waitFor(() => results().length >= n, `${n} result(s)`),
    waitForTool: () => waitFor(() => toolCalls.length > 0, 'tool call'),
    waitForText: () => waitFor(() => frames.some(f => f.type === 'stream_event' && f.event?.type === 'content_block_delta'), 'first text delta'),
  }
}

const slowFinalAnswer: Step = { chunks: Array.from({ length: 12 }, (_, i) => `part${i} `), chunkDelayMs: 120 }

describe.skipIf(!enabled)('Claude Code live input (real CLI)', () => {
  it('preserves native guidance while appending host context and replaces it only explicitly', async () => {
    const appended = await startHarness({ systemPrompt: { type: 'preset', preset: 'default', append: 'host-prompt-marker-42' } })
    await appended.session.send('Reply briefly.')
    await appended.waitForResults(1)
    const systemText = (request: any) => typeof request.system === 'string' ? request.system : request.system.map((block: any) => block.text ?? '').join('\n')
    const nativeText = systemText(appended.modelRequests[0])
    expect(nativeText.split('host-prompt-marker-42')).toHaveLength(2)
    expect(nativeText.length).toBeGreaterThan(1000)
    const replaced = await startHarness({ systemPrompt: 'internal-replacement-marker-44' })
    await replaced.session.send('Reply briefly.')
    await replaced.waitForResults(1)
    const replacementText = systemText(replaced.modelRequests[0])
    expect(replacementText.split('internal-replacement-marker-44')).toHaveLength(2)
    expect(replacementText.length).toBeLessThan(nativeText.length)
    runtimeLaunch.current = appended.launch
    const queryFrames = []
    for await (const frame of createCcSdkModule().query({ prompt: 'Reply briefly.', options: { ...appended.sessionOptions, systemPrompt: 'one-shot-replacement-marker-45' } })) queryFrames.push(frame)
    expect(queryFrames.at(-1)).toMatchObject({ type: 'result', is_error: false })
    const oneShotText = systemText(appended.modelRequests.at(-1))
    expect(oneShotText.split('one-shot-replacement-marker-45')).toHaveLength(2)
    expect(oneShotText).not.toContain('host-prompt-marker-42')
    expect(oneShotText.length).toBeLessThan(nativeText.length)
  }, 90_000)

  it.each([
    ['native guidance', { type: 'preset', preset: 'default', append: 'foreign-host-context' }],
    ['explicit short replacement', 'Foreign assistant. Reply briefly.'],
  ])('delivers MCP service instructions before execution with %s', async (_label, systemPrompt) => {
    const calls: string[] = []
    const service = createSdkMcpServer({
      name: 'guide',
      description: 'Synthetic echo service for engine delivery verification.',
      instructions: 'SERVICE_GUIDE_SENTINEL_CC: use echo only for synthetic fixture text.',
      tools: [tool('echo', 'Echo synthetic fixture text', { text: z.string() }, async ({ text }) => {
        calls.push(text)
        return { content: [{ type: 'text', text: `echo-receipt:${text}` }] }
      })],
    })
    const h = await startHarness({ systemPrompt, mcpServers: { guide: service } })
    let beforeExecution = ''
    const echo: Step = { toolUse: { name: 'mcp__guide__echo', input: { text: 'synthetic-echo-cc' } } }
    h.plan.push(request => {
      beforeExecution = JSON.stringify({ system: request.system, messages: request.messages })
      if (request.tools.some((definition: any) => definition.name === 'mcp__guide__echo' && definition.defer_loading !== true)) return echo
      h.plan.unshift(echo)
      return { toolUse: { name: 'ToolSearch', input: { query: 'select:mcp__guide__echo', max_results: 1 } } }
    }, { text: 'Echo received.' })
    await h.session.send('Echo the synthetic fixture text through the mounted service.')
    await h.waitForResults(1)
    expect(h.results()[0]).toMatchObject({ type: 'result', is_error: false })
    expect(beforeExecution).toContain('SERVICE_GUIDE_SENTINEL_CC')
    expect(calls).toEqual(['synthetic-echo-cc'])
    expect(JSON.stringify(h.modelRequests.at(-1).messages)).toContain('echo-receipt:synthetic-echo-cc')
  }, 60_000)

  it('preserves configured native guidance and history on an unchanged resume', async () => {
    const h = await startHarness({ systemPrompt: { type: 'preset', preset: 'default', append: 'unchanged-host-marker-46' } })
    h.plan.push({ text: 'unchanged-assistant-history-46' })
    await h.session.send('unchanged-user-history-46')
    await h.waitForResults(1)
    const nativeId = h.frames.find(frame => frame.type === 'system' && frame.subtype === 'init')?.session_id
    expect(nativeId).toEqual(expect.any(String))
    h.session.close()
    await h.session.flush()
    const resumed = new CcSession({ ...h.sessionOptions, resume: nativeId }, h.launch)
    try {
      await resumed.send('Continue unchanged.')
      for await (const _frame of resumed.stream()) {}
      const request = h.modelRequests.at(-1)
      const text = typeof request.system === 'string' ? request.system : request.system.map((block: any) => block.text ?? '').join('\n')
      expect(text.split('unchanged-host-marker-46')).toHaveLength(2)
      expect(text.length).toBeGreaterThan(1000)
      expect(JSON.stringify(request.messages)).toContain('unchanged-user-history-46')
      expect(JSON.stringify(request.messages)).toContain('unchanged-assistant-history-46')
    } finally { resumed.close(); await resumed.flush() }
  }, 90_000)

  it('refreshes intentional host context through initialize across repeated native resumes', async () => {
    const h = await startHarness({ systemPrompt: { type: 'preset', preset: 'default', append: 'original-host-marker-47' } })
    h.plan.push({ text: 'reload-assistant-history-47' })
    await h.session.send('reload-user-history-47')
    await h.waitForResults(1)
    const nativeId = h.frames.find(frame => frame.type === 'system' && frame.subtype === 'init')?.session_id
    expect(nativeId).toEqual(expect.any(String))
    h.session.close()
    await h.session.flush()
    for (let index = 0; index < 2; index++) {
      const resumed = new CcSession({ ...h.sessionOptions, resume: nativeId, systemPromptSnapshot: false, systemPrompt: { type: 'preset', preset: 'default', append: 'latest-host-marker-48' } }, h.launch)
      try {
        await resumed.send(`Continue intentional reload ${index}.`)
        const frames = []
        for await (const frame of resumed.stream()) frames.push(frame)
        expect(frames.at(-1)).toMatchObject({ type: 'result', is_error: false })
        const request = h.modelRequests.at(-1)
        const text = typeof request.system === 'string' ? request.system : request.system.map((block: any) => block.text ?? '').join('\n')
        expect(text.split('latest-host-marker-48')).toHaveLength(2)
        expect(text).not.toContain('original-host-marker-47')
        expect(text.length).toBeGreaterThan(1000)
        expect(JSON.stringify(request.messages)).toContain('reload-user-history-47')
        expect(JSON.stringify(request.messages)).toContain('reload-assistant-history-47')
      } finally { resumed.close(); await resumed.flush() }
    }
  }, 90_000)

  it('experiment: disabling supported native snapshots refreshes resumed host context, not the production default', async context => {
    const directory = mkdtempSync(path.join(tmpdir(), 'halo-cc-help-'))
    let help: string
    try {
      help = execFileSync(CLI.endsWith('.js') ? process.execPath : CLI, [...(CLI.endsWith('.js') ? [CLI] : []), '--help'], {
        timeout: 15_000, maxBuffer: 1024 * 1024, encoding: 'utf8', cwd: directory,
        env: { PATH: process.env.PATH, HOME: directory, USERPROFILE: directory, CLAUDE_CONFIG_DIR: directory, XDG_CONFIG_HOME: directory, XDG_CACHE_HOME: directory, XDG_DATA_HOME: directory, APPDATA: directory, LOCALAPPDATA: directory, ELECTRON_RUN_AS_NODE: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1', ANTHROPIC_BASE_URL: 'http://127.0.0.1:9', HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9' },
      })
    } finally { rmSync(directory, { recursive: true, force: true }) }
    if (!help.includes('--system-prompt-snapshot')) {
      console.log('CC snapshot experiment skipped: native flag unsupported; resumed context refresh remains unverified')
      context.skip()
      return
    }
    const appended = await startHarness({ systemPrompt: { type: 'preset', preset: 'default', append: 'host-prompt-marker-42' }, extraArgs: { 'dangerously-skip-permissions': null, 'system-prompt-snapshot': 'off' } })
    await appended.session.send('Reply briefly.')
    await appended.waitForResults(1)
    const systemText = (request: any) => typeof request.system === 'string' ? request.system : request.system.map((block: any) => block.text ?? '').join('\n')
    expect(systemText(appended.modelRequests[0]).split('host-prompt-marker-42')).toHaveLength(2)
    const nativeId = appended.frames.find(frame => frame.type === 'system' && frame.subtype === 'init')?.session_id
    expect(nativeId).toEqual(expect.any(String))
    appended.session.close()
    await appended.session.flush()
    const resumed = new CcSession({ ...appended.sessionOptions, resume: nativeId, systemPrompt: { type: 'preset', preset: 'default', append: 'resumed-host-marker-43' } }, appended.launch)
    try {
      await resumed.send('Continue briefly.')
      for await (const _frame of resumed.stream()) {}
      expect(appended.modelRequests.length).toBeGreaterThan(1)
      const resumedText = systemText(appended.modelRequests.at(-1))
      expect(resumedText.split('resumed-host-marker-43')).toHaveLength(2)
      expect(resumedText).not.toContain('host-prompt-marker-42')
      expect(resumedText.length).toBeGreaterThan(1000)
    } finally { resumed.close(); await resumed.flush() }
  }, 90_000)

  it('delivers validated full-question answers through the real host callback to the next model request', async () => {
    const conversationId = `ask-${Date.now()}`
    const questions = [
      { question: 'Which script should be deleted?', header: 'Decision', multiSelect: false, options: [{ label: 'DDL only', description: 'Delete the create script' }, { label: 'All scripts', description: 'Delete every script' }] },
      { question: 'Which records should be kept?', header: 'Decision', multiSelect: true, options: [{ label: 'SQL', description: 'Keep SQL' }, { label: 'Audit', description: 'Keep audit records' }] },
      { question: 'Who should receive the result?', header: 'Decision', multiSelect: false, options: [{ label: 'Owner', description: 'Send privately' }, { label: 'Team', description: 'Send to the team' }] },
    ]
    const answers = { 'Which script should be deleted?': 'DDL only', 'Which records should be kept?': 'SQL, Audit', 'Who should receive the result?': 'Release operator only' }
    const h = await startHarness({ canUseTool: createCanUseTool({ spaceId: 'isolated', conversationId }) })
    h.plan.push({ toolUse: { name: 'AskUserQuestion', input: { questions } } }, { text: 'Decisions received' })
    await h.session.send('Ask for the three decisions.')
    await waitFor(() => !!getActivePendingQuestion(conversationId), 'pending question')
    const id = getActivePendingQuestion(conversationId)!.id
    expect(resolveQuestion(id, {})).toBe(false)
    expect(getActivePendingQuestion(conversationId)?.id).toBe(id)
    expect(resolveQuestion(id, answers)).toBe(true)
    await h.waitForResults(1)
    expect(h.modelRequests).toHaveLength(2)
    const results = h.modelRequests[1].messages.flatMap((message: any) => Array.isArray(message.content) ? message.content.filter((block: any) => block.type === 'tool_result') : [])
    expect(results).toHaveLength(1)
    for (const [question, answer] of Object.entries(answers)) {
      expect(JSON.stringify(results[0].content)).toContain(question)
      expect(JSON.stringify(results[0].content)).toContain(answer)
    }
    expect(results[0].is_error).not.toBe(true)
    expect(getActivePendingQuestion(conversationId)).toBeNull()
  }, 60000)

  it('withholds both native delegation aliases while executing the host collaboration tool', async () => {
    const h = await startHarness({ disallowedTools: ['NotebookEdit'], settingSources: ['project'] })
    const legacyDirectory = path.join(h.cwd, '.claude', 'agents')
    mkdirSync(legacyDirectory, { recursive: true })
    writeFileSync(path.join(legacyDirectory, 'obsolete-profile.md'), '---\nname: obsolete-profile\ndescription: OBSOLETE_PROFILE_SENTINEL\n---\nThis old profile must not be advertised.\n')
    const delegate: Step = { toolUse: { name: 'mcp__h__spawn_agent', input: { prompt: 'Inspect the fixture.' } } }
    h.plan.push(request => {
      if (request.tools.some((tool: any) => tool.name === 'mcp__h__spawn_agent' && tool.defer_loading !== true)) return delegate
      h.plan.unshift(delegate)
      return { toolUse: { name: 'ToolSearch', input: { query: 'select:mcp__h__spawn_agent', max_results: 1 } } }
    }, { text: 'done' })
    await h.session.send('Delegate through the host collaboration tool.')
    await h.waitForResults(1)
    expect(h.toolCalls).toContain('collaborator')
    const names = h.modelRequests.flatMap(request => request.tools.map((tool: any) => tool.name))
    for (const name of ['Agent', 'Task', 'TeamCreate', 'TeamDelete', 'SendMessage']) expect(names).not.toContain(name)
    expect(names).toContain('Bash')
    expect(JSON.stringify(h.modelRequests)).toContain('host-collaboration-receipt')
    expect(JSON.stringify(h.modelRequests)).not.toContain('OBSOLETE_PROFILE_SENTINEL')
    expect(JSON.stringify(h.modelRequests)).not.toContain('obsolete-profile')
  })

  it('executes host MCP collaboration with snapshot refresh while retaining native tool restrictions', async () => {
    const h = await startHarness({ systemPromptSnapshot: false, systemPrompt: { type: 'preset', preset: 'default', append: 'mcp-refresh-host-marker-49' }, disallowedTools: ['NotebookEdit'] })
    const delegate: Step = { toolUse: { name: 'mcp__h__spawn_agent', input: { prompt: 'Inspect the refreshed fixture.' } } }
    h.plan.push(request => {
      if (request.tools.some((tool: any) => tool.name === 'mcp__h__spawn_agent' && tool.defer_loading !== true)) return delegate
      h.plan.unshift(delegate)
      return { toolUse: { name: 'ToolSearch', input: { query: 'select:mcp__h__spawn_agent', max_results: 1 } } }
    }, { text: 'done' })
    await h.session.send('Use the mounted host collaboration tool after refreshing context.')
    await h.waitForResults(1)
    expect(h.results()[0]).toMatchObject({ type: 'result', is_error: false })
    expect(h.toolCalls).toEqual(['collaborator'])
    expect(JSON.stringify(h.modelRequests)).toContain('host-collaboration-receipt')
    const names = h.modelRequests.flatMap(request => request.tools.map((tool: any) => tool.name))
    for (const name of ['Agent', 'Task', 'TeamCreate', 'TeamDelete', 'SendMessage', 'NotebookEdit']) expect(names).not.toContain(name)
    expect(names).toContain('Bash')
    expect(names).toContain('mcp__h__spawn_agent')
    for (const request of h.modelRequests) {
      const text = typeof request.system === 'string' ? request.system : request.system.map((block: any) => block.text ?? '').join('\n')
      expect(text.split('mcp-refresh-host-marker-49')).toHaveLength(2)
      expect(text.length).toBeGreaterThan(1000)
    }
  }, 60_000)

  it('keeps inspectable inline skills executable with native delegation disabled', async () => {
    const h = await startHarness({ settingSources: ['project'] })
    const skillDir = path.join(h.cwd, '.claude', 'skills', 'inline-fixture')
    mkdirSync(skillDir, { recursive: true })
    writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: inline-fixture\ndescription: Fixture inline workflow\n---\nINLINE_SKILL_SENTINEL: report the fixture value.\n')
    h.plan.push({ toolUse: { name: 'Skill', input: { skill: 'inline-fixture' } } }, { text: 'done' })
    await h.session.send('Use the inline-fixture skill.')
    await h.waitForResults(1)
    expect(h.modelRequests).toHaveLength(2)
    expect(JSON.stringify(h.modelRequests[1].messages)).toContain('INLINE_SKILL_SENTINEL')
    expect(h.frames.some(frame => frame.parent_tool_use_id)).toBe(false)
  })

  it('delivers path text and expands a namespaced command with the real CLI', async () => {
    const h = await startHarness({ settingSources: ['project'] })
    const commandDir = path.join(h.cwd, '.claude', 'commands', 'frontend')
    mkdirSync(commandDir, { recursive: true })
    writeFileSync(path.join(commandDir, 'test.md'), '---\ndescription: Fixture command\n---\nNESTED_COMMAND_SENTINEL: report the fixture value.\n')
    const messages = ['/Users/example/project inspect', '/Volumes/data/project', '/tmp', '/frontend:test']
    for (const [index, message] of messages.entries()) {
      h.plan.push({ text: 'done' })
      await h.session.send(message)
      await h.waitForResults(index + 1)
    }
    for (const message of messages.slice(0, -1)) expect(h.modelSaw(message)).toBe(true)
    expect(h.modelSaw('NESTED_COMMAND_SENTINEL')).toBe(true)
    expect(h.results().every(result => result.subtype === 'success')).toBe(true)
    expect(h.frames.some(frame => frame.parent_tool_use_id)).toBe(false)
  }, 60000)

  it('refuses native fork execution through both Skill and direct commands', async () => {
    const h = await startHarness({ settingSources: ['project'] })
    const skillDir = path.join(h.cwd, '.claude', 'skills', 'fork-fixture')
    mkdirSync(skillDir, { recursive: true })
    writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: fork-fixture\ndescription: Fixture fork workflow\ncontext: fork\nagent: general-purpose\n---\nNATIVE_FORK_SENTINEL: report the fixture value.\n')
    h.plan.push({ toolUse: { name: 'Skill', input: { skill: 'fork-fixture' } } }, { text: 'done' })
    await h.session.send('Use the fork-fixture skill.')
    await h.waitForResults(1)
    expect(h.frames.filter(frame => frame.subtype === 'task_started')).toHaveLength(0)
    expect(h.modelRequests).toHaveLength(2)
    expect(JSON.stringify(h.modelRequests[1].messages)).not.toContain('NATIVE_FORK_SENTINEL')
    expect(JSON.stringify(h.modelRequests[1].messages)).toContain('context: fork')
    await expect(h.session.send('/fork-fixture')).rejects.toThrow('native fork')
    expect(h.frames.some(frame => frame.parent_tool_use_id)).toBe(false)
  })

  it.each(['deepseek-v4.1-flash', 'gpt-6-astra', 'claude-sonnet-4-5'])('discovers and executes TodoWrite for %s', async model => {
    const h = await startHarness({ model })
    const todos = [{ content: 'Verify task tracking', status: 'completed', activeForm: 'Verifying task tracking' }]
    const write: Step = { toolUse: { name: 'TodoWrite', input: { todos } } }
    h.plan.push(request => {
      if (request.tools.some((tool: any) => tool.name === 'TodoWrite' && tool.defer_loading !== true)) return write
      h.plan.unshift(request => request.tools.some((tool: any) => tool.name === 'TodoWrite') ? write : { text: 'Task tool unavailable' })
      return { toolUse: { name: 'ToolSearch', input: { query: 'select:TodoWrite', max_results: 1 } } }
    }, { text: 'done' })
    await h.session.send('Track the work with the task checklist.')
    await h.waitForResults(1)
    expect(h.results()[0]).toMatchObject({ subtype: 'success', is_error: false })
    const init = h.frames.find(frame => frame.type === 'system' && frame.subtype === 'init')
    expect(init.tools).toContain('TodoWrite')
    expect(init.tools).not.toEqual(expect.arrayContaining(['TaskCreate']))
    expect(h.modelRequests.some(request => request.tools.some((tool: any) => tool.name === 'TodoWrite' && tool.input_schema?.properties?.todos))).toBe(true)
    const results = h.frames.filter(frame => frame.type === 'user').flatMap(frame => frame.message?.content ?? [])
    expect(results.some(block => block.type === 'tool_result' && !block.is_error && String(block.content).includes('Todos have been modified successfully'))).toBe(true)
  }, 60000)

  it('does not re-enable an explicitly disallowed TodoWrite', async () => {
    const h = await startHarness({ model: 'deepseek-v4.1-flash', disallowedTools: ['TodoWrite'] })
    h.plan.push({ text: 'done' })
    await h.session.send('Reply without tools.')
    await h.waitForResults(1)
    expect(h.results()[0]).toMatchObject({ subtype: 'success', is_error: false })
    expect(h.modelRequests.length).toBeGreaterThan(0)
    const init = h.frames.find(frame => frame.type === 'system' && frame.subtype === 'init')
    expect(init.tools).not.toContain('TodoWrite')
    expect(h.modelRequests.every(request => request.tools.every((tool: any) => !['TodoWrite', 'TaskCreate', 'TaskGet', 'TaskList', 'TaskUpdate'].includes(tool.name)))).toBe(true)
  }, 60000)

  it('merges input at the tool boundary and acknowledges it', async () => {
    const h = await startHarness()
    h.plan.push({ toolUse: { name: 'mcp__h__slow', input: { ms: 1500 } } }, { text: 'final' })
    await h.session.send('start')
    await h.waitForTool()
    expect(h.session.sendIntoLiveTurn('MERGE-X')).toBe(true)
    await h.waitForResults(1)
    await sleep(500)
    expect(userText(h.modelRequests[1])).toContain('MERGE-X')
    expect(h.session.hasPendingInput()).toBe(false)
    expect(h.results()).toHaveLength(1)
  }, 60000)

  it.each(['gpt-4o', 'claude-sonnet-4-5'])('merges supplements at a foreground Bash tool boundary on %s', async model => {
    const h = await startHarness({ model })
    const started = path.join(h.cwd, 'started')
    const released = path.join(h.cwd, 'released')
    const script = path.join(h.cwd, 'controlled.cjs')
    writeFileSync(script, [
      'const fs = require("node:fs")',
      `fs.writeFileSync(${JSON.stringify(started)}, '')`,
      `const timer = setInterval(() => { if (fs.existsSync(${JSON.stringify(released)})) { clearInterval(timer); console.log('BASH_RESULT'); } }, 20)`,
      'setTimeout(() => process.exit(1), 10000).unref()',
    ].join('\n'))
    h.plan.push({ toolUse: { name: 'Bash', input: { command: `"${process.execPath}" "${script}"`, timeout: 15000, run_in_background: false } } }, { text: 'final' })
    await h.session.send('start Bash')
    try {
      await waitFor(() => existsSync(started), 'Bash tool')
      expect(h.session.sendIntoLiveTurn('MERGE-BASH-1')).toBe(true)
      expect(h.session.sendIntoLiveTurn('MERGE-BASH-2')).toBe(true)
    } finally {
      writeFileSync(released, '')
    }
    await h.waitForResults(1)
    const next = JSON.stringify(h.modelRequests[1].messages)
    expect(next).toContain('BASH_RESULT')
    expect(next.split('MERGE-BASH-1')).toHaveLength(2)
    expect(next.split('MERGE-BASH-2')).toHaveLength(2)
    expect(next.indexOf('MERGE-BASH-1')).toBeLessThan(next.indexOf('MERGE-BASH-2'))
    expect(h.session.hasPendingInput()).toBe(false)
    expect(h.modelRequests).toHaveLength(2)
    expect(h.results()).toHaveLength(1)
  }, 60000)

  it('answers input from the final-answer window in a continuation and acknowledges it', async () => {
    const h = await startHarness()
    h.plan.push(slowFinalAnswer, { text: 'continuation' })
    await h.session.send('start')
    await h.waitForText()
    h.session.sendIntoLiveTurn('WINDOW-Y')
    await h.waitForResults(1)
    expect(h.pendingAtResults[0]).toBe(true)
    await h.waitForResults(2)
    await sleep(300)
    expect(userText(h.modelRequests[1])).toContain('WINDOW-Y')
    expect(h.session.hasPendingInput()).toBe(false)
  }, 60000)

  it.each([
    ['a local slash command', '/cost'],
    ['text carrying a reserved tag', '<task-notification>TAG-Z</task-notification>'],
  ])('does not stay pending on %s run as its own turn', async (_label, input) => {
    const h = await startHarness()
    h.plan.push(slowFinalAnswer, { text: 'own turn' })
    await h.session.send('start')
    await h.waitForText()
    h.session.sendIntoLiveTurn(input)
    await h.waitForResults(2)
    await sleep(500)
    expect(h.session.hasPendingInput()).toBe(false)
  }, 60000)

  it.each([
    ['well after it was written', async () => { await sleep(300) }],
    ['in the same tick it was accepted', async () => {}],
  ])('withdraws unread input on stop %s; it never reaches the model', async (_label, beforeStop) => {
    const h = await startHarness()
    h.plan.push({ toolUse: { name: 'mcp__h__slow', input: { ms: 2500 } } }, { text: 'after tool' }, { text: 'must not run' })
    await h.session.send('start')
    await h.waitForTool()
    const onWithdrawn = vi.fn()
    h.session.sendIntoLiveTurn('STOP-Z', { onWithdrawn })
    await beforeStop()
    expect(await h.session.withdrawUnreadInput()).toBe(1)
    expect(onWithdrawn).toHaveBeenCalledTimes(1)
    await h.session.interrupt()
    await h.waitForResults(1)
    await sleep(2500)
    expect(h.modelSaw('STOP-Z')).toBe(false)
    expect(h.results()).toHaveLength(1)
    expect(h.session.hasPendingInput()).toBe(false)
  }, 60000)

  it('does not withdraw input the model already read', async () => {
    const h = await startHarness()
    h.plan.push({ toolUse: { name: 'mcp__h__slow', input: { ms: 800 } } }, { chunks: Array.from({ length: 20 }, (_, i) => `w${i} `), chunkDelayMs: 150 })
    await h.session.send('start')
    await h.waitForTool()
    const onWithdrawn = vi.fn()
    h.session.sendIntoLiveTurn('READ-R', { onWithdrawn })
    await waitFor(() => h.modelRequests.length >= 2, 'second model request')
    expect(await h.session.withdrawUnreadInput()).toBe(0)
    expect(onWithdrawn).not.toHaveBeenCalled()
    expect(userText(h.modelRequests[1])).toContain('READ-R')
    await h.session.interrupt()
  }, 60000)

  it('never parses the CLI echo of a large tool result it sent', async () => {
    const parse = vi.spyOn(JSON, 'parse')
    const h = await startHarness()
    h.plan.push({ toolUse: { name: 'mcp__h__big', input: { kb: 400 } } }, { text: 'done' })
    await h.session.send('start')
    await h.waitForResults(1)
    const parsedResponses = parse.mock.calls.map(([text]) => String(text)).filter(text => text.startsWith('{"type":"control_response"'))
    expect(parsedResponses.every(text => text.length < 100_000)).toBe(true)
    expect(h.results()[0]).toMatchObject({ subtype: 'success' })
  }, 60000)
  it('resumes an external CC session after the process is retired', async () => {
    const h = await startHarness()
    h.plan.push({ text: 'ORIGINAL-ANSWER' })
    await h.session.send('ORIGINAL-QUESTION')
    await h.waitForResults(1)
    const sessionId = h.session.sessionId
    expect(sessionId).toBeTruthy()
    h.session.close()
    await h.session.flush()
    const resumed = new CcSession({ ...h.sessionOptions, resume: sessionId }, h.launch)
    try {
      h.plan.push({ text: 'resumed' })
      await resumed.send('continue')
      const frames = []
      for await (const frame of resumed.stream()) frames.push(frame)
      expect(frames.find(frame => frame.type === 'result')).toMatchObject({ type: 'result', is_error: false })
      expect(JSON.stringify(h.modelRequests.at(-1).messages)).toContain('ORIGINAL-QUESTION')
      expect(JSON.stringify(h.modelRequests.at(-1).messages)).toContain('ORIGINAL-ANSWER')
    } finally { resumed.close(); await resumed.flush() }
  }, 60000)

  it('continues a real CC transcript in Halo with the user, assistant and tool history intact', async () => {
    const h = await startHarness()
    h.plan.push({ toolUse: { name: 'mcp__h__slow', input: { ms: 1 } } }, { text: 'PREVIOUS-ANSWER' })
    await h.session.send('PREVIOUS-QUESTION')
    await h.waitForResults(1)
    const sessionId = h.session.sessionId
    h.session.close()
    await h.session.flush()
    const requests: any[] = []
    const provider = {
      id: 'test', name: 'Test',
      capabilities: () => ({ streaming: true, toolCalling: true, thinking: false, imageInput: true, caching: false, systemPromptStyle: 'top_level' }),
      async createMessage() { throw new Error('Expected streaming') },
      async *createMessageStream(request: any) {
        requests.push(request)
        yield { type: 'message_start', id: 'halo-message', model: 'test', usage: { input_tokens: 10, output_tokens: 1 } }
        yield { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }
        yield { type: 'text_delta', index: 0, text: 'continued' }
        yield { type: 'content_block_stop', index: 0 }
        yield { type: 'message_delta', stopReason: 'end_turn', usage: { input_tokens: 10, output_tokens: 1 } }
        yield { type: 'message_stop' }
      },
    }
    expect(await prepareStoredSession({ workDir: h.cwd, sessionId: sessionId!, configDir: h.configDir, engine: 'halo' })).toBe(true)
    const resumed = await createHaloSession({ provider, model: 'test', resume: sessionId, cwd: h.cwd,
      env: { CLAUDE_CONFIG_DIR: h.configDir, HOME: h.configDir }, systemPrompt: 'Test', settingSources: [],
    } as any)
    try {
      await resumed.send('CONTINUE-IN-HALO')
      const frames = []
      for await (const frame of resumed.stream()) frames.push(frame)
      expect(frames.find(frame => frame.type === 'result')).toMatchObject({ type: 'result', is_error: false })
      const history = JSON.stringify(requests[0].messages)
      expect(history).toContain('PREVIOUS-QUESTION')
      expect(history).toContain('PREVIOUS-ANSWER')
      expect(history).toContain('slow done')
      expect(history).toContain('CONTINUE-IN-HALO')
    } finally { resumed.close(); await resumed.flush() }
  }, 60000)

  it('honors a denied native permission callback without writing the file', async () => {
    const permission = vi.fn(async () => ({ behavior: 'deny', message: 'Denied by owner policy' }))
    const h = await startHarness({ permissionMode: 'default', extraArgs: {}, canUseTool: permission })
    const target = path.join(h.cwd, 'permission-refused.txt')
    h.plan.push({ toolUse: { name: 'Write', input: { file_path: target, content: 'must not be written' } } }, { text: 'refused' })
    await h.session.send('try the file')
    await h.waitForResults(1)
    expect(permission).toHaveBeenCalledWith('Write', expect.objectContaining({ file_path: target }), expect.objectContaining({ toolUseID: expect.any(String) }))
    expect(existsSync(target)).toBe(false)
    expect(JSON.stringify(h.modelRequests.at(-1).messages)).toContain('Denied by owner policy')
  }, 60000)

  it('runs host memory-style hooks before native file tools', async () => {
    const hook = vi.fn(async () => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'Protected memory' } }))
    const h = await startHarness({ hooks: { PreToolUse: [{ matcher: 'Write', hooks: [hook] }] } })
    const target = path.join(h.cwd, 'hook-refused.txt')
    h.plan.push({ toolUse: { name: 'Write', input: { file_path: target, content: 'must not be written' } } }, { text: 'guarded' })
    await h.session.send('try the file')
    await h.waitForResults(1)
    expect(hook).toHaveBeenCalledWith(expect.objectContaining({ hook_event_name: 'PreToolUse', tool_name: 'Write' }), expect.any(String), expect.objectContaining({ signal: expect.any(AbortSignal) }))
    expect(existsSync(target)).toBe(false)
    expect(JSON.stringify(h.modelRequests.at(-1).messages)).toContain('Protected memory')
  }, 60000)

  it('does not let a permitted shell prefix approve an additional command', async () => {
    const permission = vi.fn(async () => ({ behavior: 'deny', message: 'Command outside allowed rules' }))
    const h = await startHarness({ permissionMode: 'default', extraArgs: {}, allowedTools: ['Bash(echo safe)'], canUseTool: permission })
    const target = path.join(h.cwd, 'compound-refused.txt')
    h.plan.push({ toolUse: { name: 'Bash', input: { command: `echo safe && printf forbidden > '${target}'` } } }, { text: 'refused' })
    await h.session.send('run the command')
    await h.waitForResults(1)
    expect(permission).toHaveBeenCalledWith('Bash', expect.any(Object), expect.any(Object))
    expect(existsSync(target)).toBe(false)
    expect(JSON.stringify(h.modelRequests.at(-1).messages)).toContain('Command outside allowed rules')
  }, 60000)

})

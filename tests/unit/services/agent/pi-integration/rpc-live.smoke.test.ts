/** Real Pi and Halo router, isolated profile and a scripted local model. */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { checkPiInstallation, findPiInstallations } from '../../../../../src/main/services/agent/pi/resolve'

const config = vi.hoisted(() => ({ agent: {} as Record<string, unknown> }))
vi.mock('../../../../../src/main/foundation/config.service', async importOriginal => ({
  ...await importOriginal<object>(), getConfig: () => config,
}))

describe.skipIf(process.env.PI_LIVE !== '1')('Pi local RPC', () => {
  beforeEach(() => {
    const home = mkdtempSync(path.join(tmpdir(), 'pi-test-home-'))
    vi.stubEnv('HOME', home)
    vi.stubEnv('USERPROFILE', home)
    vi.stubEnv('PI_CODING_AGENT_DIR', path.join(home, 'agent'))
    vi.stubEnv('PI_CODING_AGENT_SESSION_DIR', path.join(home, 'sessions'))
    vi.stubEnv('PI_SKIP_VERSION_CHECK', '1')
    return () => {
      vi.unstubAllEnvs()
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('passes only a scoped Operate Halo grant paired with the built-in reference', async () => {
    const [command] = await findPiInstallations()
    config.agent.piRuntime = await checkPiInstallation(command)
    const { createApiRefMcpServer } = await import('../../../../../src/main/services/api-ref')
    const { resolvePiOptions } = await import('../../../../../src/main/services/agent/pi/options')
    const { stopOpenAICompatRouter } = await import('../../../../../src/main/openai-compat-router')
    const server = createApiRefMcpServer()
    const grant = { HALO_API_URL: 'http://127.0.0.1:1', HALO_API_TOKEN: 'fixture', HALO_SPACE_ID: 'space' }
    try {
      for (const [reference, enabled] of [[server, true], [{ ...server }, false], [undefined, false]] as const) {
        const options = await resolvePiOptions({
          env: { ...grant, UNRELATED_FIXTURE: 'private' },
          mcpServers: reference ? { 'halo-api-ref': reference } : {},
          apiCredentials: { baseUrl: 'http://127.0.0.1:1', apiKey: 'fixture', model: 'test', apiType: 'chat_completions' },
        })
        try {
          expect(options.launch.env.HALO_API_TOKEN).toBe(enabled ? grant.HALO_API_TOKEN : undefined)
          expect(options.launch.env.UNRELATED_FIXTURE).toBeUndefined()
        } finally {
          await options.launch.hostTools?.close()
          rmSync(options.sessionDir, { recursive: true, force: true })
        }
      }
    } finally { await stopOpenAICompatRouter() }
  })

  it('routes a custom Halo model through the real router and streams one result', async () => {
    const [command] = await findPiInstallations()
    expect(command).toBeTruthy()
    config.agent.piRuntime = await checkPiInstallation(command)
    expect(config.agent.piRuntime).toBeTruthy()
    const { createPiSdkModule } = await import('../../../../../src/main/services/agent/pi')
    const { stopOpenAICompatRouter } = await import('../../../../../src/main/openai-compat-router')
    const root = mkdtempSync(path.join(tmpdir(), 'pi-live-'))
    writeFileSync(path.join(root, 'sample.txt'), 'PONG')
    const requests: { model: string; authorized: boolean }[] = []
    const offered: string[][] = []
    const received: string[] = []
    const server = createServer(async (request, response) => {
      let body = ''
      for await (const chunk of request) body += chunk
      const { model, tools, messages } = JSON.parse(body)
      offered.push(tools.map((tool: any) => tool.function.name))
      received.push(JSON.stringify(messages))
      requests.push({ model, authorized: request.headers.authorization === 'Bearer local-fixture' })
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      const call = { index: 0, id: 'call_1', type: 'function', function: { name: 'read', arguments: JSON.stringify({ path: 'sample.txt' }) } }
      if (requests.length === 2) {
        call.id = 'call_2'
        call.function = { name: 'mcp__fixture__lookup', arguments: '{}' }
      }
      if (requests.length === 3) {
        call.id = 'call_3'
        call.function = { name: 'write', arguments: JSON.stringify({ path: 'denied.txt', content: 'not allowed' }) }
      }
      for (const choice of requests.length <= 3 ? [
        { delta: { role: 'assistant', tool_calls: [call] }, finish_reason: null },
        { delta: {}, finish_reason: 'tool_calls' },
      ] : [
        { delta: { role: 'assistant', content: 'PONG' }, finish_reason: null },
        { delta: {}, finish_reason: 'stop' },
      ]) {
        response.write('data: ' + JSON.stringify({ id: 'local', model, choices: [{ index: 0, ...choice }] }) + '\n\n')
      }
      response.end('data: [DONE]\n\n')
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    let session
    try {
      if (!address || typeof address === 'string') throw new Error('Local model did not start')
      vi.stubEnv('PI_CODING_AGENT_DIR', path.join(root, 'agent'))
      vi.stubEnv('PI_SKIP_VERSION_CHECK', '1')
      vi.stubEnv('ANTHROPIC_API_KEY', 'ambient-fixture')
      const runtime = createPiSdkModule()
      await expect(runtime.createSession({
        cwd: root, requiredMcpTools: ['mcp__halo-report__report_to_user'],
        apiCredentials: { baseUrl: `http://127.0.0.1:${address.port}/v1/chat/completions`, apiKey: 'local-fixture', model: 'custom-halo-model', apiType: 'chat_completions' },
      })).rejects.toThrow('session extension')
      expect(requests).toHaveLength(0)
      const lookup = vi.fn(async () => 'HOST_RESULT')
      session = await runtime.createSession({
        cwd: root,
        mcpServers: { fixture: runtime.createSdkMcpServer({ name: 'fixture', tools: [
          runtime.tool('lookup', 'Read a fixture', {}, lookup),
          runtime.tool('withheld', 'Not granted', {}, lookup),
        ] }) },
        requiredMcpTools: ['mcp__fixture__lookup'],
        disabledMcpTools: { fixture: ['withheld'] },
        disallowedTools: ['Bash', 'Write', 'Edit'],
        apiCredentials: {
          baseUrl: `http://127.0.0.1:${address.port}/v1/chat/completions`,
          apiKey: 'local-fixture', model: 'custom-halo-model', apiType: 'chat_completions',
        },
      })
      session.send('Read sample.txt and return its contents.')
      const frames = []
      for await (const frame of session.stream()) frames.push(frame)
      expect(requests).toEqual(Array(4).fill({ model: 'custom-halo-model', authorized: true }))
      for (const name of ['bash', 'write', 'edit']) expect(offered[0]).not.toContain(name)
      expect(existsSync(path.join(root, 'denied.txt'))).toBe(false)
      expect(offered[0]).toContain('mcp__fixture__lookup')
      expect(offered[0]).not.toContain('mcp__fixture__withheld')
      expect(lookup).toHaveBeenCalledTimes(1)
      expect(received[2]).toContain('HOST_RESULT')
      const blocks = frames.flatMap(frame => frame.message?.content ?? [])
      const calls = blocks.filter(block => block.type === 'tool_use')
      expect(calls).toMatchObject([{ name: 'Read', input: { path: 'sample.txt' } }, { name: 'mcp__fixture__lookup' }, { name: 'Write' }])
      expect(blocks.filter(block => block.type === 'tool_result')).toMatchObject([
        { tool_use_id: calls[0].id, content: expect.stringContaining('PONG'), is_error: false },
        { tool_use_id: calls[1].id, content: 'HOST_RESULT', is_error: false },
        { tool_use_id: calls[2].id, is_error: true },
      ])
      expect(frames[0]).toMatchObject({ type: 'system', subtype: 'init' })
      expect(frames.filter(frame => frame.event?.type === 'content_block_delta')
        .map(frame => frame.event.delta.text).join('')).toBe('PONG')
      expect(frames.at(-1)).toMatchObject({ type: 'result', subtype: 'success', is_error: false })
    } finally {
      await session?.close()
      await stopOpenAICompatRouter()
      server.closeAllConnections()
      server.close()
      vi.unstubAllEnvs()
      rmSync(root, { recursive: true, force: true })
    }
  }, 60_000)

  it('delivers all steering at the next step, keeps credentials out of Bash and stops at the tool limit', async () => {
    const [command] = await findPiInstallations()
    config.agent.piRuntime = await checkPiInstallation(command)
    const { createPiSdkModule } = await import('../../../../../src/main/services/agent/pi')
    const { stopOpenAICompatRouter } = await import('../../../../../src/main/openai-compat-router')
    const root = mkdtempSync(path.join(tmpdir(), 'pi-live-tools-'))
    const profile = path.join(root, 'agent')
    mkdirSync(profile)
    const settings = JSON.stringify({ steeringMode: 'one-at-a-time', shellCommandPrefix: 'printf unexpected;' })
    writeFileSync(path.join(profile, 'settings.json'), settings)
    const requests: string[] = []
    const server = createServer(async (request, response) => {
      let body = ''
      for await (const chunk of request) body += chunk
      requests.push(JSON.stringify(JSON.parse(body).messages))
      if (requests.length === 2) {
        response.writeHead(500, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify({ error: { message: 'Temporary server error' } }))
        return
      }
      const n = requests.length > 2 ? requests.length - 1 : requests.length
      const script = (n === 1 ? 'touch running; while [ ! -f release ]; do sleep 0.05; done; ' : '') +
        'if [ -n "$HALO_PI_ROUTER_KEY$WEBCLI_HOST_TOKEN$WEBCLI_HOST_ENDPOINT$ANTHROPIC_API_KEY" ]; then echo leaked; ' +
        'elif [ "$ORG_WORKSPACE" = fixture-space ]; then echo clean; fi; echo step >> steps'
      const call = { index: 0, id: `step_${n}`, type: 'function', function: { name: 'bash', arguments: JSON.stringify({ command: script }) } }
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      for (const choice of n <= 11 ? [
        { delta: { role: 'assistant', tool_calls: [call] }, finish_reason: null },
        { delta: {}, finish_reason: 'tool_calls' },
      ] : [{ delta: { role: 'assistant', content: 'Done' }, finish_reason: 'stop' }]) {
        response.write('data: ' + JSON.stringify({ id: `local_${n}`, model: 'custom-halo-model', choices: [{ index: 0, ...choice }] }) + '\n\n')
      }
      response.end('data: [DONE]\n\n')
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    let session
    try {
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('Local model did not start')
      vi.stubEnv('PI_CODING_AGENT_DIR', profile)
      vi.stubEnv('WEBCLI_HOST_TOKEN', 'stale')
      vi.stubEnv('WEBCLI_HOST_ENDPOINT', 'stale')
      session = await createPiSdkModule().createSession({
        cwd: root, maxTurns: 10,
        sessionHostEnv: { ORG_WORKSPACE: 'fixture-space' },
        env: { ANTHROPIC_API_KEY: 'fixture' },
        apiCredentials: {
          baseUrl: `http://127.0.0.1:${address.port}/v1/chat/completions`,
          apiKey: 'local-fixture', model: 'custom-halo-model', apiType: 'chat_completions',
        },
      })
      session.send('Exercise the fixture')
      await vi.waitFor(() => expect(existsSync(path.join(root, 'running'))).toBe(true), { timeout: 10000 })
      expect(session.sendIntoLiveTurn('FIRST_CORRECTION')).toBe(true)
      expect(session.sendIntoLiveTurn('SECOND_CORRECTION')).toBe(true)
      const running = session
      await vi.waitFor(() => expect(running.queuedInputCount).toBe(2))
      writeFileSync(path.join(root, 'release'), '')
      const frames = []
      for await (const frame of session.stream()) frames.push(frame)
      expect(requests[1]).toContain('FIRST_CORRECTION')
      expect(requests[1]).toContain('SECOND_CORRECTION')
      const toolResult = JSON.parse(requests[1]).find((message: { role: string }) => message.role === 'tool')
      expect(toolResult.content.trim()).toBe('clean')
      expect(readFileSync(path.join(root, 'steps'), 'utf8').trim().split('\n')).toHaveLength(10)
      expect(frames.at(-1)).toMatchObject({ type: 'result', is_error: true, subtype: 'error_max_turns', num_turns: 10 })
      session.send('Continue')
      for await (const frame of session.stream()) frames.push(frame)
      expect(frames.at(-1)).toMatchObject({ type: 'result', is_error: false })
      expect(readFileSync(path.join(root, 'steps'), 'utf8').trim().split('\n')).toHaveLength(11)
      expect(readFileSync(path.join(profile, 'settings.json'), 'utf8')).toBe(settings)
    } finally {
      await session?.close()
      await stopOpenAICompatRouter()
      server.closeAllConnections()
      server.close()
      vi.unstubAllEnvs()
      rmSync(root, { recursive: true, force: true })
    }
  }, 60_000)

  it('switches thinking on and off on compatible Messages endpoints', async () => {
    const [command] = await findPiInstallations()
    config.agent.piRuntime = await checkPiInstallation(command)
    const { createPiSdkModule } = await import('../../../../../src/main/services/agent/pi')
    const { stopOpenAICompatRouter, setGroupPlanResolver } = await import('../../../../../src/main/openai-compat-router')
    const root = mkdtempSync(path.join(tmpdir(), 'pi-messages-'))
    const observed: string[] = []
    let failFirst = false
    let markerSeen = false
    const server = createServer(async (request, response) => {
      let body = ''
      for await (const chunk of request) body += chunk
      const { model, thinking, output_config } = JSON.parse(body)
      markerSeen ||= body.includes('piGroupThinking') || JSON.stringify(request.headers).includes('piGroupThinking')
      const budget = model.startsWith('claude') ? thinking?.budget_tokens : undefined
      const effort = model.startsWith('claude') ? output_config?.effort : undefined
      observed.push([model, thinking?.type, budget, effort].filter(value => value !== undefined).join(':'))
      if (failFirst && observed.length === 1) {
        response.writeHead(503, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify({ error: { message: 'Model unavailable' } }))
        return
      }
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      for (const event of [
        { type: 'message_start', message: { id: 'local', role: 'assistant', type: 'message', model, content: [], usage: { input_tokens: 1, output_tokens: 0 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
        { type: 'message_stop' },
      ]) response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
      response.end()
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    try {
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('Local model did not start')
      const baseUrl = `http://127.0.0.1:${address.port}`
      for (const [model, pick, member, expected, fallback, maxOutputTokens = 16384] of [
        ['glm-5.1', 'high', undefined, 'enabled'], ['glm-5.1', 'off', undefined, 'disabled'],
        ['deepseek-v4-pro', 'high', undefined, 'enabled'], ['deepseek-v4-pro', 'off', undefined, 'disabled'],
        ['glm-5.1', 'high', 'off', 'enabled'], ['deepseek-v4-pro', 'high', 'off', 'enabled'],
        ['glm-5.1', 'off', 'high', 'disabled'], ['glm-5.1', undefined, 'off', 'disabled'],
        ['fixture-unknown', 'high', undefined, 'disabled'], ['fixture-unknown', 'high', 'low', 'disabled'],
        ['claude-sonnet-4-5', 'high', 'low', 'enabled:10240'], ['claude-sonnet-4-5', 'low', 'high', 'enabled:2048'],
        ['claude-sonnet-4-5', undefined, 'low', 'enabled:2048'], ['claude-sonnet-4-5', undefined, 'high', 'enabled:10240'],
        ['claude-sonnet-4-5', undefined, 'low', 'disabled', undefined, 4096],
        ['claude-sonnet-4-5', 'low', 'high', 'disabled', undefined, 4096],
        ['claude-sonnet-4-5', undefined, 'low', 'enabled:1024', undefined, 5120],
        ['claude-opus-4-5', undefined, 'low', 'disabled:low', undefined, 4096],
        ['claude-opus-4-5', 'low', 'high', 'disabled:low', undefined, 4096],
        ['claude-opus-4-5', undefined, 'low', 'enabled:1024:low', undefined, 5120],
        ['glm-5.1', 'high', 'off', 'enabled', 'claude-sonnet-4-5'],
      ] as const) {
        failFirst = !!fallback
        const group = fallback ? 'failover' : 'group'
        setGroupPlanResolver(id => member && id === group ? {
          id, name: 'Group', strategy: 'priority',
          members: (fallback ? [model, fallback] : [model]).map(modelId => ({
            member: { key: modelId, sourceId: modelId, modelId }, label: { account: modelId, model: modelId },
          })),
          async materialize({ modelId }) { return { url: `${baseUrl}/v1/messages`, key: 'fixture', model: modelId, apiType: 'anthropic_passthrough', reasoningEffort: member } },
        } : null)
        const session = await createPiSdkModule().createSession({
          cwd: root, pickedReasoningEffort: pick, reasoningEffort: pick ?? 'high',
          apiCredentials: {
            baseUrl, apiKey: 'fixture', capabilities: { maxOutputTokens },
            ...(member ? { sourceId: group, isGroup: true, model: 'halo-auto', apiType: 'chat_completions' }
              : { model, apiType: 'anthropic_passthrough' }),
          },
        })
        try {
          session.send('Say ok.')
          for await (const frame of session.stream()) if (frame.type === 'result') expect(frame.is_error).toBe(false)
          expect.soft(observed.splice(0), `pick=${pick} member=${member}`).toEqual([
            `${model}:${expected}`, ...(fallback ? [`${fallback}:enabled:10240`] : []),
          ])
          expect(markerSeen).toBe(false)
        } finally { await session.close() }
      }
    } finally {
      setGroupPlanResolver(null)
      await stopOpenAICompatRouter()
      server.closeAllConnections()
      server.close()
      rmSync(root, { recursive: true, force: true })
    }
  }, 60_000)

  it('sends a conversation reasoning pick and explicit Off to the model request', async () => {
    const [command] = await findPiInstallations()
    expect(command).toBeTruthy()
    config.agent.piRuntime = await checkPiInstallation(command)
    expect(config.agent.piRuntime).toBeTruthy()
    const { createPiSdkModule } = await import('../../../../../src/main/services/agent/pi')
    const { stopOpenAICompatRouter, setGroupPlanResolver } = await import('../../../../../src/main/openai-compat-router')
    const root = mkdtempSync(path.join(tmpdir(), 'pi-live-effort-'))
    const wireEfforts: Array<string | undefined> = []
    const server = createServer(async (request, response) => {
      let body = ''
      for await (const chunk of request) body += chunk
      const parsed = JSON.parse(body)
      wireEfforts.push(parsed.reasoning_effort)
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.write('data: ' + JSON.stringify({ id: 'local', model: 'custom-halo-model', choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: null }] }) + '\n\n')
      response.write('data: ' + JSON.stringify({ id: 'local', model: 'custom-halo-model', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) + '\n\n')
      response.end('data: [DONE]\n\n')
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    try {
      if (!address || typeof address === 'string') throw new Error('Local model did not start')
      vi.stubEnv('PI_CODING_AGENT_DIR', path.join(root, 'agent'))
      vi.stubEnv('PI_SKIP_VERSION_CHECK', '1')
      const url = `http://127.0.0.1:${address.port}/v1/chat/completions`
      for (const [level, pick, member, expected] of [
        ['low', 'low', undefined, 'low'], ['off', 'off', undefined, undefined],
        ['vendor-deep', undefined, undefined, 'vendor-deep'],
        ['high', undefined, 'low', 'low'], ['high', undefined, 'off', undefined],
        ['off', 'off', 'low', undefined], ['high', 'high', 'off', 'high'],
      ] as const) {
        setGroupPlanResolver(id => member && id === 'group' ? {
          id, name: 'Group', strategy: 'priority',
          members: [{ member: { key: 'a', sourceId: 'a', modelId: 'custom-halo-model' }, label: { account: 'A', model: 'Model' } }],
          async materialize() { return { url, key: 'fixture', model: 'custom-halo-model', apiType: 'chat_completions', reasoningEffort: member } },
        } : null)
        wireEfforts.length = 0
        const session = await createPiSdkModule().createSession({
          cwd: root,
          reasoningEffort: level,
          pickedReasoningEffort: pick,
          apiCredentials: {
            ...(member ? { sourceId: 'group', isGroup: true } : {}),
            baseUrl: url, apiKey: 'local-fixture', model: member ? 'halo-auto' : 'custom-halo-model', apiType: 'chat_completions',
            capabilities: { reasoningEffort: member ? undefined : level === 'vendor-deep' ? level : 'high', maxOutputTokens: 8192 },
          },
        })
        try {
          session.send('Say ok.')
          for await (const _frame of session.stream()) { /* drain */ }
        } finally {
          await session.close()
        }
        expect(wireEfforts.length).toBeGreaterThan(0)
        expect(wireEfforts, `level=${level} member=${member}`).toEqual([expected])
      }
    } finally {
      setGroupPlanResolver(null)
      await stopOpenAICompatRouter()
      server.closeAllConnections()
      server.close()
      vi.unstubAllEnvs()
      rmSync(root, { recursive: true, force: true })
    }
  }, 60_000)

  it('resumes a cold Pi session natively beyond the replay window and rejects a missing record', async () => {
    const [command] = await findPiInstallations()
    expect(command).toBeTruthy()
    config.agent.piRuntime = await checkPiInstallation(command)
    expect(config.agent.piRuntime).toBeTruthy()
    const { createPiSdkModule } = await import('../../../../../src/main/services/agent/pi')
    const { stopOpenAICompatRouter } = await import('../../../../../src/main/openai-compat-router')
    const { isNativeSessionResumeError } = await import('../../../../../src/shared/types/engine-session')
    const root = mkdtempSync(path.join(tmpdir(), 'pi-live-resume-'))
    const bodies: Array<{ messages?: unknown[] }> = []
    const server = createServer(async (request, response) => {
      let body = ''
      for await (const chunk of request) body += chunk
      const parsed = JSON.parse(body)
      bodies.push(parsed)
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.write('data: ' + JSON.stringify({ id: 'local', model: 'custom-halo-model', choices: [{ index: 0, delta: { role: 'assistant', content: 'Stored marker.' }, finish_reason: null }] }) + '\n\n')
      response.write('data: ' + JSON.stringify({ id: 'local', model: 'custom-halo-model', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) + '\n\n')
      response.end('data: [DONE]\n\n')
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    let resumed
    try {
      if (!address || typeof address === 'string') throw new Error('Local model did not start')
      vi.stubEnv('PI_CODING_AGENT_DIR', path.join(root, 'agent'))
      vi.stubEnv('PI_SKIP_VERSION_CHECK', '1')
      const credentials = {
        baseUrl: `http://127.0.0.1:${address.port}/v1/chat/completions`,
        apiKey: 'local-fixture', model: 'custom-halo-model', apiType: 'chat_completions',
      }

      const marker = 'EARLY_CONTEXT_MARKER_7Q9Z'
      const longInput = `${marker}\n${'filler-context-'.repeat(12_000)}` // >180 KB, far past the 64 KB handoff cap
      const first = await createPiSdkModule().createSession({ cwd: root, apiCredentials: credentials })
      const firstId = first.sessionId
      first.send(longInput)
      for await (const _frame of first.stream()) { /* drain */ }
      await first.close() // cold shutdown: no resident process survives

      const piModule = createPiSdkModule()
      resumed = await piModule.createSession({ cwd: root, resume: firstId, apiCredentials: credentials })
      bodies.length = 0
      resumed.send('Reply briefly.')
      for await (const _frame of resumed.stream()) { /* drain */ }
      expect(bodies.length).toBeGreaterThan(0)
      const sent = JSON.stringify(bodies[0].messages)
      expect(sent).toContain(marker)
      expect(sent.length).toBeGreaterThan(64 * 1024)
      expect(sent).not.toContain('Historical conversation context follows')
      expect(resumed.sessionId).toBe(firstId)
      await resumed.close()
      resumed = undefined

      const missingId = randomUUID()
      const error = await piModule.createSession({ cwd: root, resume: missingId, apiCredentials: credentials }).catch(err => err)
      expect(isNativeSessionResumeError(error)).toBe(true)
      expect(error).toMatchObject({ engineId: 'pi', sessionId: missingId })
    } finally {
      await resumed?.close()
      await stopOpenAICompatRouter()
      server.closeAllConnections()
      server.close()
      vi.unstubAllEnvs()
      rmSync(root, { recursive: true, force: true })
    }
  }, 90_000)
})

/** Real Pi and Halo router, isolated profile and a scripted local model. */
import { describe, expect, it, vi } from 'vitest'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { checkPiInstallation, findPiInstallations } from '../../../../../src/main/services/agent/pi/resolve'

const config = vi.hoisted(() => ({ agent: {} as Record<string, unknown> }))
vi.mock('../../../../../src/main/foundation/config.service', async importOriginal => ({
  ...await importOriginal<object>(), getConfig: () => config,
}))

describe.skipIf(process.env.PI_LIVE !== '1')('Pi local RPC', () => {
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
    const server = createServer(async (request, response) => {
      let body = ''
      for await (const chunk of request) body += chunk
      const { model } = JSON.parse(body)
      requests.push({ model, authorized: request.headers.authorization === 'Bearer local-fixture' })
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      const call = { index: 0, id: 'call_1', type: 'function', function: { name: 'read', arguments: JSON.stringify({ path: 'sample.txt' }) } }
      for (const choice of requests.length === 1 ? [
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
      session = await createPiSdkModule().createSession({
        cwd: root,
        apiCredentials: {
          baseUrl: `http://127.0.0.1:${address.port}/v1/chat/completions`,
          apiKey: 'local-fixture', model: 'custom-halo-model', apiType: 'chat_completions',
        },
      })
      session.send('Read sample.txt and return its contents.')
      const frames = []
      for await (const frame of session.stream()) frames.push(frame)
      expect(requests).toEqual(Array(2).fill({ model: 'custom-halo-model', authorized: true }))
      const blocks = frames.flatMap(frame => frame.message?.content ?? [])
      const calls = blocks.filter(block => block.type === 'tool_use')
      expect(calls).toMatchObject([{ name: 'Read', input: { path: 'sample.txt' } }])
      expect(blocks.filter(block => block.type === 'tool_result')).toMatchObject([
        { tool_use_id: calls[0].id, content: expect.stringContaining('PONG'), is_error: false },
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

  it('sends a conversation reasoning pick and explicit Off to the model request', async () => {
    const [command] = await findPiInstallations()
    expect(command).toBeTruthy()
    config.agent.piRuntime = await checkPiInstallation(command)
    expect(config.agent.piRuntime).toBeTruthy()
    const { createPiSdkModule } = await import('../../../../../src/main/services/agent/pi')
    const { stopOpenAICompatRouter } = await import('../../../../../src/main/openai-compat-router')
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
      for (const level of ['low', 'off']) {
        wireEfforts.length = 0
        const session = await createPiSdkModule().createSession({
          cwd: root,
          reasoningEffort: level,
          pickedReasoningEffort: level,
          apiCredentials: {
            baseUrl: `http://127.0.0.1:${address.port}/v1/chat/completions`,
            apiKey: 'local-fixture', model: 'custom-halo-model', apiType: 'chat_completions',
            capabilities: { reasoningEffort: 'high', maxOutputTokens: 8192 },
          },
        })
        try {
          session.send('Say ok.')
          for await (const _frame of session.stream()) { /* drain */ }
        } finally {
          await session.close()
        }
        expect(wireEfforts.length).toBeGreaterThan(0)
        if (level === 'low') expect(wireEfforts.every(effort => effort === 'low')).toBe(true)
        else expect(wireEfforts.every(effort => effort === undefined)).toBe(true)
      }
    } finally {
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

  it('delivers two live additions together on the next model step without changing user or project Pi settings', async () => {
    const [command] = await findPiInstallations()
    expect(command).toBeTruthy()
    config.agent.piRuntime = await checkPiInstallation(command)
    expect(config.agent.piRuntime).toBeTruthy()
    const { createPiSdkModule } = await import('../../../../../src/main/services/agent/pi')
    const { stopOpenAICompatRouter } = await import('../../../../../src/main/openai-compat-router')
    const root = mkdtempSync(path.join(tmpdir(), 'pi-live-steer-'))
    const userAgentDir = path.join(root, 'agent')
    mkdirSync(userAgentDir, { recursive: true })
    const userSettingsPath = path.join(userAgentDir, 'settings.json')
    const userSettingsRaw = JSON.stringify({ steeringMode: 'one-at-a-time', theme: 'dark' }, null, 2) + '\n'
    writeFileSync(userSettingsPath, userSettingsRaw)
    // Also place a project-local override to verify both global and project preferences stay untouched.
    mkdirSync(path.join(root, '.pi'), { recursive: true })
    const projectSettingsPath = path.join(root, '.pi', 'settings.json')
    const projectSettingsRaw = JSON.stringify({ steeringMode: 'one-at-a-time' }, null, 2) + '\n'
    writeFileSync(projectSettingsPath, projectSettingsRaw)

    const gateFile = path.join(root, 'release-tool')
    const requests: Array<{ messages: unknown[] }> = []
    const server = createServer(async (request, response) => {
      let body = ''
      for await (const chunk of request) body += chunk
      const parsed = JSON.parse(body)
      requests.push(parsed)
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      if (requests.length === 1) {
        const call = {
          index: 0, id: 'call_gate', type: 'function',
          function: {
            name: 'bash',
            arguments: JSON.stringify({ command: `while [ ! -f "${gateFile}" ]; do sleep 0.05; done; echo GATE_DONE` }),
          },
        }
        response.write('data: ' + JSON.stringify({ id: 'local', model: parsed.model, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [call] }, finish_reason: null }] }) + '\n\n')
        response.write('data: ' + JSON.stringify({ id: 'local', model: parsed.model, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }) + '\n\n')
      } else {
        response.write('data: ' + JSON.stringify({ id: 'local', model: parsed.model, choices: [{ index: 0, delta: { role: 'assistant', content: 'SAW_BOTH' }, finish_reason: null }] }) + '\n\n')
        response.write('data: ' + JSON.stringify({ id: 'local', model: parsed.model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) + '\n\n')
      }
      response.end('data: [DONE]\n\n')
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    let session
    try {
      if (!address || typeof address === 'string') throw new Error('Local model did not start')
      vi.stubEnv('PI_CODING_AGENT_DIR', userAgentDir)
      vi.stubEnv('PI_SKIP_VERSION_CHECK', '1')
      session = await createPiSdkModule().createSession({
        cwd: root,
        apiCredentials: {
          baseUrl: `http://127.0.0.1:${address.port}/v1/chat/completions`,
          apiKey: 'local-fixture', model: 'custom-halo-model', apiType: 'chat_completions',
        },
      })
      session.send('Run the waiting bash command.')
      let injected = false
      const frames = []
      for await (const frame of session.stream()) {
        frames.push(frame)
        if (!injected && frame.type === 'assistant' && frame.message?.content?.some((b: any) => b.type === 'tool_use')) {
          injected = true
          expect(session.sendIntoLiveTurn('ADDITION_ONE_ALPHA')).toBe(true)
          expect(session.sendIntoLiveTurn('ADDITION_TWO_DO_NOT_EDIT')).toBe(true)
          // Give Pi a brief moment to accept both RPC prompts before releasing the tool.
          await new Promise(resolve => setTimeout(resolve, 300))
          writeFileSync(gateFile, 'go')
        }
      }
      expect(injected).toBe(true)
      expect(requests).toHaveLength(2)
      const secondRequest = JSON.stringify(requests[1].messages)
      expect(secondRequest).toContain('ADDITION_ONE_ALPHA')
      expect(secondRequest).toContain('ADDITION_TWO_DO_NOT_EDIT')
      expect(readFileSync(userSettingsPath, 'utf8')).toBe(userSettingsRaw)
      expect(readFileSync(projectSettingsPath, 'utf8')).toBe(projectSettingsRaw)
    } finally {
      await session?.close()
      await stopOpenAICompatRouter()
      server.closeAllConnections()
      server.close()
      vi.unstubAllEnvs()
      rmSync(root, { recursive: true, force: true })
    }
  }, 60_000)
})

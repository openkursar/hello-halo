/**
 * Pi launch options: reasoning routing through the loopback descriptor.
 *
 * Pi is launched `--thinking off` and never sizes its own thinking budget; the
 * router key is therefore the only place a Halo reasoning choice can travel.
 * The extension declares the model reasoning-capable so Pi still emits an
 * explicit disabled thinking block for the router to reshape.
 */

import { readFileSync, rmSync } from 'fs'
import { describe, expect, it, vi } from 'vitest'
import type { EffectiveReasoning } from '@hello-halo/agent-sdk/collaboration'

const mocks = vi.hoisted(() => ({
  credentials: {
    provider: 'openai' as const,
    baseUrl: 'https://upstream.example.test/v1',
    apiKey: 'upstream-key',
    model: 'custom-halo-model',
    apiType: 'chat_completions',
    capabilities: { reasoningEffort: 'medium', maxOutputTokens: 8192 },
  },
}))

vi.mock('../../../../../src/main/foundation/config.service', async importOriginal => ({
  ...await importOriginal<Record<string, unknown>>(),
  getConfig: () => ({ agent: { piRuntime: { selectedPath: '/fake/pi', version: '1.0.0', stamp: 'abc' } } }),
}))

vi.mock('../../../../../src/main/services/agent/pi/resolve', () => ({
  selectedPiExecutable: async () => '/fake/pi',
}))

vi.mock('../../../../../src/main/services/agent/sdk-config', () => ({
  getSdkApiCredentials: () => mocks.credentials,
  getCleanUserEnv: () => ({ WEBCLI_HOST_ENDPOINT: 'old', WEBCLI_HOST_TOKEN: 'old', PATH: '/user/bin' }),
}))

vi.mock('../../../../../src/main/services/office-runtime', () => ({
  applyOfficeRuntimeEnv: (env: Record<string, string>) => { env.PATH += ':/fixture/office/bin' },
}))

vi.mock('../../../../../src/main/services/agent/system-prompt', () => ({
  hostSystemPromptText: () => '',
}))

vi.mock('../../../../../src/main/openai-compat-router', () => ({
  ensureOpenAICompatRouter: async () => ({ baseUrl: 'http://127.0.0.1:4321' }),
  encodeBackendConfig: (config: unknown) => `descriptor:${JSON.stringify(config)}`,
}))

const { resolvePiOptions } = await import('../../../../../src/main/services/agent/pi/options')

async function resolve(options: Record<string, any> = {}) {
  const resolved = await resolvePiOptions({ cwd: '/work', ...options })
  try {
    const key = resolved.launch.bootstrap!.apiKey
    expect(JSON.stringify([resolved.launch.env, resolved.launch.args])).not.toContain(key)
    expect(readFileSync(`${resolved.sessionDir}/provider.mjs`, 'utf8')).not.toContain(key)
    const descriptor = JSON.parse(key.slice('descriptor:'.length)) as Record<string, unknown>
    const extensionSource = readFileSync(`${resolved.sessionDir}/provider.mjs`, 'utf8')
    const thinkingIndex = resolved.launch.args.indexOf('--thinking')
    return { descriptor, extensionSource, env: resolved.launch.env, args: resolved.launch.args, thinking: resolved.launch.args[thinkingIndex + 1] }
  } finally {
    rmSync(resolved.sessionDir, { recursive: true, force: true })
  }
}

describe('resolvePiOptions', () => {
  it('uses only the current session grants and the Office shim, never ambient browser or model credentials', async () => {
    const grant = { WEBCLI_HOST_ENDPOINT: 'fixture', WEBCLI_HOST_TOKEN: 'new', ORG_WORKSPACE: 'fixture-space' }
    for (const sessionHostEnv of [undefined, grant, {}]) {
      const { env } = await resolve({ sessionHostEnv, env: { ANTHROPIC_API_KEY: 'model-fixture' } })
      expect(env.PATH).toBe('/user/bin:/fixture/office/bin')
      expect(env.ANTHROPIC_API_KEY).toBeUndefined()
      for (const key of Object.keys(grant)) expect(env[key]).toBe(sessionHostEnv === grant ? grant[key as keyof typeof grant] : undefined)
    }
  })

  it('carries a transient run’s organization grant without inheriting an unrelated browser', async () => {
    const { env } = await resolve({ workerGroup: 'space', organizationEnv: { ORG_WORKSPACE: 'fixture' }, env: { WEBCLI_HOST_TOKEN: 'old' } })
    expect(env.ORG_WORKSPACE).toBe('fixture')
    expect(env.WEBCLI_HOST_TOKEN).toBeUndefined()
  })

  it('sends a conversation pick that differs from the model config default', async () => {
    const { descriptor, extensionSource, thinking } = await resolve({
      pickedReasoningEffort: 'low',
      reasoningEffort: 'low',
    })

    expect(descriptor.pickedReasoningEffort).toBe('low')
    expect(descriptor.reasoningEffort).toBe('low')
    expect(thinking).toBe('off')
    expect(extensionSource).toContain('"reasoning":true')
  })

  it('carries an explicit Off pick instead of the model config effort', async () => {
    const { descriptor } = await resolve({
      pickedReasoningEffort: 'off',
      reasoningEffort: 'off',
    })

    expect(descriptor.pickedReasoningEffort).toBe('off')
    expect(descriptor.reasoningEffort).toBe('off')
  })

  it('uses the resolved session level when no explicit pick is recorded', async () => {
    const { descriptor } = await resolve({ reasoningEffort: 'high' })

    expect(descriptor.pickedReasoningEffort).toBe('high')
    expect(descriptor.reasoningEffort).toBe('high')
  })

  it.each([
    [{ version: 1, mode: 'off' } as EffectiveReasoning, 'off'],
    [{ version: 1, mode: 'effort', effort: 'max' } as EffectiveReasoning, 'max'],
  ])('gives frozen inherited reasoning precedence once: %j', async (inheritedReasoning, expected) => {
    const { descriptor } = await resolve({
      inheritedReasoning,
      pickedReasoningEffort: 'low',
      reasoningEffort: 'low',
    })

    expect(descriptor.pickedReasoningEffort).toBe(expected)
    expect(descriptor.reasoningEffort).toBe(expected)
  })
})

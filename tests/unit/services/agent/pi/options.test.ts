/**
 * Pi launch options: reasoning routing through the loopback descriptor.
 *
 * Pi is launched `--thinking off` and never sizes its own thinking budget; the
 * router key is therefore the only place a Halo reasoning choice can travel.
 * The extension declares the model reasoning-capable so Pi still emits an
 * explicit disabled thinking block for the router to reshape.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import path from 'path'
import { describe, expect, it, vi } from 'vitest'
import type { EffectiveReasoning } from '@hello-halo/agent-sdk/collaboration'

const mocks = vi.hoisted(() => ({
  userEnv: {} as Record<string, string>,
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
  getCleanUserEnv: () => ({ ...mocks.userEnv }),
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
    const key = resolved.launch.env.HALO_PI_ROUTER_KEY
    const descriptor = JSON.parse(key.slice('descriptor:'.length)) as Record<string, unknown>
    const extensionSource = readFileSync(`${resolved.sessionDir}/provider.mjs`, 'utf8')
    const thinkingIndex = resolved.launch.args.indexOf('--thinking')
    return { descriptor, extensionSource, args: resolved.launch.args, thinking: resolved.launch.args[thinkingIndex + 1] }
  } finally {
    rmSync(resolved.sessionDir, { recursive: true, force: true })
  }
}

describe('resolvePiOptions — reasoning descriptor', () => {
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

describe('resolvePiOptions — per-session steering overlay', () => {
  it('sets steeringMode to all in a disposable agent dir without modifying user settings.json', async () => {
    const userAgentDir = mkdtempSync(path.join(tmpdir(), 'pi-user-agent-'))
    const userSettingsPath = path.join(userAgentDir, 'settings.json')
    const userSettingsRaw = JSON.stringify({
      steeringMode: 'one-at-a-time',
      theme: 'dark',
      skills: ['./my-skills', '!../excluded-skills'],
      packages: ['./local-pkg', { source: '../shared-pkg', enabled: true }],
    }, null, 2) + '\n'
    writeFileSync(userSettingsPath, userSettingsRaw)
    mkdirSync(path.join(userAgentDir, 'skills'), { recursive: true })
    writeFileSync(path.join(userAgentDir, 'skills', 'demo.md'), '# demo\n')
    mkdirSync(path.join(userAgentDir, 'sessions'), { recursive: true })
    writeFileSync(path.join(userAgentDir, 'sessions', 'keep.jsonl'), '{}\n')

    mocks.userEnv = { PI_CODING_AGENT_DIR: userAgentDir }
    try {
      const resolved = await resolvePiOptions({ cwd: '/work' })
      try {
        const overlayDir = resolved.launch.env.PI_CODING_AGENT_DIR
        expect(overlayDir).toBe(path.join(resolved.sessionDir, 'agent'))
        expect(resolved.launch.env.PI_CODING_AGENT_SESSION_DIR).toBeUndefined()

        const overlaySettings = JSON.parse(readFileSync(path.join(overlayDir, 'settings.json'), 'utf8'))
        expect(overlaySettings.steeringMode).toBe('all')
        expect(overlaySettings.theme).toBe('dark')
        expect(overlaySettings.skills).toEqual([
          path.resolve(userAgentDir, './my-skills'),
          '!' + path.resolve(userAgentDir, '../excluded-skills'),
        ])
        expect(overlaySettings.packages).toEqual([
          path.resolve(userAgentDir, './local-pkg'),
          { source: path.resolve(userAgentDir, '../shared-pkg'), enabled: true },
        ])
        expect(readFileSync(path.join(overlayDir, 'skills', 'demo.md'), 'utf8')).toBe('# demo\n')
        expect(readFileSync(path.join(overlayDir, 'sessions', 'keep.jsonl'), 'utf8')).toBe('{}\n')
        expect(readFileSync(userSettingsPath, 'utf8')).toBe(userSettingsRaw)
      } finally {
        rmSync(resolved.sessionDir, { recursive: true, force: true })
      }
      // Cleaning up the disposable session dir must never delete the user's own files.
      expect(readFileSync(userSettingsPath, 'utf8')).toBe(userSettingsRaw)
      expect(readFileSync(path.join(userAgentDir, 'skills', 'demo.md'), 'utf8')).toBe('# demo\n')
      expect(readFileSync(path.join(userAgentDir, 'sessions', 'keep.jsonl'), 'utf8')).toBe('{}\n')
    } finally {
      mocks.userEnv = {}
      rmSync(userAgentDir, { recursive: true, force: true })
    }
  })

  it('routes sessions to the native user session path without pre-creating files in a fresh profile', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'pi-fresh-agent-'))
    const userAgentDir = path.join(root, 'agent')
    mocks.userEnv = { PI_CODING_AGENT_DIR: userAgentDir }
    try {
      const resolved = await resolvePiOptions({ cwd: '/work/project' })
      try {
        expect(existsSync(userAgentDir)).toBe(false)
        expect(resolved.launch.env.PI_CODING_AGENT_DIR).toBe(path.join(resolved.sessionDir, 'agent'))
        expect(resolved.launch.env.PI_CODING_AGENT_SESSION_DIR).toBe(
          path.join(userAgentDir, 'sessions', '--work-project--')
        )
        const overlaySettings = JSON.parse(readFileSync(path.join(resolved.launch.env.PI_CODING_AGENT_DIR, 'settings.json'), 'utf8'))
        expect(overlaySettings).toEqual({ steeringMode: 'all' })
      } finally {
        rmSync(resolved.sessionDir, { recursive: true, force: true })
      }
    } finally {
      mocks.userEnv = {}
      rmSync(root, { recursive: true, force: true })
    }
  })
})

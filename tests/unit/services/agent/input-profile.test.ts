import { afterEach, describe, expect, it, vi } from 'vitest'
import { createSession, estimateTokens, type LlmProvider, type Options, type SDKInputProfile, type StreamEvent } from '@hello-halo/agent-sdk'
import { prepareSdkObservation, setSdkFrameObserver } from '../../../../src/main/services/agent/sdk-frame-observer'
import { refreshUsageConfig } from '../../../../src/main/foundation/usage-config'
import { handoffSegments, inputProfile } from '../../../../src/main/services/agent/input-profile'
import { HANDOFF_SEPARATOR, prependEngineHandoff } from '../../../../src/main/services/agent/engine-handoff'
import { claudeFileUsage } from '../../../../src/main/services/agent/cc/usage-hooks'

afterEach(() => refreshUsageConfig())

describe('input provenance', () => {
  it('tracks UTF-16 offsets, preserves image block positions and coarsens long batches', () => {
    expect(inputProfile('halo')).toBeUndefined()
    refreshUsageConfig({ inputProfile: true })
    expect(inputProfile('anthropic')).toBeUndefined()
    const p = inputProfile('halo')!
    const text = '🎨画布正文'
    p.add('canvas', '🎨画布')
    p.add('user', '正文')
    const ranges = p.result(text)!
    const prefix = 'older context'
    const outbound = prependEngineHandoff(text, prefix)
    const shifted = handoffSegments(ranges, prefix.length + HANDOFF_SEPARATOR.length, false)!
    expect(shifted[0]).toMatchObject({ category: 'history', ref: 10 })
    expect(shifted.map(item => outbound.slice(item.start, item.end))).toEqual([prefix + HANDOFF_SEPARATOR, '🎨画布', '正文'])
    const blocks = handoffSegments(ranges, prefix.length, true)!
    expect(blocks.slice(1)).toEqual(ranges.map(range => ({ ...range, block: 1 })))
    const batch = inputProfile('halo')!
    for (let i = 0; i < 400; i++) batch.append(text, ranges)
    const packed = batch.result(text.repeat(400))!
    expect(packed.length).toBeLessThanOrEqual(64)
    expect(packed.at(-1)).toMatchObject({ category: 'host', end: text.length * 400 })
    expect(packed.every((range, index) => range.start === (packed[index - 1]?.end ?? 0))).toBe(true)
    refreshUsageConfig()
    expect(batch.result(text)).toBeUndefined()
  })

  it('keeps a warmed host append separate from SDK instructions when profiling is enabled later', async () => {
    const append = 'Role\n\nKnowledge 📚\n\nMemory instructions'
    const prompts: unknown[] = []
    const provider: LlmProvider = {
      id: 'fixture', name: 'Fixture',
      capabilities: () => ({ streaming: true, toolCalling: true, thinking: false, imageInput: false, pdfInput: false,
        audioInput: false, videoInput: false, caching: false, systemPromptStyle: 'top_level' }),
      async createMessage() { throw new Error('Unexpected non-streaming request') },
      async *createMessageStream(request): AsyncGenerator<StreamEvent> {
        prompts.push(request.systemPrompt)
        yield { type: 'message_start', id: 'reply', model: request.model, usage: { input_tokens: 10, output_tokens: 0 } }
        yield { type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'Done.' } }
        yield { type: 'content_block_stop', index: 0 }
        yield { type: 'message_delta', stopReason: 'end_turn', usage: { output_tokens: 1 } }
        yield { type: 'message_stop' }
      },
    }
    const cwd = globalThis.__HALO_TEST_DIR__
    const options: Options = { provider, model: 'fixture', cwd, env: { HOME: cwd, USERPROFILE: cwd },
      persistSession: false, settingSources: [], tools: [], systemPrompt: { type: 'preset', preset: 'default', append } }
    async function run(config: Options) {
      const session = await createSession(config)
      try {
        await session.setInputProfile(true)
        await session.send('hi', { inputSegments: [{ start: 0, end: 2, category: 'user', ref: 7 }] })
        let profile: SDKInputProfile | undefined
        for await (const frame of session.stream()) {
          if (frame.type === 'system' && frame.subtype === 'request_attempt') profile = frame.input_profile
        }
        expect(profile).toBeDefined()
        return Object.fromEntries(profile!.categories)
      } finally { session.close(); await session.flush() }
    }
    setSdkFrameObserver({ opened: vi.fn(), frame: vi.fn(), ended: vi.fn() })
    try {
      const warm = prepareSdkObservation(options, 'halo', 'session').options
      expect(warm.inputProfile).toBeUndefined()
      const coarse = await run(warm)
      refreshUsageConfig({ inputProfile: true })
      const detailed = await run(prepareSdkObservation<Options>({ ...options,
        systemPromptSegments: [{ start: 0, end: append.length, category: 'knowledge', ref: 4 }],
      }, 'halo', 'session').options)
      const standalone = await run(options)
      expect(prompts).toHaveLength(3)
      expect(prompts[1]).toEqual(prompts[0])
      expect(prompts[2]).toEqual(prompts[0])
      expect(coarse.host).toBe(estimateTokens(append))
      expect(detailed.knowledge).toBe(coarse.host)
      expect(detailed.system).toBe(coarse.system)
      expect(standalone.system).toBe(coarse.system + coarse.host)
      expect(standalone.host).toBeUndefined()
    } finally { setSdkFrameObserver() }
  })

  it('uses Claude Code patch evidence but never reconstructs a diff for an overwrite', () => {
    const change = { filePath: 'fixture', originalFile: 'a\n', content: 'b\n' }
    expect(claudeFileUsage('Write', { tool_response: change }))
      .toEqual({ path: 'fixture', method: 'write', added: null, removed: null })
    expect(claudeFileUsage('Write', { tool_response: { ...change, structuredPatch: [{ lines: ['-a', '+b'] }] } }))
      .toMatchObject({ added: 1, removed: 1 })
    expect(claudeFileUsage('Write', { tool_response: { ...change, type: 'create', content: 'a\r\nb' } }))
      .toMatchObject({ added: 2, removed: 0 })
  })
})

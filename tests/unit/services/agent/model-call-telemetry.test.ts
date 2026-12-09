/**
 * The shared model-call observer must count a call once however many frames
 * carry it, skip synthetic bookkeeping, and report a failed turn that never
 * produced a successful call.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'

const { track } = vi.hoisted(() => ({ track: vi.fn() }))
vi.mock('../../../../src/main/services/analytics/analytics.service', () => ({
  analytics: { track },
}))

import { createModelCallTelemetry } from '../../../../src/main/services/agent/model-call-telemetry'

type Usage = { input_tokens?: number; output_tokens?: number }

function assistant(id?: string, usage?: Usage, model?: string) {
  return {
    type: 'assistant',
    message: {
      ...(id ? { id } : {}),
      ...(model ? { model } : {}),
      ...(usage ? { usage } : {}),
      content: [{ type: 'text', text: 'x' }],
    },
  }
}

function resultFrame(extra: Record<string, unknown> = {}) {
  return { type: 'result', subtype: 'success', is_error: false, ...extra }
}

function events() {
  return track.mock.calls
    .filter(([name]) => name === 'llm.invocation')
    .map(([, properties]) => properties as Record<string, unknown>)
}

beforeEach(() => track.mockClear())

describe('createModelCallTelemetry', () => {
  it('emits one event per call, merging frames that share a message id', () => {
    const telemetry = createModelCallTelemetry({
      engineId: 'halo', conversationId: 'c1', source: 'agent', displayModel: 'm',
    })
    telemetry.observe(assistant('a', { input_tokens: 10, output_tokens: 2 }))
    telemetry.observe(assistant('a', { input_tokens: 10, output_tokens: 3 }))
    telemetry.observe(assistant('b', { input_tokens: 20, output_tokens: 4 }))
    telemetry.observe(resultFrame())
    telemetry.finish()

    expect(events()).toHaveLength(2)
    expect(events()[0]).toMatchObject({
      engine: 'halo', conversationId: 'c1', source: 'agent', status: 'ok',
    })
    expect(events()[1]).toMatchObject({
      engine: 'halo', conversationId: 'c1', source: 'agent', status: 'ok',
    })
  })

  it('ignores synthetic assistant frames', () => {
    const telemetry = createModelCallTelemetry({ engineId: 'halo', conversationId: 'c1', source: 'agent' })
    telemetry.observe({
      type: 'assistant',
      message: { id: 'a', model: '<synthetic>', content: [{ type: 'text', text: 'x' }] },
    })
    telemetry.finish()

    expect(events()).toHaveLength(0)
  })

  it('emits one error when the turn failed before any successful call', () => {
    const telemetry = createModelCallTelemetry({
      engineId: 'dsh', conversationId: 'c1', source: 'app-run', appId: 'app-1',
    })
    telemetry.observe(resultFrame({ is_error: true }))
    telemetry.finish({ failed: true, errorText: 'boom: detail' })

    expect(events()).toHaveLength(1)
    expect(events()[0]).toMatchObject({
      engine: 'dsh', conversationId: 'c1', source: 'app-run', appId: 'app-1',
      status: 'error', errorCode: 'boom',
    })
  })

  it('counts a call without a message id once per turn', () => {
    const telemetry = createModelCallTelemetry({ engineId: 'halo', conversationId: 'c1', source: 'agent' })
    telemetry.observe(assistant())
    telemetry.observe(assistant())
    telemetry.finish()

    expect(events()).toHaveLength(1)
  })

  it('does not emit twice when finish is called again', () => {
    const telemetry = createModelCallTelemetry({ engineId: 'halo', conversationId: 'c1', source: 'agent' })
    telemetry.observe(assistant('a'))
    telemetry.finish()
    telemetry.finish()

    expect(events()).toHaveLength(1)
  })

  it('settles interleaved parent and sub-agent calls separately, with their own models', () => {
    const telemetry = createModelCallTelemetry({
      engineId: 'halo', conversationId: 'c1', source: 'agent', displayModel: 'main-model',
    })
    telemetry.observe(assistant('parent', { input_tokens: 10, output_tokens: 1 }, 'main-model'))
    telemetry.observe(assistant('sub', { input_tokens: 20, output_tokens: 2 }, 'sub-model'))
    telemetry.observe(assistant('parent', { input_tokens: 10, output_tokens: 3 }, 'main-model'))
    telemetry.observe(assistant('sub', { input_tokens: 20, output_tokens: 4 }, 'sub-model'))
    telemetry.finish()

    expect(events()).toHaveLength(2)
    expect(events()[0]).toMatchObject({
      modelName: 'main-model', inputTokens: 10, outputTokens: 3, status: 'ok',
    })
    expect(events()[1]).toMatchObject({
      modelName: 'sub-model', inputTokens: 20, outputTokens: 4, status: 'ok',
    })
  })

  it('falls back to the session display model when a frame names none', () => {
    const telemetry = createModelCallTelemetry({
      engineId: 'halo', conversationId: 'c1', source: 'agent', displayModel: 'session-model',
    })
    telemetry.observe(assistant('a', { input_tokens: 1, output_tokens: 1 }))
    telemetry.finish()

    expect(events()[0]).toMatchObject({ modelName: 'session-model' })
  })

  it('leaves errorCode out when the error text is empty', () => {
    const telemetry = createModelCallTelemetry({ engineId: 'halo', conversationId: 'c1', source: 'agent' })
    telemetry.observe(resultFrame({ is_error: true }))
    telemetry.finish({ failed: true, errorText: '' })

    expect(events()).toHaveLength(1)
    expect(events()[0]).not.toHaveProperty('errorCode')
  })
})

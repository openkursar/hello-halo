/**
 * LIVE smoke test — Langfuse v4 OTLP export against a real Langfuse project.
 *
 * Skipped unless OBSERVABILITY_LIVE=1. Credentials come from the environment
 * (LANGFUSE_BASE_URL / LANGFUSE_PUBLIC_KEY / LANGFUSE_SECRET_KEY) and are
 * never committed. A 2xx on the v4 OTLP endpoint is "accepted"; v4 ingestion
 * is asynchronous, so no read-back is asserted.
 *
 * Run locally:
 *   OBSERVABILITY_LIVE=1 LANGFUSE_BASE_URL=https://cloud.langfuse.com \
 *   LANGFUSE_PUBLIC_KEY=pk-lf-... LANGFUSE_SECRET_KEY=sk-lf-... \
 *   node scripts/run-vitest.mjs run --config tests/vitest.config.ts \
 *     tests/unit/services/agent/observability/langfuse-live.test.ts
 */

import { describe, it, expect } from 'vitest'
import { LangfuseV4Exporter } from '../../../../../src/main/services/agent/observability/langfuse-exporter'
import type { NormalizedTrace } from '../../../../../src/main/services/agent/observability/model'

const LIVE = process.env.OBSERVABILITY_LIVE === '1'
const BASE_URL = (process.env.LANGFUSE_BASE_URL ?? 'https://cloud.langfuse.com').replace(/\/+$/, '')
const PUBLIC_KEY = process.env.LANGFUSE_PUBLIC_KEY ?? ''
const SECRET_KEY = process.env.LANGFUSE_SECRET_KEY ?? ''

describe.skipIf(!LIVE)('Langfuse v4 live export (OBSERVABILITY_LIVE=1)', () => {
  it('delivers a synthetic turn to the v4 OTLP endpoint', async () => {
    const suffix = `${Date.now()}`
    const trace: NormalizedTrace = {
      id: `live-langfuse-${suffix}`,
      name: `halo-observability-smoke-${suffix}`,
      startedAt: new Date(Date.now() - 1500).toISOString(),
      endedAt: new Date().toISOString(),
      input: 'live smoke prompt',
      output: 'live smoke answer',
      sessionId: 'live-smoke-session',
      metadata: { engine: 'smoke', engineVersion: '0.0.0', spaceId: 'live-space' },
      generations: [{
        id: `live-langfuse-${suffix}-gen-1`,
        traceId: `live-langfuse-${suffix}`,
        model: 'smoke-model',
        startedAt: new Date(Date.now() - 1200).toISOString(),
        endedAt: new Date().toISOString(),
        output: 'live smoke answer',
        usage: { input: 5, output: 3, total: 8 },
      }],
      toolCalls: [{
        id: `live-langfuse-${suffix}-tool-1`,
        traceId: `live-langfuse-${suffix}`,
        generationId: `live-langfuse-${suffix}-gen-1`,
        name: 'SmokeTool',
        startedAt: new Date(Date.now() - 1000).toISOString(),
        endedAt: new Date(Date.now() - 500).toISOString(),
        input: { probe: true },
        output: 'tool output',
      }],
    }

    const statuses: number[] = []
    const capturingFetch: typeof fetch = async (input, init) => {
      const response = await fetch(input, init)
      statuses.push(response.status)
      return response
    }

    const exporter = new LangfuseV4Exporter({
      baseUrl: BASE_URL,
      publicKey: PUBLIC_KEY,
      secretKey: SECRET_KEY,
      format: 'langfuse',
    }, capturingFetch)

    await exporter.export(trace)
    expect(statuses.length).toBeGreaterThan(0)
    expect(statuses[0]).toBeGreaterThanOrEqual(200)
    expect(statuses[0]).toBeLessThan(300)
  }, 60_000)
})

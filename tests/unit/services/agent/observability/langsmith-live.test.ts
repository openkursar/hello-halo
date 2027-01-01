/**
 * LIVE smoke test — OTLP export against a real LangSmith workspace.
 *
 * Skipped unless OBSERVABILITY_LIVE=1. Credentials come from the environment
 * (LANGSMITH_ENDPOINT / LANGSMITH_API_KEY / LANGSMITH_PROJECT) and are never
 * committed.
 *
 * What it proves: LangSmith's ingestion layer persists the payload — the
 * service answers 200 on first delivery and 409 ("Duplicate run create
 * requests for the same run are not supported") on re-delivery of the same
 * ids. That idempotency rejection is the strongest machine-readable
 * confirmation available: the trace was parsed and stored.
 *
 * Note: on current LangSmith, OTLP-ingested spans are NOT returned by the
 * classic GET /api/v1/runs/query API (directly-POSTed runs are). Visual
 * confirmation lives in the LangSmith UI: project → Traces.
 *
 * Run locally:
 *   OBSERVABILITY_LIVE=1 LANGSMITH_ENDPOINT=https://api.smith.langchain.com \
 *   LANGSMITH_API_KEY=lsv2_... LANGSMITH_PROJECT=default \
 *   node scripts/run-vitest.mjs run --config tests/vitest.config.ts \
 *     tests/unit/services/agent/observability/langsmith-live.test.ts
 */

import { describe, it, expect } from 'vitest'
import { LangsmithExporter } from '../../../../../src/main/services/agent/observability/otlp-exporter'
import type { NormalizedTrace } from '../../../../../src/main/services/agent/observability/model'

const LIVE = process.env.OBSERVABILITY_LIVE === '1'
const ENDPOINT = (process.env.LANGSMITH_ENDPOINT ?? 'https://api.smith.langchain.com').replace(/\/+$/, '')
const API_KEY = process.env.LANGSMITH_API_KEY ?? ''
const PROJECT = process.env.LANGSMITH_PROJECT ?? 'default'

describe.skipIf(!LIVE)('LangSmith live export (OBSERVABILITY_LIVE=1)', () => {
  it('delivers a synthetic turn (200 first, 409 on identical redelivery)', async () => {
    const suffix = `${Date.now()}`
    const trace: NormalizedTrace = {
      id: `live-smoke-${suffix}`,
      name: `halo-observability-smoke-${suffix}`,
      startedAt: new Date(Date.now() - 1500).toISOString(),
      endedAt: new Date().toISOString(),
      input: 'live smoke prompt',
      output: 'live smoke answer',
      sessionId: 'live-smoke-session',
      metadata: { engine: 'smoke', engineVersion: '0.0.0', spaceId: 'live-space' },
      generations: [{
        id: `live-smoke-${suffix}-gen-1`,
        traceId: `live-smoke-${suffix}`,
        model: 'smoke-model',
        startedAt: new Date(Date.now() - 1200).toISOString(),
        endedAt: new Date().toISOString(),
        output: 'live smoke answer',
        usage: { input: 5, output: 3, total: 8 },
      }],
      toolCalls: [{
        id: `live-smoke-${suffix}-tool-1`,
        traceId: `live-smoke-${suffix}`,
        generationId: `live-smoke-${suffix}-gen-1`,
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

    const exporter = new LangsmithExporter({
      baseUrl: ENDPOINT,
      publicKey: PROJECT,
      secretKey: API_KEY,
      format: 'langsmith',
    }, capturingFetch)

    // First delivery: accepted (200/202).
    await exporter.export(trace)
    expect(statuses.length).toBeGreaterThan(0)
    expect(statuses[0]).toBeGreaterThanOrEqual(200)
    expect(statuses[0]).toBeLessThan(300)

    // Identical redelivery: LangSmith's run-ingest idempotency answers 409,
    // proving the first payload was parsed and persisted.
    await exporter.export(trace)
    expect(statuses).toContain(409)
  }, 60_000)
})

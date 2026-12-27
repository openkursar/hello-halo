/**
 * Observability — Langfuse v4 export target.
 *
 * Langfuse retired the v3 JSON ingestion API (`/api/public/ingestion`,
 * sunset 2026-11-16; Cloud off 2026-11-19), so the primary path speaks OTLP
 * like everything else: POST {host}/api/public/otel/v1/traces (OTLP over
 * HTTP, JSON; gRPC unsupported) with `x-langfuse-ingestion-version: 4`.
 *
 * Auth: `Authorization: Basic base64(publicKey:secretKey)` derives the
 * project from the key pair; when only a secret key is configured it falls
 * back to `Bearer <secretKey>`. Span conventions: the root span carries the
 * trace name and input/output; generation spans carry the gen_ai core
 * attributes (model, token usage) that v4 surfaces as generations, plus
 * additive halo.* cache details.
 *
 * Verification status: payload shape implemented from Langfuse's v4
 * OpenTelemetry and migration docs (2026-12-15); no live Langfuse Cloud test
 * is wired yet — the gated smoke in langfuse-live.test.ts covers it when
 * LANGFUSE_* env credentials are provided.
 */

import type { LangfuseObservabilityConfig } from '../../../../shared/types/observability'
import type { NormalizedTrace } from './model'
import { FETCH_TIMEOUT_MS, MAX_BATCH_BYTES, QueuedExporter, transportErrorCategory } from './queued-exporter'
import { preparePayload } from './otlp-payload'

/** Resolve global fetch at call time (respects runtime overrides / stubs). */
const defaultFetch: typeof fetch = (input, init) => fetch(input, init)

export class LangfuseV4Exporter extends QueuedExporter {
  readonly kind = 'langfuse' as const

  constructor(
    private readonly config: LangfuseObservabilityConfig,
    private readonly fetchImpl: typeof fetch = defaultFetch,
  ) {
    super()
  }

  private get baseUrl(): string {
    return (this.config.baseUrl ?? '').trim().replace(/\/+$/, '')
  }

  private authHeader(): string {
    // Basic (pk:sk) lets the server derive the project; a lone secret key
    // falls back to Bearer. Never log either form.
    if (this.config.publicKey) {
      return `Basic ${Buffer.from(`${this.config.publicKey}:${this.config.secretKey ?? ''}`, 'utf8').toString('base64')}`
    }
    return `Bearer ${this.config.secretKey ?? ''}`
  }

  protected prepare(trace: NormalizedTrace): unknown {
    return preparePayload(trace, 'langfuse-v4')
  }

  protected async send(bodyBytes: Buffer | null): Promise<boolean> {
    if (bodyBytes === null) return true // unshippable size: skip is terminal, see preparePayload
    try {
      const response = await this.fetchImpl(`${this.baseUrl}/api/public/otel/v1/traces`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: this.authHeader(),
          'x-langfuse-ingestion-version': '4',
        },
        body: bodyBytes.toString('utf8'),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      })
      if (response.status < 200 || response.status >= 300) {
        // 401 here is almost always an organization-level key used where a project key was required.
        console.warn('[Observability] export rejected', { exporter: this.kind, stage: 'langfuse-otlp-post', category: 'http-status', status: response.status })
        return false
      }
      // No read-back: v4 ingestion is asynchronous, and an immediate GET would
      // 404 accepted traces and drive spurious drops. 2xx is "synced".
      return true
    } catch (error) {
      // Safe diagnostics only — no raw transport error text (may include URLs/keys).
      console.warn('[Observability] export transport failure', { exporter: this.kind, stage: 'langfuse-otlp-post', category: transportErrorCategory(error) })
      return false
    }
  }
}

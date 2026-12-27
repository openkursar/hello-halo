/**
 * Observability — standard OTLP/HTTP and LangSmith export targets.
 *
 * `GenericOtlpExporter` posts a plain OTLP/HTTP trace request to
 * `{baseUrl}/v1/traces` — the standard signal path any OTLP collector
 * exposes — with no vendor-specific headers.
 *
 * `LangsmithExporter` targets LangSmith's OTLP endpoint
 * (`{baseUrl}/otel/v1/traces`) with its `x-api-key` and `Langsmith-Project`
 * headers. Auth mapping: secretKey -> x-api-key, publicKey -> project name
 * (an empty/blank stored value falls back to 'default' — never an empty
 * header).
 *
 * Delivery semantics (2xx = synced, bounded retry queue) live in
 * QueuedExporter; there is deliberately no read-back on either target.
 */

import type { LangfuseObservabilityConfig } from '../../../../shared/types/observability'
import type { NormalizedTrace } from './model'
import { FETCH_TIMEOUT_MS, MAX_BATCH_BYTES, QueuedExporter } from './queued-exporter'
import { preparePayload } from './otlp-payload'

abstract class OtlpHttpExporter extends QueuedExporter {
  constructor(
    protected readonly config: LangfuseObservabilityConfig,
    protected readonly fetchImpl: typeof fetch = defaultFetch,
  ) {
    super()
  }

  protected get baseUrl(): string {
    return (this.config.baseUrl ?? '').trim().replace(/\/+$/, '')
  }

  protected abstract endpoint(): string
  protected abstract headers(): Record<string, string>

  protected prepare(trace: NormalizedTrace): unknown {
    return preparePayload(trace, 'generic')
  }

  protected async send(bodyBytes: Buffer | null): Promise<boolean> {
    if (bodyBytes === null) return true // unshippable size: skip is terminal
    try {
      const response = await this.fetchImpl(this.endpoint(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...this.headers() },
        body: bodyBytes.toString('utf8'),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      })
      if (response.status < 200 || response.status >= 300) {
        console.warn('[Observability] export rejected', { exporter: this.kind, stage: 'otlp-post', category: 'http-status', status: response.status })
      }
      return response.status >= 200 && response.status < 300
    } catch (error) {
      // Safe diagnostics only: never log raw transport exception text (may include URLs/headers).
      const category = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')
        ? 'timeout'
        : error instanceof TypeError
          ? 'network'
          : 'transport'
      console.warn('[Observability] export transport failure', { exporter: this.kind, stage: 'otlp-post', category })
      return false
    }
  }
}

/** Standard OTLP/HTTP: POST {baseUrl}/v1/traces, no vendor headers. */
/** Resolve global fetch at call time (respects runtime overrides / stubs). */
const defaultFetch: typeof fetch = (input, init) => fetch(input, init)

export class GenericOtlpExporter extends OtlpHttpExporter {
  readonly kind = 'otlp' as const
  protected endpoint(): string {
    return `${this.baseUrl}/v1/traces`
  }
  protected headers(): Record<string, string> {
    return {}
  }
}

/** LangSmith OTLP: POST {baseUrl}/otel/v1/traces with x-api-key + project. */
export class LangsmithExporter extends OtlpHttpExporter {
  readonly kind = 'langsmith' as const
  protected endpoint(): string {
    return `${this.baseUrl}/otel/v1/traces`
  }
  protected headers(): Record<string, string> {
    return {
      'x-api-key': this.config.secretKey ?? '',
      'Langsmith-Project': this.config.publicKey?.trim() || 'default',
    }
  }
}

/**
 * Observability (Langfuse / OTLP) configuration — the settings contract shared
 * between the main process and the renderer.
 *
 * Scope resolution (two levels, higher wins):
 *   digital-human override (`InstalledApp.userOverrides.observabilityEnabled`)
 *   > global switch here > off.
 * Connection fields (baseUrl/keys/format) are global only; a digital-human
 * override only flips the switch for that digital human.
 */

/**
 * Export target. Langfuse retired its v3 JSON ingestion API in Nov 2026;
 * every target here is OTLP/HTTP with destination-specific endpoints and
 * headers. Legacy configs stored 'ingestion' — resolved as 'langfuse'.
 */
export type ObservabilityFormat = 'langfuse' | 'otlp' | 'langsmith'

export interface LangfuseObservabilityConfig {
  /** Master switch. Default off. */
  enabled?: boolean
  /**
   * Langfuse host (e.g. https://cloud.langfuse.com or a self-hosted
   * installation) or an OTLP-compatible host (e.g.
   * https://api.smith.langchain.com). Trimmed of trailing slash at use.
   */
  baseUrl?: string
  /**
   * Langfuse public key (pk-lf-...). In 'otlp' format it is sent as the
   * `Langsmith-Project` header (project name, e.g. "default").
   */
  publicKey?: string
  /**
   * Secret key (Langfuse sk-lf-... / LangSmith lsv2_...). Encrypted at rest
   * (gmcred:v2:) when credentialAtRestSafe is on. Masked to '***' on output
   * paths that serve remote clients (HTTP); the desktop renderer reads it
   * back in plaintext, following the existing credential convention (the
   * value must stay editable, and the sentinel round-trips through
   * `unmaskSentinels` on save). Never log it; diagnostics show at most the
   * public key's first 8 characters.
   */
  secretKey?: string
  /**
   * 'langfuse' (default) — Langfuse v4 OTLP: POST {baseUrl}/api/public/otel/v1/traces,
   * Basic (pk:sk) or Bearer (sk) auth, x-langfuse-ingestion-version: 4.
   * 'otlp' — generic OTLP/HTTP collector: POST {baseUrl}/v1/traces, no vendor headers.
   * 'langsmith' — LangSmith: POST {baseUrl}/otel/v1/traces with x-api-key +
   * Langsmith-Project headers.
   */
  format?: ObservabilityFormat
}

export interface ObservabilityConfig {
  langfuse?: LangfuseObservabilityConfig
}

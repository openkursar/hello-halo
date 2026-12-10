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

/** Wire format of the default exporter. */
export type ObservabilityFormat = 'ingestion' | 'otlp'

export interface LangfuseObservabilityConfig {
  /** Master switch. Default off. */
  enabled?: boolean
  /**
   * Langfuse host (e.g. http://10.32.32.77) or an OTLP-compatible host
   * (e.g. https://api.smith.langchain.com). Trimmed of trailing slash at use.
   */
  baseUrl?: string
  /**
   * Langfuse public key (pk-lf-...). In 'otlp' format it is sent as the
   * `Langsmith-Project` header (project name, e.g. "default").
   */
  publicKey?: string
  /**
   * Secret key (Langfuse sk-lf-... / LangSmith lsv2_...). Encrypted at rest
   * (gmcred:v2:) when credentialAtRestSafe is on and masked to '***' on every
   * output path. Never log it; diagnostics show at most the public key's
   * first 8 characters.
   */
  secretKey?: string
  /**
   * 'ingestion' (default) speaks Langfuse's POST /api/public/ingestion
   * (Basic auth, explicit semantics — the primary path).
   * 'otlp' speaks OTLP/JSON POST {baseUrl}/otel/v1/traces (x-api-key auth),
   * compatible with LangSmith and any OTLP/HTTP collector. The OTLP exporter
   * is the optional second channel; it is never the only path.
   */
  format?: ObservabilityFormat
}

export interface ObservabilityConfig {
  langfuse?: LangfuseObservabilityConfig
}

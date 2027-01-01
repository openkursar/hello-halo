/**
 * Shared observability destination validation — used by BOTH the renderer
 * settings surfaces and the main-process settings resolver, so every
 * configuration path (UI toggle, per-digital-human override, HTTP patch,
 * hand-edited config) enforces one contract.
 */

export type ObservabilityTargetFormat = 'langfuse' | 'otlp' | 'langsmith'

export type DestinationProblem = 'invalid-url' | 'http-not-loopback' | 'secret' | 'public-key' | 'project-header'

export interface DestinationFields {
  baseUrl: string
  publicKey: string
  secretKey: string
}

/** Literal loopback hostnames, including bracketed IPv6 as URL.hostname reports it. */
function isLoopbackHostname(hostname: string): boolean {
  const h = hostname.toLowerCase()
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]'
}

export function destinationProblems(fields: DestinationFields, format: ObservabilityTargetFormat): DestinationProblem[] {
  const problems: DestinationProblem[] = []
  const url = fields.baseUrl.trim()
  if (!url) {
    problems.push('invalid-url')
  } else {
    try {
      const parsed = new URL(url)
      if (!parsed.host) problems.push('invalid-url')
      else if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') problems.push('invalid-url')
      else if (parsed.protocol === 'http:' && !isLoopbackHostname(parsed.hostname)) problems.push('http-not-loopback')
    } catch {
      problems.push('invalid-url')
    }
  }
  if (format === 'otlp') return problems // an unauthenticated collector is valid
  if (!fields.secretKey.trim()) problems.push('secret')
  if (format === 'langfuse' && !fields.publicKey.trim()) problems.push('public-key')
  if (format === 'langsmith') {
    // Langsmith-Project is an HTTP header (Node Headers enforce ByteString:
    // char codes > 255 throw a ByteString TypeError before any network call).
    // Reject unsendable values explicitly at validation — never silently
    // redirect to 'default'.
    const project = fields.publicKey.trim()
    if (project && !isByteString(project)) problems.push('project-header')
  }
  return problems
}

/** True when every character fits in a Latin-1 ByteString header value (charCode <= 0xFF). */
export function isByteString(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    if (value.charCodeAt(i) > 0xff) return false
  }
  return true
}

/** True when the stored credential must NOT be forwarded (host or vendor changed). */
export function isDestinationChange(
  stored: { baseUrl?: string; format?: string },
  next: { baseUrl: string; format: string },
): boolean {
  const storedFormat = stored.format === 'otlp' || stored.format === 'langsmith' ? stored.format : 'langfuse'
  return storedFormat !== next.format || (stored.baseUrl ?? '').trim().replace(/\/+$/, '') !== next.baseUrl.trim().replace(/\/+$/, '')
}

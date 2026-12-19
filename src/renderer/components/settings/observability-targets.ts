/**
 * Shared destination validation for the observability settings surfaces
 * (global section + per-digital-human override). One set of rules, mirrored
 * by the main-process resolver: the generic OTLP target needs only a base
 * URL (a collector may not authenticate); vendor targets need their keys;
 * plain http:// is refused off literal loopback hosts.
 */

export type DestinationProblem = 'invalid-url' | 'http-not-loopback' | 'secret' | 'public-key'

export interface DestinationFields {
  baseUrl: string
  publicKey: string
  secretKey: string
}

export function destinationProblems(fields: DestinationFields, format: 'langfuse' | 'otlp' | 'langsmith'): DestinationProblem[] {
  const problems: DestinationProblem[] = []
  const url = fields.baseUrl.trim()
  if (!url) {
    problems.push('invalid-url')
  } else {
    try {
      const parsed = new URL(url)
      const loopback = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '::1'
      if (!parsed.host) problems.push('invalid-url')
      else if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') problems.push('invalid-url')
      else if (parsed.protocol === 'http:' && !loopback) problems.push('http-not-loopback')
    } catch {
      problems.push('invalid-url')
    }
  }
  if (format === 'otlp') return problems // nothing else required
  if (!fields.secretKey.trim()) problems.push('secret')
  if (format === 'langfuse' && !fields.publicKey.trim()) problems.push('public-key')
  return problems
}

/** True when the stored credential must NOT be forwarded (host or vendor changed). */
export function isDestinationChange(
  stored: { baseUrl?: string; format?: string },
  next: { baseUrl: string; format: string },
): boolean {
  const storedFormat = stored.format === 'otlp' || stored.format === 'langsmith' ? stored.format : 'langfuse'
  return storedFormat !== next.format || (stored.baseUrl ?? '').trim() !== next.baseUrl.trim()
}

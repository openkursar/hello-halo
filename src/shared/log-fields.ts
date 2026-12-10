/** Fields for log lines that name a request's target without anything that could carry a credential. */

/** The host and port of a URL; its path, query and any user info stay out. */
export function logHost(url: string | undefined | null): string {
  if (!url) return ''
  return URL.canParse(url) ? new URL(url).host : 'unparseable'
}

/**
 * The scheme and error code of a `WWW-Authenticate` challenge. Its other
 * parameters are free text a server may fill with anything, a credential
 * included, so they are never logged.
 */
export function logChallenge(header: string | null | undefined): string {
  const text = header?.trim()
  if (!text) return 'none'
  const scheme = /^(Bearer|Basic|Digest|Negotiate|NTLM|DPoP)(?=\s|,|$)/i.exec(text)?.[1]
  if (!scheme) return 'other'
  const code = /\berror\s*=\s*("?)(invalid_request|invalid_token|insufficient_scope)\1(?=\s*(?:,|$))/i.exec(text)?.[2]
  return code ? `${scheme} error=${code}` : scheme
}

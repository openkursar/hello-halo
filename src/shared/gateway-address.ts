/**
 * Where an OpenAI-compatible gateway lives, whichever way an account stores it:
 * the base URL or the chat endpoint a connection test normalised it to. Pure,
 * so the main process and the renderer decide "the same gateway" alike.
 */

import { trimPastedValue } from './pasted-value'

const ENDPOINT_SUFFIXES = ['/chat/completions', '/completions', '/responses']

/** The address without stray spaces, trailing slashes or its chat endpoint, and with a scheme as the chat path reads it. */
export function gatewayBaseUrl(url: string | undefined): string {
  let base = trimPastedValue(url ?? '').replace(/\/+$/, '')
  if (!base) return ''
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(base)) base = `http://${base}`
  for (const suffix of ENDPOINT_SUFFIXES) {
    if (base.endsWith(suffix)) return base.slice(0, -suffix.length).replace(/\/+$/, '')
  }
  // A chat endpoint cut short after its version still names the same gateway as the base ending there.
  return base.endsWith('/v1/chat') ? base.slice(0, -'/chat'.length) : base
}

/** Whether two stored addresses name the same gateway; an empty address names none. */
export function sameGatewayAddress(a: string | undefined, b: string | undefined): boolean {
  const base = gatewayBaseUrl(a)
  return base !== '' && base === gatewayBaseUrl(b)
}

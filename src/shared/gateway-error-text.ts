/**
 * The gateway's own words about a refusal, made safe to show: an error page is
 * boiled down to what it says, secrets are redacted, a stack trace and
 * credential-shaped fields are dropped, and the length is bounded.
 */

import { CREDENTIAL_FIELD_PATTERN, isCredentialField, ORIGIN_BOUND_HEADERS } from './credential-headers'

/** Room for a gateway's whole sentence: the part that says what to do usually comes last. */
const DEFAULT_MAX_LENGTH = 400
/** A page is read only this far; the words that matter come first, and a hostile page costs next to nothing. */
const MAX_PAGE_CHARS = 8_000
/** Only this much of a reply is scanned for stack frames and credential fields. */
const SCAN_LIMIT = 16_000
const REDACTED = '[REDACTED]'
/** Less of a key than this at the end of a text gives nothing away. */
const MIN_KEY_FRAGMENT = 4
/** Visible text longer than this is boilerplate (a server's stock page), so the title speaks for it. */
const SHORT_PAGE_CHARS = 200

const NAMED_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }

/** Where the text ends once the marks a cut leaves behind (whitespace, an ellipsis, "(truncated)") are set aside. */
function endBeforeCutMarks(text: string): number {
  let end = text.length
  for (let before = -1; before !== end;) {
    before = end
    while (end > 0 && /[\s…]/.test(text.charAt(end - 1))) end--
    if (text.endsWith('...', end)) end -= 3
    if (text.endsWith('(truncated)', end)) end -= '(truncated)'.length
  }
  return end
}

function truncate(text: string, maxLength: number): string {
  const characters = Array.from(text)
  return characters.length > maxLength ? `${characters.slice(0, maxLength - 1).join('')}…` : text
}

/**
 * Replaces the key wherever it appears, and the start of it where the text
 * ends: a reply cut short by an earlier stage can end in part of the key.
 * Redact before anything cuts, summarises or truncates a reply.
 */
export function redactApiKey(text: string, apiKey: string): string {
  if (!apiKey) return text
  const redacted = text.split(apiKey).join(REDACTED)
  const end = endBeforeCutMarks(redacted)
  const last = redacted.charAt(end - 1)
  for (let length = Math.min(apiKey.length - 1, end); length >= MIN_KEY_FRAGMENT; length--) {
    if (apiKey.charAt(length - 1) === last && redacted.startsWith(apiKey.slice(0, length), end - length)) {
      return `${redacted.slice(0, end - length)}${REDACTED}${redacted.slice(end)}`
    }
  }
  return redacted
}

const SOURCE_FILE = '(?:[cm]?[jt]sx?|java|kt|scala|groovy|py|rb|go|cs|php|rs)'

/** Standard stack-trace frames of JavaScript, Java and Python: how the server failed, not what it says. */
const STACK_FRAMES = [
  // `at fn (file.js:1:2)`, `at async fn (…)`, `at com.acme.Foo.bar(Foo.java:42)`
  new RegExp(`\\bat\\s+(?:async\\s+|new\\s+)?[^()\\n]{0,200}?\\s*\\((?:[^()\\n]*\\.${SOURCE_FILE}:\\d+(?::\\d+)?|<anonymous>|native)\\)`, 'gi'),
  new RegExp(`\\bat\\s+[^\\s()]+\\.${SOURCE_FILE}:\\d+(?::\\d+)?`, 'gi'),
  /\bat\s+[\w$.<>/]+\((?:Native Method|Unknown Source)\)/gi,
  /\.\.\.\s*\d+\s+(?:more|common frames omitted)/gi,
  /Traceback \(most recent call last\):/g,
  /File "[^"\n]{1,300}", line \d+(?:, in [\w<>.$]+)?/g,
]

const TOKEN_HEADERS = ORIGIN_BOUND_HEADERS.filter(name => name !== 'cookie').join('|')
const FIELD_SEPARATOR = String.raw`["']?[^\S\r\n]*[:=][^\S\r\n]*`
// Quoted values may contain spaces or escaped quotes; an unterminated value ends at the line break.
const QUOTED_VALUE = String.raw`"(?:[^"\\\r\n]|\\[^\r\n])*"?|'(?:[^'\\\r\n]|\\[^\r\n])*'?`
const CREDENTIAL_FIELDS: Array<[RegExp, string]> = [
  [new RegExp(String.raw`\b((?:${TOKEN_HEADERS})${FIELD_SEPARATOR})(?:(?:bearer|basic|digest|token)[^\S\r\n]+)?(?:${QUOTED_VALUE}|[^\s,;"']+)`, 'gi'), `$1${REDACTED}`],
  [new RegExp(String.raw`\b((?:set-cookie|cookie)${FIELD_SEPARATOR})(?:${QUOTED_VALUE}|\[REDACTED\]|[^\r\n"']*)`, 'gi'), `$1${REDACTED}`],
  // The scheme is anchored and bounded so a long dotted run is scanned once, not once per dot.
  [/(?<![a-z0-9+.-])([a-z][a-z0-9+.-]{0,31}:\/\/)[^\s/@?#]+@/gi, '$1'],
  [new RegExp(String.raw`([?&#;](?:${CREDENTIAL_FIELD_PATTERN})=)(?:\[REDACTED\])?[^\s&#"')>\]]*`, 'gi'), `$1${REDACTED}`],
]

function withoutTraceAndCredentials(text: string): string {
  let result = text
  for (const frame of STACK_FRAMES) result = result.replace(frame, ' ')
  for (const [field, replacement] of CREDENTIAL_FIELDS) result = result.replace(field, replacement)
  return result
}

/**
 * Redacts the key, drops stack frames and credential-shaped fields, drops
 * control characters, collapses whitespace and bounds the length; undefined
 * when nothing is left.
 */
export function sanitizeGatewayText(
  value: unknown,
  apiKey: string,
  maxLength = DEFAULT_MAX_LENGTH
): string | undefined {
  if (typeof value !== 'string') return undefined

  // Whatever whitespace collapses, a longer reply cannot matter; the slices bound the work on a huge one.
  const text = withoutTraceAndCredentials(redactApiKey(value, apiKey).slice(0, SCAN_LIMIT))
    .slice(0, maxLength * 4)
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

  return text ? truncate(text, maxLength) : undefined
}

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (entity, body: string) => {
    if (body[0] !== '#') return NAMED_ENTITIES[body.toLowerCase()] ?? entity
    const code = body[1].toLowerCase() === 'x' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10)
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ' '
  })
}

function redactKeys(text: string, keys: readonly string[]): string {
  for (const key of keys) text = redactApiKey(text, key)
  return text
}

function pageWords(text: string, keys: readonly string[]): string {
  // Decode before the second redaction, and redact before the summary can cut a credential in half.
  const words = redactKeys(decodeEntities(text), keys).replace(/[<>]/g, ' ')
  return sanitizeGatewayText(words, '', MAX_PAGE_CHARS) ?? ''
}

const TAG = /<(\/?)([a-z][a-z0-9-]*)/iy
/** Elements whose content is not words: the title is read apart, the rest is dropped. */
const WORDLESS = new Set(['title', 'style', 'script'])

/** The close of `</name>` at or after `from`, searched forward only; undefined when the page never closes it. */
function closingTag(lower: string, name: string, from: number): { start: number; next: number } | undefined {
  const needle = `</${name}`
  for (let at = lower.indexOf(needle, from); at >= 0; at = lower.indexOf(needle, at + needle.length)) {
    if (/^[\s>/]?$/.test(lower.charAt(at + needle.length))) {
      const close = lower.indexOf('>', at)
      return { start: at, next: close < 0 ? lower.length : close + 1 }
    }
  }
  return undefined
}

/**
 * The page's title and the words it shows, in one pass from the first
 * character to the last: a cursor only moves forward, and an element the page
 * never closes is searched for once, so a malformed page costs no more than a
 * tidy one of the same length.
 */
function readPage(source: string): { title: string; visible: string } {
  // Same length as the source, so positions found in it apply to both.
  const lower = source.replace(/[A-Z]/g, letter => String.fromCharCode(letter.charCodeAt(0) + 32))
  const words: string[] = []
  const unclosed = new Set<string>()
  let title = ''
  let titled = false
  let inHead = false
  let at = 0

  while (at < source.length) {
    const open = source.indexOf('<', at)
    if (open < 0) {
      if (!inHead) words.push(source.slice(at))
      break
    }
    if (!inHead) words.push(source.slice(at, open))

    if (source.startsWith('<!--', open)) {
      const close = source.indexOf('-->', open + 4)
      if (close < 0) break
      at = close + 3
      continue
    }

    TAG.lastIndex = open
    const tag = TAG.exec(source)
    const close = source.indexOf('>', open)
    if (!tag) {
      // A declaration or instruction is skipped whole; a bare `<` is just a character.
      if (/^[!?]/.test(source.charAt(open + 1))) {
        if (close < 0) break
        at = close + 1
      } else {
        if (!inHead) words.push(' ')
        at = open + 1
      }
      continue
    }
    if (close < 0) break
    at = close + 1

    const name = tag[2].toLowerCase()
    const closing = tag[1] === '/'
    if (name === 'head') inHead = !closing
    if (closing || source.charAt(close - 1) === '/' || !WORDLESS.has(name)) {
      if (!inHead) words.push(' ')
      continue
    }

    // The words of this element, if the page closes it.
    if (unclosed.has(name)) continue
    const end = closingTag(lower, name, at)
    if (!end) {
      unclosed.add(name)
      // Script and style that never end are code to the end of the page; a title that never ends is just a tag.
      if (name !== 'title') break
      continue
    }
    if (name === 'title' && !titled) {
      title = source.slice(at, end.start)
      titled = true
    }
    at = end.next
  }
  return { title, visible: words.join(' ') }
}

function pageSummary(page: string, keys: readonly string[]): string | undefined {
  const source = redactKeys(page, keys).slice(0, MAX_PAGE_CHARS)
  const read = readPage(source)
  const title = pageWords(read.title, keys)
  const visible = pageWords(read.visible, keys)

  if (!visible) return title || undefined
  if (title && visible.length > SHORT_PAGE_CHARS) return title
  return truncate(visible, SHORT_PAGE_CHARS)
}

/** Whether a reply is an HTML or XML page rather than a message. */
export function isMarkupReply(reply: string): boolean {
  return /^\s*<[!?a-z]/i.test(reply)
}

/**
 * A reply as words: an error page becomes its short summary
 * (`HTTP Status 404 – Not Found`, `403 Forbidden Request forbidden by …`),
 * anything else comes back as it was. Undefined for a page with no text.
 * Summarising cuts the page, so the key it may echo is redacted first.
 */
export function replyAsText(reply: string, apiKey = ''): string | undefined {
  return isMarkupReply(reply) ? pageSummary(reply, [apiKey]) : reply
}

function fieldsOf(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' ? value as Record<string, unknown> : undefined
}

function errorReason(value: unknown, depth = 0): string | undefined {
  if (typeof value === 'string') return value
  const fields = fieldsOf(value)
  if (!fields || depth >= 4) return undefined
  return errorReason(fields.message, depth + 1) ?? errorReason(fields.detail, depth + 1) ?? errorReason(fields.error, depth + 1)
}

/** Read an already decoded error envelope without exposing diagnostics or echoed request credentials. */
export function gatewayErrorMessage(value: unknown, keys: readonly string[]): string | undefined {
  const reason = errorReason(fieldsOf(value)?.error) ?? errorReason(value)
  if (!reason) return
  const text = isMarkupReply(reason) ? pageSummary(reason, keys) : redactKeys(reason, keys)
  return sanitizeGatewayText(text, '')
}

function safeJsonBody(parsed: unknown, apiKey: string): string | undefined {
  try {
    return JSON.stringify(parsed, (key, value) => {
      if (isCredentialField(key)) return REDACTED
      if (typeof value === 'string') return sanitizeGatewayText(replyAsText(value, apiKey), apiKey) ?? ''
      // A gateway can echo the key as a field name as well as a value.
      if (apiKey && value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).some(name => name.includes(apiKey))) {
        return Object.fromEntries(Object.entries(value).map(([name, child]) => [redactApiKey(name, apiKey), child]))
      }
      return value
    })
  } catch {
    // Excessively nested replies cannot be serialized. The caller can still return the safe reason.
    return undefined
  }
}

/** Raw fields for local policy decisions. Only formatGatewayError's result is safe to relay or log. */
export function parseGatewayError(body: string) {
  let json: unknown
  try {
    json = JSON.parse(body)
  } catch {
    return { json: undefined, reason: body }
  }
  const root = fieldsOf(json)
  const error = fieldsOf(root?.error)
  return {
    json,
    type: error?.type,
    code: error?.code,
    envelopeType: root?.type,
    envelopeCode: root?.code,
    reason: errorReason(root?.error) ?? errorReason(json),
  }
}

/** A passthrough caller gets the safe JSON shape, or plain text; a markup page uses the normal error envelope. */
export function formatGatewayError(raw: ReturnType<typeof parseGatewayError>, apiKey: string, options?: { passthrough: boolean }): { type?: string; message?: string; body?: string } {
  const { reason } = raw
  const message = reason === undefined ? undefined : sanitizeGatewayText(replyAsText(reason, apiKey), apiKey)
  const type = sanitizeGatewayText(raw.type, apiKey)
  if (!options?.passthrough) return { type, message }
  if (raw.json !== undefined) return { type, message, body: safeJsonBody(raw.json, apiKey) }
  return { type, message, body: reason && isMarkupReply(reason) ? undefined : message ?? '' }
}

export function readGatewayError(body: string, apiKey: string): { type?: string; message?: string } {
  return formatGatewayError(parseGatewayError(body), apiKey)
}

/**
 * Semantic Versioning 2.0.0 precedence (semver.org §11), strict.
 *
 * One reading of version order for code that decides what to install or
 * offer. Strict means the spec's grammar: no leading `v`, no leading zeros in
 * numeric identifiers, no empty identifiers. Build metadata (`+…`) is
 * accepted and ignored for precedence. Renderer-safe: no Node or Electron.
 *
 * - `compareSemver` throws on a string that is not semver, so a caller never
 *   orders versions on a guess; validate untrusted input with `isSemver` first.
 * - `orderSemver` is the same precedence as a total order for stored
 *   versions: anything that is not semver ranks below every version, so one
 *   unreadable record never breaks a list or a pick of the highest.
 * - `meetsMinimumVersion` accepts a partial minimum (`18`, `18.2`), as
 *   runtime requirements are usually written, and answers false for anything
 *   unreadable.
 */

export interface ParsedSemver {
  major: number
  minor: number
  patch: number
  /** Dot-separated prerelease identifiers; empty for a release. */
  prerelease: string[]
}

const NUMERIC = '0|[1-9]\\d*'
const PRERELEASE_ID = `(?:${NUMERIC}|\\d*[A-Za-z-][0-9A-Za-z-]*)`
const SEMVER = new RegExp(
  `^(${NUMERIC})\\.(${NUMERIC})\\.(${NUMERIC})` +
  `(?:-(${PRERELEASE_ID}(?:\\.${PRERELEASE_ID})*))?` +
  '(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$',
)
const PARTIAL_MINIMUM = /^(0|[1-9]\d*)(?:\.(0|[1-9]\d*))?(?:\.(0|[1-9]\d*))?$/

/** Parse a strict semver string; null when it is not one. */
export function parseSemver(raw: string): ParsedSemver | null {
  if (typeof raw !== 'string' || raw.length > 256) return null
  const match = SEMVER.exec(raw)
  if (!match) return null
  const parts = [match[1], match[2], match[3]].map(Number)
  if (!parts.every(Number.isSafeInteger)) return null
  return { major: parts[0], minor: parts[1], patch: parts[2], prerelease: match[4] ? match[4].split('.') : [] }
}

export function isSemver(raw: string): boolean {
  return parseSemver(raw) !== null
}

function compareIdentifiers(a: string, b: string): number {
  const aNumeric = /^\d+$/.test(a)
  const bNumeric = /^\d+$/.test(b)
  if (aNumeric && bNumeric) {
    // Compared by length first so identifiers beyond the safe integer range still order.
    if (a.length !== b.length) return a.length < b.length ? -1 : 1
    return a < b ? -1 : a > b ? 1 : 0
  }
  if (aNumeric) return -1
  if (bNumeric) return 1
  return a < b ? -1 : a > b ? 1 : 0
}

function compareParsed(a: ParsedSemver, b: ParsedSemver): number {
  if (a.major !== b.major) return a.major < b.major ? -1 : 1
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1
  // A release outranks every prerelease of the same version.
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0
  if (a.prerelease.length === 0) return 1
  if (b.prerelease.length === 0) return -1
  for (let i = 0; i < Math.min(a.prerelease.length, b.prerelease.length); i++) {
    const order = compareIdentifiers(a.prerelease[i], b.prerelease[i])
    if (order !== 0) return order
  }
  return a.prerelease.length === b.prerelease.length ? 0 : a.prerelease.length < b.prerelease.length ? -1 : 1
}

/** Negative when `a` precedes `b`, 0 when equal in precedence, positive when it follows. Throws on non-semver. */
export function compareSemver(a: string, b: string): number {
  const left = parseSemver(a)
  const right = parseSemver(b)
  if (!left) throw new Error(`Not a semantic version: ${JSON.stringify(a)}`)
  if (!right) throw new Error(`Not a semantic version: ${JSON.stringify(b)}`)
  return compareParsed(left, right)
}

/** `compareSemver` that never throws: a non-semver string ranks below every semver one. */
export function orderSemver(a: string, b: string): number {
  const left = parseSemver(a)
  const right = parseSemver(b)
  if (left && right) return compareParsed(left, right)
  if (left) return 1
  if (right) return -1
  return a < b ? -1 : a > b ? 1 : 0
}

/**
 * Whether `version` is at or above `minimum`. A partial minimum has its
 * missing parts as 0 (`18` = `18.0.0`); a prerelease of that version does not
 * meet it. False when either is unreadable.
 */
export function meetsMinimumVersion(version: string, minimum: string): boolean {
  const current = parseSemver(version)
  if (!current) return false
  const partial = PARTIAL_MINIMUM.exec(minimum)
  const required = partial
    ? { major: Number(partial[1]), minor: Number(partial[2] ?? 0), patch: Number(partial[3] ?? 0), prerelease: [] }
    : parseSemver(minimum)
  return required !== null && compareParsed(current, required) >= 0
}

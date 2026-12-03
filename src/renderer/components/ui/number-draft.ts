/**
 * Text-to-number rules for `NumberInput`, kept apart so they are testable
 * without a DOM.
 */

function parseWholeNumber(text: string): number | null {
  if (text.trim() === '') return null
  const value = Number(text)
  return Number.isSafeInteger(value) ? value : null
}

/** The number to report while typing, or null while the text is empty or not an accepted number yet. */
export function readWholeNumber(text: string, min = 1, max = Number.MAX_SAFE_INTEGER): number | null {
  const value = parseWholeNumber(text)
  return value !== null && value >= min && value <= max ? value : null
}

/**
 * The value a field keeps when editing ends: a whole number brought within the
 * bounds, or the value it held before editing when the text is empty or not a
 * whole number.
 */
export function settleWholeNumber(text: string, valueBefore: number, min = 1, max = Number.MAX_SAFE_INTEGER): number {
  const value = parseWholeNumber(text)
  return value === null ? valueBefore : Math.min(max, Math.max(min, value))
}

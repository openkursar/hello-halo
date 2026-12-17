import { createHash } from 'crypto'

/** A retry or replay must identify the same logical event as the live report. */
export function analyticsEventId(...parts: readonly (string | number | undefined | null)[]): string {
  return createHash('sha256')
    .update(parts.map(part => part ?? '').join('\u0000'))
    .digest('hex')
    .slice(0, 32)
}

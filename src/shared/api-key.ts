/**
 * The one form of an API key Halo sends as a bearer token. A key never holds
 * whitespace or invisible format characters, yet a key copied from a document
 * often arrives padded with them (a zero-width space in front, a word joiner
 * behind). Every path that uses a key — reading its model list, testing the
 * connection, saving it, chatting with it — goes through this, so a key that
 * reads a list is the very key the chat sends.
 */

// White_Space plus the format characters (Cf: zero-width space and joiners, word joiner, BOM, …).
const outerPadding = /^[\p{White_Space}\p{Cf}]+|[\p{White_Space}\p{Cf}]+$/gu

export function normalizeApiKey(value: string | undefined | null): string {
  return typeof value === 'string' ? value.replace(outerPadding, '') : ''
}

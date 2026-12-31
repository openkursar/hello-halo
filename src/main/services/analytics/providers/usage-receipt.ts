import type { UsageBatch, UsageGrant, UsageTelemetrySendResult } from './usage-batch'

const MAX_RECEIPT_BYTES = 48 * 1024

async function readReceipt(response: Response, signal: AbortSignal) {
  const reader = response.body?.getReader()
  if (!reader) return null
  const cancel = () => { void reader.cancel().catch(() => {}) }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    let length = 0
    const chunks: Buffer[] = []
    while (!signal.aborted) {
      const { value, done } = await reader.read()
      if (done) return length ? JSON.parse(Buffer.concat(chunks).toString()) : null
      length += value.byteLength
      if (length > MAX_RECEIPT_BYTES) {
        cancel()
        return null
      }
      chunks.push(Buffer.from(value))
    }
    return null
  } finally {
    signal.removeEventListener('abort', cancel)
    reader.releaseLock()
  }
}

function retryAfter(value: string | null) {
  if (!value) return undefined
  const delay = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now()
  return Number.isSafeInteger(delay) && delay > 0 ? delay : undefined
}

export async function verifyReceipt(response: Response, batch: UsageBatch, ack: UsageGrant['ack'], signal: AbortSignal): Promise<UsageTelemetrySendResult> {
  const { status } = response
  if (!response.ok || ack === 'legacy') {
    void response.body?.cancel().catch(() => {})
    if (response.ok) return 'accepted'
    const retryAfterMs = retryAfter(response.headers.get('retry-after'))
    return { kind: status === 408 || status === 425 || status === 429 || status >= 500 ? 'retry' : 'rejected', status,
      ...(retryAfterMs && { retryAfterMs }) }
  }
  const result = await readReceipt(response, signal)
  if (signal.aborted) return 'cancelled'
  if (!result || result.version !== 2 || result.batchId !== batch.batchId) return { kind: 'retry', status }
  if (ack === 'atomic') return result.accepted === true ? 'accepted' : { kind: 'retry', status }
  if (!Array.isArray(result.accepted) || result.accepted.length > batch.keys.length) return { kind: 'retry', status }
  const expected = new Map(batch.keys.map(({ eventId, revision }) => [eventId, revision]))
  const seen = new Set<string>()
  for (const item of result.accepted) {
    if (!item || typeof item.eventId !== 'string' || !expected.has(item.eventId) ||
        expected.get(item.eventId) !== item.revision || seen.has(item.eventId)) return { kind: 'retry', status }
    seen.add(item.eventId)
  }
  const accepted = batch.keys.findIndex(key => !seen.has(key.eventId))
  return accepted === -1 ? 'accepted' : { kind: 'retry', status, accepted }
}

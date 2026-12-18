import { randomUUID } from 'node:crypto'

// Only an active bridge upgrade can supply a display identity. A loopback
// proxy forwarding arbitrary browser headers must not be able to invent one.
const pending = new Map<string, { account?: string; agent: string }>()

export function registerRelayViewer(encoded: unknown, agent: unknown) {
  const ref = randomUUID()
  const value = typeof encoded === 'string' && /^[\w-]{1,342}$/.test(encoded)
    ? Buffer.from(encoded, 'base64url').toString('utf8') : ''
  const account = value.trim() && !/[\p{Cc}\p{Cf}\uFFFD]/u.test(value) ? value : undefined
  pending.set(ref, { account, agent: typeof agent === 'string' ? agent.slice(0, 512) : '' })
  return { ref, dispose: () => pending.delete(ref) }
}

export function takeRelayViewer(ref: string) {
  const viewer = pending.get(ref)
  pending.delete(ref)
  return viewer
}

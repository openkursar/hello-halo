import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

// Only the active desktop bridge knows the pairing secret. A session also
// depends on the current access code, so changing either invalidates it.
let active: Buffer | undefined
export function attachRelaySigningKey(pairingSecret: string): () => void {
  const key = Buffer.from(pairingSecret)
  active = key
  return () => {
    if (active === key) active = undefined
    key.fill(0)
  }
}

function sign(nonce: string, password: string): string | undefined {
  if (!active || !password) return undefined
  const mac = createHmac('sha256', active).update('halo-browser-v1:').update(nonce).update(':').update(password).digest('hex')
  return `rb1.${nonce}.${mac}`
}

export function issueRelaySession(password: string): string | undefined {
  return sign(randomBytes(32).toString('hex'), password)
}

export function validRelaySession(value: string, password: string | null): boolean {
  if (!password || !/^rb1\.[a-f0-9]{64}\.[a-f0-9]{64}$/.test(value)) return false
  const expected = sign(value.slice(4, 68), password)
  return !!expected && timingSafeEqual(Buffer.from(value), Buffer.from(expected))
}

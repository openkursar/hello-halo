import { X509Certificate } from 'node:crypto'
import { request } from 'node:https'
import { getCACertificates } from 'node:tls'
import type { ProductConfig } from '../../foundation/product-config'

export type RelayTrust = NonNullable<ProductConfig['relayTrust']>

// Distribution policy only. Never read trust material from a user profile or ticket.
export function relayCA(policy: RelayTrust, endpoint: URL): string[] {
  if (endpoint.protocol !== 'https:' || endpoint.href !== new URL(policy.serverUrl).href) {
    throw Error('Invalid Relay trust policy')
  }
  // Snapshot once per client start. Both connections use exactly these roots.
  if (policy.caPem === undefined) {
    const roots = new Set([...getCACertificates('default'), ...getCACertificates('system')])
    if (!roots.size) throw Error('No trusted Relay roots available')
    return [...roots]
  }
  const root = new X509Certificate(policy.caPem)
  if (!root.ca || !root.checkIssued(root) || !root.verify(root.publicKey) ||
      policy.caPem.replace(/\r/g, '').trim() !== root.toString().trim()) {
    throw Error('Invalid Relay trust policy')
  }
  return [root.toString()]
}

// No global agent, redirects, cookie jar or implicit trust expansion. Control replies are tiny.
export function postRelay(url: string, signal: AbortSignal, body: URLSearchParams, ca: string[], token?: string): Promise<Response> {
  return new Promise((resolve, reject) => {
    const req = request(url, {
      method: 'POST', agent: false, ca, rejectUnauthorized: true, signal,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...(token ? { Authorization: `Bearer ${token}` } : {}) }
    }, res => {
      const chunks: Buffer[] = []
      let size = 0
      res.on('error', reject)
      res.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > 65536) res.destroy(Error('Oversized Relay response'))
        else chunks.push(chunk)
      })
      res.on('end', () => {
        const status = res.statusCode ?? 0
        if (!res.complete || status < 200 || status > 599 || (status >= 300 && status < 400)) {
          reject(Error('Invalid Relay response'))
          return
        }
        resolve(new Response(status === 204 || status === 205 ? null : Buffer.concat(chunks), { status }))
      })
    })
    req.on('error', reject)
    req.end(body.toString())
  })
}

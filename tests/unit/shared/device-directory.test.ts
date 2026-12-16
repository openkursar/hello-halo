/**
 * Device-directory protocol tests — against a REAL standalone test provider.
 *
 * This is the "independent provider" flynn's acceptance asked for: a tiny
 * HTTP server that implements ONLY the two v1 operations (GET devices, POST
 * select) and serves a page carrying the discovery meta tag — no relay
 * code, no other endpoints. It proves a third party can interoperate from
 * the spec alone.
 *
 * Cover:
 *  - discovery resolves a relative content URL behind a path prefix
 *    (non-root mount) and preserves the prefix
 *  - no meta tag -> discoverDirectoryUrl returns null (no probing)
 *  - validation accepts the contract shape and rejects malformed bodies
 *  - select: A -> B switch returns 204 and updates the session's routing;
 *    a failed select leaves the session on A
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import http from 'http'
import type { AddressInfo } from 'net'
import {
  discoverDirectoryUrl,
  validateDeviceDirectory,
} from '../../../src/shared/remote-device-directory'

/** Two in-memory devices; `current` is the routed one. */
const state = { current: 'device-a' }
const devices = [
  { id: 'device-a', name: 'Laptop A', online: true },
  { id: 'device-b', name: 'Office B', online: true },
  { id: 'device-c', name: 'Home C', online: false },
]

it('keeps optional display parts without requiring them from independent providers', () => {
  const entry = { ...devices[0], hostname: 'Laptop', productName: 'Halo', suffix: ' · 1234567' }
  const result = validateDeviceDirectory({ currentDeviceId: '', devices: [entry, { ...devices[1], suffix: 7 }, devices[2]] })
  expect(result?.devices).toEqual([entry, devices[1], devices[2]])
})

let providerServer: http.Server | null = null
let providerUrl = ''

/**
 * The test provider. Serves everything under a NON-ROOT prefix `/prefix/`
 * so the path-prefix handling in discovery is exercised for real:
 *   GET  /prefix/            -> page with the meta tag
 *   GET  /prefix/api/devices -> directory JSON
 *   POST /prefix/api/select  -> 204 / 409
 * Nothing else — this is a conforming-but-minimal provider.
 */
beforeAll(async () => {
  providerServer = http.createServer((req, res) => {
    const url = req.url ?? ''
    if (url === '/prefix/' || url === '/prefix') {
      res.writeHead(200, { 'Content-Type': 'text/html' })
      res.end(`<!DOCTYPE html><html><head>
        <meta name="halo-device-directory-v1" content="./api/">
      </head><body>provider page</body></html>`)
      return
    }
    if (url === '/prefix/api/devices') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        currentDeviceId: state.current,
        devices,
      }))
      return
    }
    if (url === '/prefix/api/select' && req.method === 'POST') {
      let body = ''
      req.on('data', (c) => { body += c })
      req.on('end', () => {
        let deviceId = ''
        try { deviceId = JSON.parse(body).deviceId } catch { /* malformed */ }
        const target = devices.find(d => d.id === deviceId)
        if (!target || !target.online) {
          // Switch did not happen; session stays on the current device.
          res.writeHead(409).end()
          return
        }
        state.current = deviceId
        res.writeHead(204).end()
      })
      return
    }
    res.writeHead(404).end()
  })
  await new Promise<void>((resolve) => {
    providerServer!.listen(0, '127.0.0.1', () => {
      const { port } = providerServer!.address() as AddressInfo
      providerUrl = `http://127.0.0.1:${port}/prefix/`
      resolve()
    })
  })
})

afterAll(async () => {
  await new Promise<void>((resolve) => providerServer?.close(() => resolve()))
})

/** Minimal DOM shim: enough for discoverDirectoryUrl (meta + baseURI). */
function fakeDoc(html: string, baseHref: string): Document {
  const metaMatch = html.match(/<meta\s+name="halo-device-directory-v1"\s+content="([^"]*)"/)
  return {
    baseURI: baseHref,
    querySelector: (sel: string) =>
      sel.includes('halo-device-directory-v1') && metaMatch
        ? { getAttribute: (_n: string) => metaMatch[1] }
        : null,
  } as unknown as Document
}

describe('device directory discovery', () => {
  it('resolves the meta content relative to a non-root page URL, preserving the prefix', () => {
    const pageUrl = `${providerUrl}` // .../prefix/
    const doc = fakeDoc('<meta name="halo-device-directory-v1" content="./api/">', pageUrl)
    const base = discoverDirectoryUrl(doc)
    expect(base).toBeTruthy()
    expect(base!).toContain('/prefix/api/')
    // Composes correctly with the endpoints:
    expect(`${base}devices`).toBe(`${providerUrl}api/devices`)
  })

  it('returns null when the page declares no directory (no entry point, no probing)', () => {
    const doc = fakeDoc('<html><head></head></html>', 'https://example.org/app/')
    expect(discoverDirectoryUrl(doc as Document)).toBeNull()
  })

  it('appends the missing trailing slash so endpoint composition is uniform', () => {
    const doc = fakeDoc('<meta name="halo-device-directory-v1" content="/api">', 'https://x/p/')
    expect(discoverDirectoryUrl(doc as Document)).toBe('https://x/api/')
  })
})

describe('device directory validation', () => {
  it('accepts the contract shape', () => {
    const dir = validateDeviceDirectory({
      currentDeviceId: 'device-a',
      devices: [{ id: 'device-a', name: 'A', online: true }],
    })
    expect(dir).toEqual({
      currentDeviceId: 'device-a',
      devices: [{ id: 'device-a', name: 'A', online: true }],
    })
  })

  it('rejects malformed bodies: non-array devices', () => {
    expect(validateDeviceDirectory({ currentDeviceId: null, devices: {} })).toBeNull()
  })

  it('rejects malformed bodies: missing device fields', () => {
    expect(validateDeviceDirectory({ devices: [{ id: 'a', name: 'A' }] })).toBeNull() // no online
    expect(validateDeviceDirectory({ devices: [{ id: '', name: 'A', online: true }] })).toBeNull() // empty id
    expect(validateDeviceDirectory({ devices: [{ id: 'a', online: true }] })).toBeNull() // no name
  })
})

describe('device directory against the standalone provider', () => {
  it('GET devices returns the contract shape from a non-root mount', async () => {
    const doc = fakeDoc('<meta name="halo-device-directory-v1" content="./api/">', providerUrl)
    const base = discoverDirectoryUrl(doc)!
    const res = await fetch(`${base}devices`)
    expect(res.status).toBe(200)
    const dir = validateDeviceDirectory(await res.json())
    expect(dir).not.toBeNull()
    expect(dir!.currentDeviceId).toBe('device-a')
    expect(dir!.devices).toHaveLength(3)
    expect(dir!.devices.find(d => d.id === 'device-c')!.online).toBe(false)
  })

  it('select A -> B answers 204 and moves the session; a failed select leaves it on the current device', async () => {
    const doc = fakeDoc('<meta name="halo-device-directory-v1" content="./api/">', providerUrl)
    const base = discoverDirectoryUrl(doc)!

    // Successful switch A -> B.
    const ok = await fetch(`${base}select`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: 'device-b' }),
    })
    expect(ok.status).toBe(204)
    const after = validateDeviceDirectory(await (await fetch(`${base}devices`)).json())
    expect(after!.currentDeviceId).toBe('device-b')

    // Failed switch (offline device) — session must stay on B.
    const fail = await fetch(`${base}select`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: 'device-c' }), // offline
    })
    expect(fail.ok).toBe(false)
    const still = validateDeviceDirectory(await (await fetch(`${base}devices`)).json())
    expect(still!.currentDeviceId).toBe('device-b')
  })
})

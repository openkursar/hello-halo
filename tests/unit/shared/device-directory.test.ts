// Exercise directory v1 against a standalone provider without relay code.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import http from 'http'
import type { AddressInfo } from 'net'
import {
  discoverDirectoryUrl,
  validateDeviceDirectory,
} from '../../../src/shared/remote-device-directory'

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

// Mount below the root to catch lost reverse-proxy prefixes.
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
    const pageUrl = `${providerUrl}`
    const doc = fakeDoc('<meta name="halo-device-directory-v1" content="./api/">', pageUrl)
    const base = discoverDirectoryUrl(doc)
    expect(base).toBeTruthy()
    expect(base!).toContain('/prefix/api/')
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
    expect(validateDeviceDirectory({ devices: [{ id: 'a', name: 'A' }] })).toBeNull()
    expect(validateDeviceDirectory({ devices: [{ id: '', name: 'A', online: true }] })).toBeNull()
    expect(validateDeviceDirectory({ devices: [{ id: 'a', online: true }] })).toBeNull()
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

    const ok = await fetch(`${base}select`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: 'device-b' }),
    })
    expect(ok.status).toBe(204)
    const after = validateDeviceDirectory(await (await fetch(`${base}devices`)).json())
    expect(after!.currentDeviceId).toBe('device-b')

    const fail = await fetch(`${base}select`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: 'device-c' }),
    })
    expect(fail.ok).toBe(false)
    const still = validateDeviceDirectory(await (await fetch(`${base}devices`)).json())
    expect(still!.currentDeviceId).toBe('device-b')
  })
})

/**
 * The self-API listener's own middleware order, over a real socket: the body
 * parsers, the encoding refusal and the auth gate exactly as `buildApp` wires
 * them. Only the route registrar is replaced, by handlers that echo the body.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import type { Server } from 'http'

vi.mock('../../../../src/main/services/api-ref/resource-path', () => ({
  readApiRefJson: (file: string) => {
    const routes = [
      { method: 'POST', path: '/api/apps/:appId/echo', group: 'digital-human' },
      { method: 'POST', path: '/api/skills/save', group: 'store' },
    ]
    return file === 'scope.json' || file === 'routes.json' ? routes : null
  },
  getApiRefPath: () => '/tmp/api-ref/index.txt',
  readApiRefFile: () => null,
}))
vi.mock('../../../../src/main/http/routes', () => ({
  registerApiRoutes: (app: import('express').Express) => {
    app.post('/api/apps/:appId/echo', (req, res) => res.json({ success: true, data: req.body }))
    app.post('/api/skills/save', (req, res) => res.json({ success: true, data: req.body }))
  },
}))
vi.mock('../../../../src/main/foundation/logging', () => ({ isDeveloperMode: () => false }))

import { buildApp } from '../../../../src/main/http/self-api/server'
import { issueSelfApiToken, resetSelfApiTokens } from '../../../../src/main/http/self-api/token-store'
import { resetScopeCache } from '../../../../src/main/http/self-api/scope'

let server: Server
let base: string
let token: string

beforeAll(async () => {
  resetSelfApiTokens()
  resetScopeCache()
  token = issueSelfApiToken('space-a')
  await new Promise<void>(done => { server = buildApp().listen(0, '127.0.0.1', () => done()) })
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
})

afterAll(() => new Promise<void>(done => server.close(() => done())))

// {"text":"直送"} with the text in GBK, as Windows curl sends an inline argument.
const gbkBody = Buffer.concat([Buffer.from('{"text":"'), Buffer.from([0xd6, 0xb1, 0xcb, 0xcd]), Buffer.from('"}')])

const post = (path: string, body: BodyInit, auth = `Bearer ${token}`) => fetch(`${base}${path}`, {
  method: 'POST',
  headers: { Authorization: auth, 'Content-Type': 'application/json' },
  body,
})

describe('self-API request bodies through the real listener wiring', () => {
  it.each(['/api/apps/ap/echo', '/api/skills/save'])('refuses a body that is not UTF-8 at %s and changes nothing', async path => {
    const res = await post(path, gbkBody)
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.code).toBe('halo.self_api.body_not_utf8')
    expect(body.error).toContain('--data-binary "@')
  })

  it.each(['/api/apps/ap/echo', '/api/skills/save'])('keeps UTF-8 text intact at %s', async path => {
    const res = await post(path, JSON.stringify({ text: '直送' }))
    expect(res.status).toBe(200)
    expect((await res.json()).data).toEqual({ text: '直送' })
  })

  it('keeps the large limit for skill packages', async () => {
    const text = '技'.repeat(200_000)
    const res = await post('/api/skills/save', JSON.stringify({ text }))
    expect(res.status).toBe(200)
    expect((await res.json()).data.text).toHaveLength(text.length)
  })

  it('reads a skill body only after the caller is authorized', async () => {
    const res = await post('/api/skills/save', gbkBody, 'Bearer wrong-token')
    expect(res.status).toBe(401)
  })
})

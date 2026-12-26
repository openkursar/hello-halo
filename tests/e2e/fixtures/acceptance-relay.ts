/**
 * Relay browser-session harness for acceptance-relay.spec.ts.
 *
 * Migrated from tests/relay-browser-session.cjs so the flows run inside the
 * Playwright/acceptance system. Loopback only. Set RELAYD, TEST_KEY, TEST_CERT
 * and TEST_CA (native TLS) or NODE_EXTRA_CA_CERTS=TEST_CERT (proxy).
 *
 * Boundary: real relayd, real Desktop enrollment, reverse H2 transport, login
 * and WebSocket authentication modules from src/main. The per-instance
 * business routes under /api are replaced by deterministic fixtures, so tests
 * built on this harness are `ui` evidence, not app-e2e.
 */
import { EventEmitter } from 'node:events'
import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import http from 'node:http'
import https from 'node:https'
import { createRequire } from 'node:module'
import type { Browser, Page } from '@playwright/test'
import assert from 'node:assert/strict'

const require = createRequire(import.meta.url)
const wait = (ms: number) => new Promise<void>(r => setTimeout(r, ms))

export async function until(fn: () => Promise<boolean> | boolean) {
  for (let i = 0; i < 240; i++) { if (await fn()) return; await wait(125) }
  throw Error('condition timed out')
}

export interface RelayInstance {
  d: Record<string, any>
  product: string
  config: { relay: Record<string, any>; remoteAccess: { port: number } }
  password: string
  ws: { clients: Set<any>; close(): void }
  server: { closeAllConnections(): void; close(): void; address(): { port: number } }
  count(): number
  retryAfter: string | null
  releaseLate?: () => void
}

export interface RelayHarness {
  url: string
  prefixUrl: string
  trust?: { serverUrl: string; caPem: string }
  instances: RelayInstance[]
  child: ChildProcess
  page(browser: Browser, state?: any): Promise<Page>
  instance(product: string): Promise<RelayInstance>
  pair(p: Page, item: RelayInstance): Promise<void>
  gate(p: Page, item: RelayInstance): Promise<void>
  login(p: Page, item: RelayInstance): Promise<void>
  rows(p: Page, base?: string): Promise<any[]>
  marker(p: Page): Promise<string | null>
  access(p: Page, marker: string | null, base?: string): Promise<number>
  restart(): Promise<void>
  stop(): Promise<void>
}

export async function launchRelayHarness(): Promise<RelayHarness> {
  const { RELAYD, TEST_KEY, TEST_CERT } = process.env
  if (!RELAYD || !TEST_KEY || !TEST_CERT) throw new Error('RELAYD, TEST_KEY and TEST_CERT are required')
  const tls = { key: fs.readFileSync(TEST_KEY), cert: fs.readFileSync(TEST_CERT) }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'halo-session-'))
  const port = 21000 + Math.floor(Math.random() * 8000) * 3
  const url = `http://127.0.0.1:${port}/`
  const prefixUrl = `http://127.0.0.1:${port + 3}/portal/`
  const instances: RelayInstance[] = []
  const bundle = await require('esbuild').build({ stdin: { contents: `
    export * from './src/main/services/remote/relay-client'
    export * from './src/main/services/remote/relay-viewer'
    export * from './src/main/http/auth/middleware'
    export * from './src/main/http/auth/token-store'`, resolveDir: process.cwd() }, platform: 'node', format: 'cjs', packages: 'external', bundle: true, write: false,
    plugins: [{ name: 'fixture', setup(b: any) {
      b.onResolve({ filter: /\/(config\.service|crypto-envelope|audit|alert|office-credential|route-scope)$/ }, (a: any) => ({ path: a.path, namespace: 'fixture' }))
      b.onLoad({ filter: /.*/, namespace: 'fixture' }, (a: any) => ({ contents: `export const isConfigUnreadable=()=>false,getConfig=()=>config, saveConfig=p=>Object.assign(config.relay,p.relay),logAuthEvent=()=>{},notifyLockout=()=>{},parseCredentialType=()=> 'remote-control',verifyOfficeCredential=()=>null,matchOfficeScope=()=>false,decodeFromStorage=()=>''` }))
    } }] })
  const control = https.createServer(tls, (req, res) => {
    const remote = http.request({ host: '127.0.0.1', port: port + 1, path: req.url, method: req.method, headers: req.headers }, r => { res.writeHead(r.statusCode!, r.headers); r.pipe(res) })
    remote.on('error', () => { res.writeHead(503); res.end() }); req.pipe(remote)
  })
  // Third-party minimal directory deployment: same relayd, mounted under a
  // non-root path via X-Forwarded-Prefix, exercising GET devices + JSON POST select.
  const prefixed = http.createServer((req, res) => {
    const target = new URL(req.url!, `http://127.0.0.1:${port}`)
    const remote = http.request({ host: '127.0.0.1', port, path: target.pathname.replace(/^\/portal/, '') + target.search, method: req.method, headers: { ...req.headers, 'x-forwarded-prefix': '/portal' } }, r => { res.writeHead(r.statusCode!, r.headers); r.pipe(res) })
    remote.on('error', () => { res.writeHead(503); res.end() }); req.pipe(remote)
  })
  const trust = process.env.TEST_CA ? { serverUrl: `https://127.0.0.1:${port + 1}`, caPem: fs.readFileSync(process.env.TEST_CA, 'utf8') } : undefined
  if (!trust) { control.listen(0, '127.0.0.1'); await once(control, 'listening') }
  prefixed.listen(port + 3, '127.0.0.1'); await once(prefixed, 'listening')

  async function instance(product: string): Promise<RelayInstance> {
    const config: RelayInstance['config'] = { relay: trust ? {} : { serverUrl: `https://127.0.0.1:${(control.address() as { port: number }).port}` }, remoteAccess: { port: 3456 } }
    const mod = { exports: {} as Record<string, any> }
    new Function('module', 'require', 'config', 'console', bundle.outputFiles[0].text)(mod, require, config, { ...console, log: () => {} })
    const d = mod.exports, password = d.generateAccessToken()
    const express = require('express')
    const { WebSocketServer } = require('ws')
    const app = express()
    const item = { retryAfter: null } as RelayInstance
    app.use(express.json()); app.use('/api', d.authMiddleware); app.post('/api/remote/login', (req: any, res: any, next: any) => {
      if (!item.retryAfter) return next()
      res.status(429).set('Retry-After', item.retryAfter).cookie('private', 'test').send('private upstream detail')
    }, d.handleLogin)
    app.get('/api/instance', (req: any, r: any) => r.json({ product, leaked: !!req.headers.cookie || !!req.headers['x-remote-user'] }))
    app.put('/api/echo', (req: any, res: any) => req.pipe(res))
    app.get('/api/artifacts/file/' + 'x'.repeat(43), (_: any, r: any) => r.status(401).send('expired ticket'))
    app.get('/api/late', (_: any, r: any) => { item.releaseLate = () => r.sendStatus(401) })
    app.get('/api/config', (_: any, r: any) => r.json({ success: true, data: { modelConfigSkipped: true, aiSources: { sources: [], currentId: null } } }))
    app.use('/api', (_: any, r: any) => r.json({ success: true, data: [] }))
    const server = app.listen(0, '127.0.0.1'); await once(server, 'listening')
    const ws = new WebSocketServer({ server }); let accepted = 0
    ws.on('connection', (s: any, req: any) => {
      const viewer = d.takeRelayViewer(req.headers['x-halo-viewer-ref'])
      assert.equal(viewer?.account, 'fixture'); assert.match(viewer.agent, /Chrome/)
      assert.equal(req.headers['x-halo-viewer'], undefined)
      s.on('message', (raw: any) => { const m = JSON.parse(raw); if (m.type === 'auth' && d.authenticateWebSocket(m.payload.token, 'fixture', true)) { accepted++; s.send(JSON.stringify({ type: 'auth:success' })) } })
    })
    Object.assign(item, { d, product, config, password, ws, server, count: () => accepted })
    instances.push(item)
    if (trust) {
      assert.throws(() => d.startRelayClient(server.address().port, product, { serverUrl: 'https://other.invalid' }, undefined, trust))
      assert.throws(() => d.startRelayClient(server.address().port, product, {}, undefined, { ...trust, caPem: tls.cert.toString() }))
      assert.deepEqual(config.relay, {})
    }
    d.startRelayClient((server.address() as { port: number }).port, product, undefined, undefined, trust)
    return item
  }

  let child!: ChildProcess
  async function start() {
    child = spawn(RELAYD!, ['dev'], { cwd: root, stdio: ['ignore', 'ignore', 'inherit'], env: { ...process.env, RELAY_ADDR: `127.0.0.1:${port}`, RELAY_DESKTOP_TLS: trust ? 'true' : 'false', RELAY_DESKTOP_ADDR: `127.0.0.1:${port + 1}`, RELAY_TUNNEL_ADDR: `127.0.0.1:${port + 2}`, RELAY_TUNNEL_PORT: String(port + 2), RELAY_TUNNEL_CERT: TEST_CERT, RELAY_TUNNEL_KEY: TEST_KEY, RELAY_STATE_FILE: 'bindings.json', RELAY_WEB_DIR: path.resolve(process.env.HALO_TEST_WEB || 'dist-web'), RELAY_AUDIT_DIR: 'audit', RELAY_TELEMETRY_ENDPOINT: '', RELAY_TELEMETRY_API_KEY: '' } })
    await until(async () => { assert.equal(child.exitCode, null); return fetch(url + 'relay/manage').then(r => r.ok).catch(() => false) })
  }

  async function page(browser: Browser, state?: any) {
    const c = await browser.newContext({ storageState: state, locale: 'zh-CN', viewport: { width: 390, height: 844 } })
    await c.addCookies([{ name: 'dev_user', value: 'fixture', url }]); const p = await c.newPage(); p.setDefaultTimeout(18000)
    p.on('pageerror', e => console.log(e.name, e.message.slice(0, 65))); p.on('response', r => { if (r.status() >= 400) console.log(r.status(), new URL(r.url()).pathname) })
    const premature: string[] = []
    const record = (req: any) => { const route = new URL(req.url()).pathname; if (route.startsWith('/api/') && !route.startsWith('/api/relay/')) premature.push(route) }
    p.on('request', record); await p.goto(url); await p.waitForSelector('#add-device'); await p.evaluate(() => window.dispatchEvent(new Event('pagehide'))); await wait(500)
    p.off('request', record); assert.deepEqual(premature, []); return p
  }

  const rows = async (p: Page, base = url) => (await (await p.request.get(base + 'api/relay/devices')).json()).devices
  const marker = (p: Page) => p.locator('meta[name=halo-session]').getAttribute('content')
  const access = async (p: Page, m: string, base = url) => (await p.request.get(base + 'api/instance', { headers: { Authorization: 'Bearer ' + m } })).status()

  async function pair(p: Page, item: RelayInstance) {
    await until(() => item.d.getRelayPairingState()); await p.click('#add-device'); await p.fill('#pair-code', item.d.getRelayPairingState().code); await p.press('#pair-code', 'Enter')
    await until(async () => (await rows(p)).some((row: any) => row.id === item.config.relay.deviceId && row.online)); await p.reload()
  }
  async function gate(p: Page, item: RelayInstance) {
    await p.locator('li button:enabled').filter({ hasText: item.product }).first().click(); await p.waitForSelector('input[type=password]')
  }
  async function login(p: Page, item: RelayInstance) {
    const n = item.count(); await p.fill('input[type=password]', item.password); await p.press('input[type=password]', 'Enter'); await until(() => item.count() > n)
    await p.waitForSelector('meta[name=halo-session]:not([content=""])', { state: 'attached' })
    assert(await p.evaluate(() => !localStorage.getItem('halo_remote_token') && !document.cookie.includes('halo_rb_')))
    const r = await p.request.get(url + 'api/instance', { headers: { Authorization: 'Bearer ' + await marker(p) } }); assert.equal(r.status(), 200); assert.deepEqual(await r.json(), { product: item.product, leaked: false })
  }

  await start()

  return {
    url, prefixUrl, trust, instances, child, page, instance, pair, gate, login, rows, marker, access,
    async restart() { child.kill(); await once(child, 'exit'); await start() },
    async stop() {
      if (!trust) { control.closeAllConnections(); control.close() }
      prefixed.closeAllConnections(); prefixed.close()
      for (const item of instances) { item.d.stopRelayClient(); for (const c of item.ws.clients) c.terminate(); item.ws.close(); item.server.closeAllConnections(); item.server.close() }
      if (child?.exitCode === null && child.signalCode === null) { child.kill(); await once(child, 'exit') }
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 })
    },
  }
}

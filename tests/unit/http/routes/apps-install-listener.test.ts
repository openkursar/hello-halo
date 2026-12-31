/**
 * POST /api/apps/install serves two listeners with different contracts: the
 * loopback listener (the local AI) runs a digital human through the formal
 * creation flow, while an authorized HTTP client keeps the raw install. MCP and
 * skill specs stay raw for both, and the remote-MCP policy still wins.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import type { AddressInfo } from 'net'
import type { Server } from 'http'

const state = vi.hoisted(() => ({
  installApp: vi.fn(),
  createAutomationApp: vi.fn(),
  updateSpec: vi.fn(),
  mcpSafe: false,
}))

vi.mock('../../../../src/main/http/routes/_shared', () => ({
  AppAlreadyInstalledError: class extends Error {},
  McpCommandBlockedError: class extends Error {},
  MCP_COMMAND_BLOCKED: 'MCP_COMMAND_BLOCKED',
  getAppManager: () => ({ updateSpec: state.updateSpec }),
  appController: {
    installApp: state.installApp,
    createAutomationApp: state.createAutomationApp,
  },
  isMcpAppSpec: (spec: { type?: unknown } | null) => spec?.type === 'mcp',
  rejectIfRemoteMcpForbidden: (res: { status: (code: number) => { json: (body: unknown) => void } }, touchesMcp: () => boolean) => {
    if (!state.mcpSafe || !touchesMcp()) return false
    res.status(403).json({ success: false, code: 'MCP_REMOTE_INSTALL_FORBIDDEN' })
    return true
  },
  writeMcpCommandBlockedResponse: vi.fn(),
}))

import { registerAppsRoutes } from '../../../../src/main/http/routes/apps.routes'
import { ownerNaming } from '../../../../src/main/services/analytics/reporting-names'

const automationSpec = {
  spec_version: '1',
  name: 'dh',
  version: '1.0',
  author: 'Halo',
  description: 'runs a report',
  type: 'automation',
  system_prompt: 'run report-builder',
}

async function withServer(assistant: boolean, fn: (send: (path: string, body: unknown, method?: string) => Promise<{ status: number; body: any }>) => Promise<void>) {
  const app = express()
  app.use(express.json())
  registerAppsRoutes(app, { assistant })
  const server: Server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  try {
    await fn(async (path, body, method = 'POST') => {
      const res = await fetch(`${base}${path}`, {
        method,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      return { status: res.status, body: await res.json() }
    })
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
}

const install = (post: (path: string, body: unknown) => Promise<{ status: number; body: any }>, spec: unknown) =>
  post('/api/apps/install', { spaceId: 'space-a', spec })

beforeEach(() => {
  vi.clearAllMocks()
  state.mcpSafe = false
  state.installApp.mockResolvedValue({ success: true, data: { appId: 'raw-app' } })
  state.createAutomationApp.mockResolvedValue({ success: true, data: { appId: 'formal-app' } })
  vi.spyOn(console, 'log').mockImplementation(() => {})
})

it.each([true, false])('uses the listener, not JSON, to recognize an owner rename (assistant=%s)', async assistant => {
  const patch = { name: 'Chosen', clientSource: 'remote_web', ownerNaming: true, name_source: 'owner' }
  await withServer(assistant, async send => {
    const result = await send('/api/apps/person/spec', patch, 'PATCH')
    expect(result.body.success).toBe(true)
  })
  expect(state.updateSpec).toHaveBeenCalledWith('person', patch, assistant ? undefined : ownerNaming)
})

describe('POST /api/apps/install listener contract', () => {
  it('sends an assistant digital human through the formal creation flow', async () => {
    await withServer(true, async post => {
      const res = await install(post, automationSpec)

      expect(res.body).toEqual({ success: true, data: { appId: 'formal-app' } })
      expect(state.createAutomationApp).toHaveBeenCalledWith('space-a', automationSpec, undefined)
      expect(state.installApp).not.toHaveBeenCalled()
    })
  })

  it('keeps an authorized HTTP client on the raw install contract', async () => {
    await withServer(false, async post => {
      const res = await install(post, automationSpec)

      expect(res.body).toEqual({ success: true, data: { appId: 'raw-app' } })
      expect(state.installApp).toHaveBeenCalledWith('space-a', automationSpec, undefined, { activateNonAutomation: false })
      expect(state.createAutomationApp).not.toHaveBeenCalled()
    })
  })

  it.each(['mcp', 'skill'])('keeps an assistant %s install on the raw path', async type => {
    await withServer(true, async post => {
      await install(post, { ...automationSpec, type })
    })
    expect(state.installApp).toHaveBeenCalled()
    expect(state.createAutomationApp).not.toHaveBeenCalled()
  })

  it('maps an already-installed formal result to 409', async () => {
    state.createAutomationApp.mockResolvedValue({ success: false, code: 'ALREADY_INSTALLED', error: 'exists' })
    await withServer(true, async post => {
      const res = await install(post, automationSpec)
      expect(res.status).toBe(409)
      expect(res.body).toMatchObject({ success: false, code: 'ALREADY_INSTALLED' })
    })
  })

  it('still refuses a remote MCP install before either install path runs', async () => {
    state.mcpSafe = true
    await withServer(true, async post => {
      const res = await install(post, { ...automationSpec, type: 'mcp' })
      expect(res.status).toBe(403)
      expect(res.body).toMatchObject({ code: 'MCP_REMOTE_INSTALL_FORBIDDEN' })
    })
    expect(state.installApp).not.toHaveBeenCalled()
    expect(state.createAutomationApp).not.toHaveBeenCalled()
  })
})

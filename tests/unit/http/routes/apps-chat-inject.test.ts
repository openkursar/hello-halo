/**
 * chat/inject (the user adding to a running digital-human turn) and the canvas
 * context chat/send accepts, driven the way a remote client drives them.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest'
import express from 'express'
import type { AddressInfo } from 'net'

const injectIntoAppChat = vi.fn()
const withdrawWaiting = vi.fn()
const sendAppChatMessage = vi.fn()
const team = vi.hoisted(() => ({ ready: false, remote: false }))
vi.mock('../../../../src/main/http/identity/device-key', () => ({ getLocalIdentity: () => ({ id: 'local', displayName: 'Owner' }) }))

vi.mock('../../../../src/main/apps/runtime', () => ({}))
vi.mock('../../../../src/main/http/routes/_shared', () => ({
  AppAlreadyInstalledError: class extends Error {},
  McpCommandBlockedError: class extends Error {},
  MCP_COMMAND_BLOCKED: 'MCP_COMMAND_BLOCKED',
  appController: {},
  broadcastToAll: vi.fn(),
  getAppRuntime: () => ({}),
  getAppChatConversationId: (appId: string) => `app-chat:${appId}`,
  injectIntoAppChatWhenLive: async (...args: unknown[]) => injectIntoAppChat(...args),
  appChatAdditionResult: (outcome: string) => outcome === 'stopped' ? { delivered: false, stopped: true }
    : outcome === 'after_turn' ? { delivered: false, afterTurn: true, servesOther: 'colleague' } : { delivered: outcome === 'delivered' },
  appChatTurnServesOther: () => undefined,
  withdrawWaitingAppChatMessage: (...args: unknown[]) => withdrawWaiting(...args),
  remoteChatInputStatus: (key: { conversationId: string; correlationId: string }) => {
    expect(key.conversationId).toBe('app-chat:app-1:team:t1:e1')
    return key.correlationId === 'expired' ? 'unconfirmed' : 'pending'
  },
  sendAppChatMessage: (...args: unknown[]) => sendAppChatMessage(...args),
}))
vi.mock('../../../../src/main/apps/team', () => ({ getTeamService: () => team.ready ? { participants: {} } : null, getTeamStore: () => team.ready ? {
  recipientFences: { read: (target: { teamId: string; epochId: string; appId: string }) => {
    if (target.teamId !== 't1' || target.epochId !== 'e1' || target.appId !== 'app-1') throw new Error('Unknown recipient')
    return 'current-owner-incarnation'
  } },
  getTeamById: () => ({ leadAppId: 'lead', ephemeral: false }),
  getEpochById: (id: string) => id === 'e1' ? { id, teamId: 't1' } : null,
  getMember: (_teamId: string, appId: string) => appId === 'app-1' ? { origin: team.remote ? 'remote' : 'local', ownerNodeId: team.remote ? 'other-node' : undefined } : null,
} : null }))

import { registerAppsRoutes } from '../../../../src/main/http/routes/apps.routes'

async function withServer(fn: (post: (path: string, body: unknown) => Promise<{ status: number; body: any }>) => Promise<void>) {
  const app = express()
  app.use(express.json())
  registerAppsRoutes(app)
  const server = await new Promise<import('http').Server>((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  try {
    await fn(async (path, body) => {
      const res = await fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
      return { status: res.status, body: await res.json() }
    })
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  injectIntoAppChat.mockReturnValue('delivered')
  sendAppChatMessage.mockResolvedValue(undefined)
  team.ready = false
  team.remote = false
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('POST chat/inject', () => {
  const images = [{ id: 'image-1', type: 'image', mediaType: 'image/png', data: 'aGVsbG8=' }]

  it.each(['delivered', 'no_turn', 'stopped'])('accepts an image-only addition with outcome %s', async outcome => {
    injectIntoAppChat.mockReturnValue(outcome)
    await withServer(async post => {
      const res = await post('/api/apps/app-1/chat/inject', { conversationId: 'app-chat:app-1', message: '', images })
      expect(res.status).toBe(200)
      expect(res.body).toEqual({ success: true, data: { delivered: outcome === 'delivered', ...(outcome === 'stopped' ? { stopped: true } : {}) } })
      expect(injectIntoAppChat).toHaveBeenCalledWith('app-chat:app-1', '', { source: 'injection' }, undefined, images, 'http_api')
    })
  })

  it.each([null, 'image', [{}], [{ ...images[0], data: '' }], [{ ...images[0], mediaType: 'text/plain' }], [{ ...images[0], url: 'halo-file:///private.png' }]])('rejects malformed image input %j without delivery', async images => {
    await withServer(async post => {
      const res = await post('/api/apps/app-1/chat/inject', { conversationId: 'app-chat:app-1', message: 'look', images })
      expect(res.status).toBe(400)
      expect(injectIntoAppChat).not.toHaveBeenCalled()
    })
  })

  it('adds the message to the running turn of the user\'s own chats, marked as an injection', async () => {
    await withServer(async (post) => {
      const res = await post('/api/apps/app-1/chat/inject', { conversationId: 'app-chat:app-1', message: '  also this  ' })
      expect(res.body).toEqual({ success: true, data: { delivered: true } })
      expect(injectIntoAppChat).toHaveBeenCalledWith('app-chat:app-1', 'also this', { source: 'injection' }, undefined, undefined, 'http_api')

      await post('/api/apps/app-1/chat/inject', { conversationId: 'app-chat:app-1:local:direct:abc', message: 'x' })
      expect(injectIntoAppChat.mock.calls[1][0]).toBe('app-chat:app-1:local:direct:abc')
    })
  })

  it('reads the optional client source from the body, not a custom header', async () => {
    await withServer(async (post) => {
      await post('/api/apps/app-1/chat/inject', {
        conversationId: 'app-chat:app-1', message: 'x', clientSource: 'mobile_app',
      })
      expect(injectIntoAppChat).toHaveBeenLastCalledWith(
        'app-chat:app-1', 'x', { source: 'injection' }, undefined, undefined, 'mobile_app'
      )
    })
  })

  it('reports that nothing took it when no turn was running', async () => {
    injectIntoAppChat.mockReturnValue('no_turn')
    await withServer(async (post) => {
      const res = await post('/api/apps/app-1/chat/inject', { conversationId: 'app-chat:app-1', message: 'late' })
      expect(res.body).toEqual({ success: true, data: { delivered: false } })
    })
  })

  it.each(['app-chat:app-1', 'app-chat:app-1:team:t1:e1'])('returns failure, not normal-send fallback, for a refused addition to %s', async conversationId => {
    team.ready = true
    injectIntoAppChat.mockReturnValue('refused')
    await withServer(async post => {
      const res = await post('/api/apps/app-1/chat/inject', { conversationId, message: '', images })
      expect(res.body).toEqual({ success: false, error: expect.stringContaining('not been sent') })
      expect(res.body).not.toHaveProperty('data')
      expect(sendAppChatMessage).not.toHaveBeenCalled()
    })
  })

  it('asks the caller to send it after a turn that serves a colleague, and lets it be taken back', async () => {
    team.ready = true
    injectIntoAppChat.mockReturnValue('after_turn')
    withdrawWaiting.mockReturnValue(true)
    await withServer(async post => {
      const res = await post('/api/apps/app-1/chat/inject', { conversationId: 'app-chat:app-1:team:t1:e1', message: 'use ai-terminal' })
      expect(res.body).toEqual({ success: true, data: { delivered: false, afterTurn: true, servesOther: 'colleague' } })
      expect(sendAppChatMessage).not.toHaveBeenCalled()

      const back = await post('/api/apps/app-1/chat/withdraw', { conversationId: 'app-chat:app-1:team:t1:e1', message: ' use ai-terminal ' })
      expect(back.body).toEqual({ success: true, data: { withdrawn: true } })
      expect(withdrawWaiting).toHaveBeenCalledWith('app-chat:app-1:team:t1:e1', 'use ai-terminal')

      const foreign = await post('/api/apps/app-1/chat/withdraw', { conversationId: 'app-chat:app-2', message: 'x' })
      expect(foreign.status).toBe(400)
      expect(withdrawWaiting).toHaveBeenCalledTimes(1)
      const receipt = { conversationId: 'app-chat:app-1:team:t1:e1', message: '', correlationId: 'queued-image' }
      expect((await post('/api/apps/app-1/chat/withdraw', receipt)).body.data.withdrawn).toBe(true)
      expect(withdrawWaiting).toHaveBeenLastCalledWith(receipt.conversationId, { correlationId: receipt.correlationId })
      expect((await post('/api/apps/app-1/chat/withdraw', { ...receipt, message: 'duplicate', correlationId: 7 })).status).toBe(400)
      expect(withdrawWaiting).toHaveBeenCalledTimes(2)
      withdrawWaiting.mockReturnValue(false)
      for (const [correlationId, status] of [['expired', 'unconfirmed'], ['dispatched', 'pending']]) {
        const response = await post('/api/apps/app-1/chat/withdraw', { ...receipt, correlationId })
        expect(response.body.data).toEqual({ withdrawn: false, status })
      }
    })
  })

  it('says so when the turn it was meant for was stopped', async () => {
    injectIntoAppChat.mockReturnValue('stopped')
    await withServer(async (post) => {
      const res = await post('/api/apps/app-1/chat/inject', { conversationId: 'app-chat:app-1', message: 'too late' })
      expect(res.body).toEqual({ success: true, data: { delivered: false, stopped: true } })
    })
  })

  it.each([
    ['an IM session', 'app-chat:app-1:wecom-bot:direct:someone'],
    ['an HTTP session', 'app-chat:app-1:http:direct:x'],
    ['another digital human\'s chat', 'app-chat:app-2'],
    ['a space conversation', '0d9a1c6e-1111-2222-3333-444444444444'],
  ])('refuses %s', async (_label, conversationId) => {
    await withServer(async (post) => {
      const res = await post('/api/apps/app-1/chat/inject', { conversationId, message: 'hi' })
      expect(res.status).toBe(400)
      expect(injectIntoAppChat).not.toHaveBeenCalled()
    })
  })

  it('authorizes an owner addition to a local team member conversation', async () => {
    team.ready = true
    await withServer(async post => {
      const res = await post('/api/apps/app-1/chat/inject', { conversationId: 'app-chat:app-1:team:t1:e1', message: 'also check this' })
      expect(res.body).toEqual({ success: true, data: { delivered: true } })
      expect(injectIntoAppChat).toHaveBeenCalledWith('app-chat:app-1:team:t1:e1', 'also check this', { source: 'injection', metadata: { teamInputAuthor: { nodeId: 'local', displayName: 'Owner' } } }, undefined, undefined, 'http_api')
    })
  })

  it('does not authorize the owner of this machine to inject into a remotely owned member', async () => {
    team.ready = true
    team.remote = true
    await withServer(async post => {
      const res = await post('/api/apps/app-1/chat/inject', { conversationId: 'app-chat:app-1:team:t1:e1', message: 'also check this' })
      expect(res.status).toBe(403)
      expect(injectIntoAppChat).not.toHaveBeenCalled()
    })
  })

  it('requires a valid local team store and epoch before delivery', async () => {
    await withServer(async post => {
      const request = { conversationId: 'app-chat:app-1:team:t1:e1', message: 'also check this' }
      expect((await post('/api/apps/app-1/chat/inject', request)).status).toBe(503)
      team.ready = true
      expect((await post('/api/apps/app-1/chat/inject', { ...request, conversationId: 'app-chat:app-1:team:t1:missing' })).status).toBe(404)
      expect(injectIntoAppChat).not.toHaveBeenCalled()
    })
  })

  it('refuses a missing, blank or non-string message and conversationId', async () => {
    await withServer(async (post) => {
      for (const body of [{}, { conversationId: 'app-chat:app-1' }, { conversationId: 'app-chat:app-1', message: '   ' }, { conversationId: 'app-chat:app-1', message: 5 }, { conversationId: 7, message: 'x' }]) {
        expect((await post('/api/apps/app-1/chat/inject', body)).status).toBe(400)
      }
      expect(injectIntoAppChat).not.toHaveBeenCalled()
    })
  })
})

describe('POST chat/send canvas context', () => {
  const tab = (over: Record<string, unknown> = {}) => ({ type: 'code', title: 'a.ts', path: '/w/a.ts', isActive: true, ...over })
  const canvas = (over: Record<string, unknown> = {}) => ({ isOpen: true, tabCount: 1, activeTab: { type: 'code', title: 'a.ts', path: '/w/a.ts' }, tabs: [tab()], ...over })
  const send = (post: Parameters<Parameters<typeof withServer>[0]>[0], canvasContext: unknown) =>
    post('/api/apps/app-1/chat/send', { spaceId: 's', message: 'hi', canvasContext })
  const sent = () => sendAppChatMessage.mock.calls[0][0]

  it('passes a well-formed context through', async () => {
    await withServer(async (post) => {
      await send(post, canvas())
      expect(sent().canvasContext).toEqual({
        isOpen: true,
        tabCount: 1,
        activeTab: { type: 'code', title: 'a.ts', path: '/w/a.ts' },
        tabs: [{ type: 'code', title: 'a.ts', path: '/w/a.ts', isActive: true }],
      })
    })
  })

  it('drops a context that is not one', async () => {
    await withServer(async (post) => {
      for (const bad of ['x', null, canvas({ isOpen: false }), canvas({ tabCount: 'many' }), canvas({ tabs: 'no' }), canvas({ tabs: [{ title: 1 }] }), canvas({ activeTab: 'a.ts' })]) {
        sendAppChatMessage.mockClear()
        expect((await send(post, bad)).body.success).toBe(true)
        expect(sent().canvasContext).toBeUndefined()
      }
    })
  })

  it('bounds what reaches the prompt: tab count and field length, foreign fields dropped', async () => {
    await withServer(async (post) => {
      await send(post, canvas({
        tabCount: 9999,
        tabs: Array.from({ length: 60 }, (_, i) => tab({ title: `t${i}`, url: 'u'.repeat(600), path: { evil: true }, extra: 'ignored' })),
      }))
      const context = sent().canvasContext
      expect(context.tabs).toHaveLength(50)
      expect(context.tabCount).toBe(50)
      expect(context.tabs[0].url).toHaveLength(500)
      expect(context.tabs[0].path).toBeUndefined()
      expect(context.tabs[0]).not.toHaveProperty('extra')
    })
  })
})

import { createHmac, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import express from 'express'
import { expect, it, vi } from 'vitest'
import { createDatabaseManager } from '../../../../src/main/platform/store/database-manager'
import type { InstalledApp } from '../../../../src/main/apps/manager'
import { AppManagerStore } from '../../../../src/main/apps/manager/store'
import { createWebhookSecretResolver } from '../../../../src/main/apps/runtime/sources/webhook-secret'
import * as manager from '../../../../src/main/apps/manager/migrations'
import * as runtime from '../../../../src/main/apps/runtime/migrations'
import { ActivityStore } from '../../../../src/main/apps/runtime/store'
import { createAppRuntimeService } from '../../../../src/main/apps/runtime/service'
import type { AppRuntimeDeps } from '../../../../src/main/apps/runtime/types'
import { createEventRouter } from '../../../../src/main/apps/runtime/event-router'
import { sourceConfigToEventFilter } from '../../../../src/main/apps/runtime/event-filter-mapping'
import { WebhookSource } from '../../../../src/main/apps/runtime/sources/webhook.source'

const { send, getApp } = vi.hoisted(() => ({ send: vi.fn(), getApp: vi.fn() }))
vi.mock('../../../../src/main/apps/manager', () => ({ getAppManager: () => ({ getApp }) }))
vi.mock('../../../../src/main/apps/runtime/team', () => ({ getActiveTeamRuntime: vi.fn() }))
vi.mock('../../../../src/main/apps/team', () => ({ getTeamStore: vi.fn(), getTeamService: vi.fn(), releaseRunCollaboration: vi.fn() }))
vi.mock('../../../../src/main/services/ai-browser', () => ({ createScopedBrowserContext: vi.fn(), createAIBrowserMcpServer: vi.fn(), AI_BROWSER_SYSTEM_PROMPT: '' }))
vi.mock('../../../../src/main/services/ai-terminal', () => ({ isTerminalAvailable: () => false }))
vi.mock('../../../../src/main/services/agent/toolsets/base', () => ({ buildBaseToolset: () => ({}) }))
vi.mock('../../../../src/main/services/api-ref', () => ({ createApiRefMcpServer: vi.fn(), HALO_API_USAGE_GUIDE: '' }))
vi.mock('../../../../src/main/services/ocr', () => ({ createOcrMcpServer: vi.fn() }))
vi.mock('../../../../src/main/apps/runtime/mail-accounts', () => ({ listMailAccounts: () => [], calendarOffered: () => false, organizationMailboxSignIn: vi.fn() }))
vi.mock('../../../../src/main/apps/runtime/im-auto-sync', () => ({ autoSyncRunResult: vi.fn() }))
vi.mock('../../../../src/main/foundation/config.service', () => ({
  getConfig: () => ({ agent: {}, notificationChannels: {} }),
  onNetworkConfigChange: vi.fn(), onAgentConfigChange: vi.fn(), onAiSourcesConfigChange: vi.fn(),
  getHaloDir: () => globalThis.__HALO_TEST_DIR__, resolveClaudeConfigDir: () => globalThis.__HALO_TEST_DIR__,
}))
vi.mock('../../../../src/main/apps/runtime/execution-environment', () => ({
  resolveExecutionEnvironment: () => ({ spaceId: 'space', spacePath: globalThis.__HALO_TEST_DIR__, workDir: globalThis.__HALO_TEST_DIR__, memoryDir: globalThis.__HALO_TEST_DIR__ }),
  validateExecutionEnvironment: (environment: unknown) => environment,
  validateEnvironmentConnections: () => ({ changed: false }),
  missingConnections: () => [],
}))
vi.mock('../../../../src/main/apps/runtime/engine-selection', () => ({
  resolveAppSessionEngine: () => 'halo', prepareAppEngineSession: () => ({}),
}))
vi.mock('../../../../src/main/apps/runtime/session-budget', () => ({ admitTransientSession: vi.fn() }))
vi.mock('../../../../src/main/apps/runtime/turn/memory-lifecycle', () => ({
  appMemorySettings: () => ({ enabled: false }), finalizeMemoryAfterTurn: vi.fn(), appMemoryGuard: vi.fn(),
}))
vi.mock('../../../../src/main/services/agent/session-manager', () => ({}))
vi.mock('../../../../src/main/services/agent/helpers', () => ({
  getApiCredentialsForSelection: () => ({ provider: 'test', model: 'test', sourceId: 'local' }),
  getHeadlessElectronPath: vi.fn(), getMcpServersForRequires: () => ({}),
}))
vi.mock('../../../../src/main/services/agent/resolved-sdk', () => ({
  tool: (name: string, _description: string, _schema: unknown, handler: unknown) => ({ name, handler }),
  createSdkMcpServer: (options: unknown) => options,
  getActiveEngine: () => null, getDefaultEngine: () => 'halo',
}))
vi.mock('../../../../src/main/services/agent', async () => ({
  ...(await import('../../../../src/main/services/agent/execution')),
  resolveCredentialsForSdk: () => ({ displayModel: 'test' }),
  buildUserSessionSdkOptions: (options: unknown) => options,
  toEngineSystemPrompt: (prompt: string) => prompt,
  getEngineCapabilities: () => ({ features: {} }),
  buildSystemPrompt: () => '', buildSystemPromptWithAIBrowser: () => '',
  createModelCallTelemetry: () => ({ observe: vi.fn(), finish: vi.fn() }),
  orgConversationKey: vi.fn(), prepareOrgReminder: () => ({ context: '', delivered: vi.fn() }),
  waitForSessionCleanup: vi.fn(), formatReferencesBlock: () => '',
  createSession: ({ mcpServers }: { mcpServers: Record<string, { tools: { handler: (input: object) => Promise<unknown> }[] }> }) => ({
    send, close: vi.fn(),
    async *stream() {
      const input = send.mock.calls.length === 1
        ? { type: 'escalation', message: 'Approve the first order?' }
        : { type: 'run_complete', message: 'Processed the second order.' }
      await mcpServers['halo-report'].tools[0].handler(input)
      yield { type: 'result', subtype: 'success', result: input.message }
    },
  }),
}))
vi.mock('../../../../src/main/services/analytics/team-events', () => ({ trackDigitalHumanCommunication: vi.fn() }))
vi.mock('../../../../src/main/services/notification.service', () => ({ notifyAppEvent: vi.fn() }))
vi.mock('../../../../src/main/apps/runtime/im-escalation', () => ({ deliverEscalationToIm: vi.fn() }))
vi.mock('../../../../src/main/http/websocket', () => ({ broadcastToAll: vi.fn() }))
vi.mock('../../../../src/main/foundation/window.service', () => ({ sendToRenderer: vi.fn() }))

function ordersApp(secret: string, status: InstalledApp['status'] = 'active'): InstalledApp {
  return {
    id: randomUUID(), specId: 'orders', spaceId: 'space', status, userConfig: {}, userOverrides: {},
    permissions: { granted: [], denied: [] }, installedAt: Date.now(), upgradeStrategy: 'auto', knowledgeSeeded: false,
    spec: {
      spec_version: '1', version: '1.0.0', author: 'Test', description: 'Order processing',
      type: 'automation', name: 'Orders', system_prompt: 'Process each order independently.',
      subscriptions: [{ id: 'orders', source: { type: 'webhook', config: { path: '/orders/', secret } } }],
    },
  }
}

it('keeps the first active secret ahead of legacy subscriptions on a shared path', () => {
  const activeSecret = randomUUID()
  const legacySecret = randomUUID()
  const apps = [ordersApp(randomUUID(), 'paused'), ordersApp(legacySecret, 'waiting_user'),
    ordersApp(activeSecret), ordersApp(randomUUID())]
  const resolve = createWebhookSecretResolver({
    listApps: filter => apps.filter(app => !filter?.status || app.status === filter.status),
  })
  expect(resolve('ORDERS')).toBe(activeSecret)
  expect(resolve('other')).toBeNull()
})

it('delivers a shared webhook only to matching recipients and deduplicates retries within their authority', async () => {
  const keys = { primary: randomUUID(), other: randomUUID(), legacy: randomUUID(), all: randomUUID() }
  const apps = [ordersApp(keys.legacy, 'waiting_user'), ordersApp(keys.primary), ordersApp(keys.other)]
  const resolveSecret = createWebhookSecretResolver({
    listApps: filter => apps.filter(app => !filter?.status || app.status === filter.status),
  })
  const router = createEventRouter()
  const ingress = express.Router()
  const server = express().use('/hooks', express.json({
    verify(req, _res, rawBody) { Object.assign(req, { rawBody }) },
  }), ingress).listen(0, '127.0.0.1')
  const received: string[] = []
  const events: unknown[] = []
  const subscribe = (name: string, path?: string, secret?: string) => {
    const filter = sourceConfigToEventFilter('webhook', { path, secret })!
    if (secret) expect(JSON.stringify(filter)).not.toContain(secret)
    return router.on(filter, event => { received.push(name); events.push(event) })
  }
  try {
    await once(server, 'listening')
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hooks/`
    router.registerSource(new WebhookSource(ingress, resolveSecret))
    subscribe('legacy', 'orders', keys.legacy)
    const removeActive = [
      subscribe('primary', '/orders/', keys.primary),
      subscribe('other', 'orders', keys.other),
      subscribe('shared', 'orders', keys.other),
    ]
    subscribe('public', 'orders')
    const removeAll = subscribe('all', undefined, keys.all)
    router.start()
    async function check(path: string, key: string | undefined, status: number, recipients: string[], id = 'same-id') {
      const body = `{ "dedupKey": "${id}" }`
      const headers = new Headers({ 'content-type': 'application/json' })
      const signature = key && createHmac('sha256', key).update(body).digest('hex')
      if (signature) headers.set('x-webhook-signature', signature)
      const response = await fetch(url + path, { method: 'POST', headers, body })
      await response.json()
      expect(response.status).toBe(status)
      expect(received.splice(0)).toEqual(recipients)
      if (signature) expect(JSON.stringify(events)).not.toContain(signature)
      if (key) expect(JSON.stringify(events)).not.toContain(key)
    }
    await check('orders', undefined, 401, [])
    await check('orders', keys.other, 200, ['other', 'shared'])
    await check('orders', keys.primary, 200, ['primary', 'public'])
    await check('orders', keys.legacy, 200, ['legacy'])
    await check('orders', keys.other, 200, [])
    removeActive[1]()
    removeActive[1] = subscribe('other', 'orders', keys.other)
    await check('orders', keys.other, 200, [])
    await check('elsewhere', undefined, 401, [])
    await check('elsewhere', keys.all, 200, ['all'])

    await check('orders', keys.all, 200, ['all'], 'wildcard-only')
    subscribe('open', 'elsewhere')
    await check('elsewhere', undefined, 200, []) // explicit dedup keys span public paths
    await check('elsewhere', undefined, 200, ['open'], 'public-with-wildcard')
    await check('elsewhere', keys.all, 200, ['all'], 'public-with-wildcard')

    for (const unsubscribe of removeActive) unsubscribe()
    apps.splice(1, 2, ordersApp(''))
    removeAll()
    await check('orders', undefined, 200, ['public'], 'legacy-overlap')
    await check('orders', keys.legacy, 200, ['legacy'], 'legacy-overlap')
    await check('elsewhere', undefined, 200, ['open'], 'public-only')
  } finally {
    router.stop()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

it.each(['active', 'waiting_user'] as const)('authenticates a second webhook while the first decision stays open (stored status: %s)', async status => {
  send.mockClear()
  const secret = randomUUID()
  const databases = createDatabaseManager(':memory:')
  const db = databases.getAppDatabase()
  const eventRouter = createEventRouter()
  const ingress = express.Router()
  const http = express().use('/hooks', express.json({
    verify(req, _res, rawBody) { Object.assign(req, { rawBody }) },
  }), ingress)
  const server = http.listen(0, '127.0.0.1')
  let service: ReturnType<typeof createAppRuntimeService> | undefined
  try {
    await once(server, 'listening')
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hooks/orders`
    databases.runMigrations(db, manager.MIGRATION_NAMESPACE, manager.migrations)
    databases.runMigrations(db, runtime.MIGRATION_NAMESPACE, runtime.migrations)
    const store = new ActivityStore(db)
    const app = ordersApp(secret)
    const installed = new AppManagerStore(db)
    installed.insert(app)
    getApp.mockImplementation(installed.getById.bind(installed))
    const listApps = installed.list.bind(installed)
    service = createAppRuntimeService({
      store, eventRouter,
      appManager: {
        getApp, listApps, updateLastRun: vi.fn(), onAppStatusChange: vi.fn(),
        onAppInstalled: vi.fn(), onAppUninstalled: vi.fn(), onAppSpecUpgraded: vi.fn(),
      },
      scheduler: { onJobDue: vi.fn() }, memory: {},
      background: { registerKeepAliveReason: () => () => {} },
      getSpacePath: () => globalThis.__HALO_TEST_DIR__,
    } as unknown as AppRuntimeDeps)
    const resolveSecret = createWebhookSecretResolver({ listApps })
    eventRouter.registerSource(new WebhookSource(ingress, resolveSecret))
    await service.activate(app.id)
    eventRouter.start()

    async function post(order: string, signingKey?: string) {
      const body = JSON.stringify({ order })
      const headers = new Headers({ 'content-type': 'application/json' })
      if (signingKey) headers.set('x-signature-256', createHmac('sha256', signingKey).update(body).digest('hex'))
      const response = await fetch(url, { method: 'POST', headers, body })
      return { status: response.status, body: await response.json() }
    }

    const accepted = { status: 200, body: { ok: true, received: true } }
    expect(await post('order-101', secret)).toEqual(accepted)
    await vi.waitFor(() => expect(store.getRunsForApp(app.id)).toMatchObject([
      { status: 'waiting_user', triggerType: 'event', triggerData: { body: { order: 'order-101' } } },
    ]))
    const [first] = store.getRunsForApp(app.id)
    const pending = store.getPendingEntries(app.id)
    expect(pending).toMatchObject([{ runId: first.runId, content: { summary: 'Approve the first order?' } }])

    await vi.waitFor(() => expect(service?.getAppState(app.id).status).toBe('waiting_user'))
    if (status === 'waiting_user') installed.updateStatus(app.id, status, pending[0].id, null)
    expect(installed.getById(app.id)?.status).toBe(status)
    expect((await post('unsigned')).status).toBe(401)
    expect((await post('wrong-key', randomUUID())).status).toBe(401)
    expect(store.getRunsForApp(app.id)).toEqual([first])
    expect(await post('order-202', secret)).toEqual(accepted)
    await vi.waitFor(() => expect(store.getRunsForApp(app.id)).toHaveLength(2))
    const second = store.getRunsForApp(app.id).find(run => run.runId !== first.runId)!
    await vi.waitFor(() => expect(store.getRun(second.runId)).toMatchObject({
      status: 'ok', triggerType: 'event', triggerData: { body: { order: 'order-202' } },
    }))
    expect(second.sessionKey).not.toBe(first.sessionKey)
    expect(send).toHaveBeenCalledTimes(2)
    expect(JSON.stringify(send.mock.calls[1])).toContain('order-202')
    expect(store.getRun(first.runId)).toEqual(first)
    expect(store.getPendingEntries(app.id)).toEqual(pending)
  } finally {
    eventRouter.stop()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await service?.deactivateAll()
    databases.closeAll()
  }
})

import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import express from 'express'
import { describe, it, expect, vi } from 'vitest'
import { registerUsageRoutes } from '../../../../src/main/http/routes/usage.routes'
import { authMiddleware } from '../../../../src/main/http/auth/middleware'
import { registerUsageHandlers } from '../../../../src/main/ipc/usage'
import { ipcMain } from 'electron'

const { plan, write, select, token } = vi.hoisted(() => ({ plan: vi.fn(), write: vi.fn(), select: vi.fn(), token: { value: '' } }))
vi.mock('../../../../src/main/controllers/usage.controller', () => ({ planUsageExport: plan, writeUsageExport: write,
  clearUsage: vi.fn(), usageReadHandlers: { usageGetAnomalies: async () => ['resolved'] } }))
vi.mock('../../../../src/main/foundation/file-dialog', () => ({ showSaveDialog: select }))
vi.mock('../../../../src/main/http/auth/token-store', () => ({ getAccessToken: () => token.value, validateToken: (candidate: string) => token.value === candidate }))
vi.mock('../../../../src/main/http/auth/audit', () => ({ logAuthEvent: vi.fn() }))
vi.mock('../../../../src/main/http/auth/alert', () => ({ notifyLockout: vi.fn() }))

const fileName = 'halo-ai-usage-20261101-20261130.csv'
const query = { timezone: 'UTC', period: 'month', offset: 0 }

describe('usage export transports', () => {
  it('does no ledger export until a destination was chosen', async () => {
    registerUsageHandlers()
    const invoke = vi.mocked(ipcMain.handle).mock.calls.find(([key]) => key === 'usage:export-csv')![1]
    plan.mockReturnValue({ fileName })
    select.mockResolvedValueOnce({ canceled: true })
    expect(await invoke({} as Electron.IpcMainInvokeEvent, query, 'request')).toMatchObject({ data: { saved: false } })
    expect(write).not.toHaveBeenCalled()
    select.mockResolvedValueOnce({ canceled: false, filePath: '/user-selected.csv' })
    expect(await invoke({} as Electron.IpcMainInvokeEvent, { ...query, destination: '/not-selected.csv' }, 'request')).toMatchObject({
      data: { saved: true, fileName: 'user-selected.csv' },
    })
    expect(write.mock.calls[0][2]).toBe('/user-selected.csv')
  })

  it('keeps all usage routes off the assistant listener', () => {
    const app = express()
    const get = vi.spyOn(app, 'get')
    const post = vi.spyOn(app, 'post')
    registerUsageRoutes(app, { assistant: true })
    expect(get).not.toHaveBeenCalled()
    expect(post).not.toHaveBeenCalled()
  })

  it('restricts export to the owner and serves a ticket only to the WebView and browser', async () => {
    vi.clearAllMocks()
    token.value = randomBytes(32).toString('hex')
    const file = join(globalThis.__HALO_TEST_DIR__, fileName)
    const content = Buffer.from('\ufeffrow,column\r\n"hello, world",0\r\n')
    writeFileSync(file, content)
    plan.mockReturnValue({ fileName })
    write.mockImplementation((_plan, signal, _destination, deliver) => deliver(file, signal))
    const app = express()
    app.use('/api', authMiddleware, express.json())
    registerUsageRoutes(app, {})
    const server = app.listen(0, '127.0.0.1')
    try {
      await once(server, 'listening')
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/usage`
      const post = (path: string, authorized: boolean) => fetch(`${base}/${path}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...(authorized && { Authorization: `Bearer ${token.value}` }) }, body: JSON.stringify(query),
      })
      expect((await post('export-csv', false)).status).toBe(401)
      expect((await post('export-ticket', false)).status).toBe(401)
      expect((await fetch(`${base}/export-file`)).status).toBe(401)
      expect((await fetch(`${base}/export-file?ticket=${'x'.repeat(43)}`)).status).toBe(401)
      expect(write).not.toHaveBeenCalled()
      const response = await post('export-csv', true)
      expect(response.headers.get('Content-Disposition')).toBe(`attachment; filename="${fileName}"`)
      expect(response.headers.get('Content-Length')).toBe(String(content.length))
      expect(Buffer.from(await response.arrayBuffer())).toEqual(content)
      expect(await (await post('get-anomalies', true)).json()).toEqual({ success: true, data: ['resolved'] })
      const issue = async () => {
        const receipt = await post('export-ticket', true)
        expect(receipt.headers.get('Cache-Control')).toBe('no-store')
        const data = await receipt.json()
        expect(data).toEqual({ success: true, data: { ticket: expect.stringMatching(/^[\w-]{43}$/), fileName } })
        return `${base}/export-file?ticket=${data.data.ticket}`
      }
      const download = await issue()
      expect((await fetch(download, { method: 'POST' })).status).toBe(401)
      expect((await fetch(download, { method: 'HEAD' })).status).toBe(401)
      expect((await fetch(download, { headers: { Authorization: 'Bearer invalid' } })).status).toBe(401)
      expect((await fetch(download.replace('/export-file?', '/export-ticket?'), { method: 'POST' })).status).toBe(401)
      for (const attachment of await Promise.all([fetch(download), fetch(download)])) {
        expect(attachment.headers.get('Content-Disposition')).toBe(`attachment; filename="${fileName}"`)
        expect(attachment.headers.get('Cache-Control')).toBe('no-store')
        expect(Buffer.from(await attachment.arrayBuffer())).toEqual(content)
      }
      expect((await fetch(download)).status).toBe(401)
      expect(write).toHaveBeenCalledTimes(2)
      const revoked = await issue()
      token.value = randomBytes(32).toString('hex')
      expect((await fetch(revoked)).status).toBe(401)
    } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())) }
  })
})

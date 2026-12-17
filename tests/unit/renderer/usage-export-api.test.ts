import { randomBytes } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { usageApi } from '../../../src/renderer/api/usage.api'
import { clearServerUrl, setServerUrl } from '../../../src/renderer/api/transport'

const base = 'https://server.example.org/halo'
const fileName = 'halo-ai-usage-20261101-20261130.csv'
const query = { period: 'month' as const, offset: 0, timezone: 'UTC', workspaceIds: ['selected'] }

function mobile() {
  const token = randomBytes(24).toString('hex')
  const ticket = randomBytes(32).toString('base64url')
  const open = vi.fn().mockReturnValue(null)
  const reply = () => Response.json({ success: true, data: { ticket, fileName } })
  const request = vi.fn(async () => reply())
  vi.stubGlobal('window', { Capacitor: { isNativePlatform: () => true }, open })
  vi.stubGlobal('localStorage', { getItem: () => token })
  vi.stubGlobal('fetch', request)
  setServerUrl(base)
  return { token, ticket, request, open, reply }
}

afterEach(() => {
  clearServerUrl()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('mobile CSV download', () => {
  it('requests the system download without sending the access token or claiming a save', async () => {
    const { token, ticket, request, open } = mobile()
    expect(await usageApi.usageExportCsv(query, 'export')).toEqual({ success: true, data: { saved: false, handedOff: true, fileName } })
    expect(request).toHaveBeenCalledWith(`${base}/api/usage/export-ticket`, expect.objectContaining({
      method: 'POST', headers: expect.objectContaining({ Authorization: `Bearer ${token}` }), body: JSON.stringify(query),
    }))
    expect(open).toHaveBeenCalledWith(`${base}/api/usage/export-file?ticket=${ticket}`, '_blank', 'noopener,noreferrer')
  })

  it.each(['cancel', 'switch', 'invalid', 'rejected'])('opens nothing after %s', async reason => {
    const { request, open, reply } = mobile()
    request.mockImplementationOnce(async () => {
      if (reason === 'cancel') await usageApi.usageCancelExport('export')
      if (reason === 'switch') setServerUrl('https://elsewhere.example.org')
      if (reason === 'invalid') return Response.json({ success: true, data: { ticket: 'unexpected&query', fileName } })
      if (reason === 'rejected') return Response.json({ success: false, error: 'USAGE_EXPORT_TOO_LARGE' })
      return reply()
    })
    const result = await usageApi.usageExportCsv(query, 'export')
    expect(result.success).toBe(false)
    if (reason === 'rejected') expect(result.error).toBe('USAGE_EXPORT_TOO_LARGE')
    expect(open).not.toHaveBeenCalled()
  })

  it('does not leak a URL from the native error or treat an exception as a successful handoff', async () => {
    const { open, ticket } = mobile()
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    open.mockImplementationOnce(url => { throw new Error(url) })
    expect(await usageApi.usageExportCsv(query, 'export')).toEqual({ success: false })
    expect(warning).toHaveBeenCalledOnce()
    expect(JSON.stringify(warning.mock.calls)).not.toContain(ticket)
  })
})

import { randomBytes } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { pipeline } from 'node:stream/promises'
import type { Express, Request, Response } from 'express'
import { planUsageExport, writeUsageExport, usageReadHandlers } from '../../controllers/usage.controller'
import { getAccessToken, validateToken } from '../auth'

function failure(res: Response, key: string, error: unknown) {
  const message = error instanceof Error ? error.message : ''
  const expected = /^(?:USAGE_[A-Z_]+|Invalid usage|Too many usage|Too many message)/.test(message)
  if (!expected || message === 'USAGE_EXPORT_FAILED') console.warn('[Usage] Remote usage request failed', { method: key, code: (error as NodeJS.ErrnoException)?.code })
  if (!res.headersSent && !res.destroyed) res.json({ success: false, error: expected ? message : 'USAGE_REQUEST_FAILED' })
}
function handle(key: keyof typeof usageReadHandlers) {
  return async (req: Request, res: Response) => {
    try {
      const handler = usageReadHandlers[key] as (body?: unknown) => unknown
      res.json({ success: true, data: await handler(req.body) })
    } catch (error) { failure(res, key, error) }
  }
}

const ticketLifetime = 120_000
type CsvTickets = Map<string, (response: Response) => boolean>

// Hold the export job (including its concurrency slot and staging directory) until
// both the WebView and the system browser have fetched the file, or the job ends.
async function offerDownload(tickets: CsvTickets, res: Response, fileName: string, token: string,
  signal: AbortSignal, send: (response: Response, signal: AbortSignal) => Promise<void>) {
  if (!validateToken(token)) throw new Error('USAGE_EXPORT_FAILED')
  const ticket = randomBytes(32).toString('base64url')
  const expiresAt = Date.now() + ticketLifetime
  const deadline = new AbortController()
  const lifetime = AbortSignal.any([signal, deadline.signal])
  const transfers: Promise<void>[] = []
  let delivered = false
  const timeout = setTimeout(() => {
    if (!delivered || transfers.length === 2) console.warn('[Usage] Mobile CSV download timed out', { requests: transfers.length })
    deadline.abort()
  }, ticketLifetime).unref()
  try {
    await new Promise<void>(resolve => {
      const revoke = () => { tickets.delete(ticket); resolve() }
      lifetime.addEventListener('abort', revoke, { once: true })
      tickets.set(ticket, response => {
        if (Date.now() >= expiresAt || !validateToken(token)) {
          deadline.abort()
          return false
        }
        transfers.push(send(response, lifetime).then(() => { delivered = true }, error => {
          // A WebView may close its first request after reading just the headers.
          if (lifetime.aborted || (response.destroyed && error?.code === 'ERR_STREAM_PREMATURE_CLOSE')) return
          failure(response, 'usageDownloadCsv', error)
        }))
        if (transfers.length === 2) revoke()
        return true
      })
      res.set('Cache-Control', 'no-store').json({ success: true, data: { ticket, fileName } })
    })
    await Promise.all(transfers)
  } finally {
    clearTimeout(timeout)
    tickets.delete(ticket)
  }
}

async function downloadCsv(req: Request, res: Response, tickets?: CsvTickets) {
  const controller = new AbortController()
  const disconnect = () => { if (!res.writableFinished) controller.abort() }
  res.once('close', disconnect)
  try {
    const token = tickets ? getAccessToken() : null
    const plan = await planUsageExport(req.body)
    await writeUsageExport(plan, controller.signal, null, async (file, signal) => {
      const { size } = await stat(file)
      signal.throwIfAborted()
      const send = async (response: Response, transfer: AbortSignal) => {
        response.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Length': String(size),
          'Content-Disposition': `attachment; filename="${plan.fileName}"`, 'Access-Control-Expose-Headers': 'Content-Disposition',
          'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' })
        await pipeline(createReadStream(file), response, { signal: transfer })
      }
      if (!tickets) return send(res, signal)
      if (!token) throw new Error('USAGE_EXPORT_FAILED')
      return offerDownload(tickets, res, plan.fileName, token, signal, send)
    })
  } catch (error) {
    if (!controller.signal.aborted) failure(res, 'usageExportCsv', error)
  } finally { res.removeListener('close', disconnect) }
}

export function registerUsageRoutes(app: Express, options: { assistant?: boolean }) {
  if (options.assistant) return
  app.post('/api/usage/get-summary', handle('usageGetSummary'))
  app.post('/api/usage/get-breakdown', handle('usageGetBreakdown'))
  app.post('/api/usage/get-trend', handle('usageGetTrend'))
  app.post('/api/usage/get-tools', handle('usageGetTools'))
  app.post('/api/usage/get-input-sources', handle('usageGetInputSources'))
  app.post('/api/usage/get-fact-list', handle('usageGetFactList'))
  app.post('/api/usage/get-activities', handle('usageGetActivities'))
  app.post('/api/usage/get-work', handle('usageGetWork'))
  app.post('/api/usage/get-work-activities', handle('usageGetWorkActivities'))
  app.post('/api/usage/get-review', handle('usageGetReview'))
  app.post('/api/usage/get-run-summary', handle('usageGetRunSummary'))
  app.post('/api/usage/get-activity-detail', handle('usageGetActivityDetail'))
  app.post('/api/usage/get-anomalies', handle('usageGetAnomalies'))
  app.post('/api/usage/get-message-usage', handle('usageGetMessageUsage'))
  app.post('/api/usage/get-status', handle('usageGetStatus'))
  const tickets: CsvTickets = new Map()
  app.post('/api/usage/export-csv', (req, res) => downloadCsv(req, res))
  app.post('/api/usage/export-ticket', (req, res) => downloadCsv(req, res, tickets))
  app.get('/api/usage/export-file', (req, res) => {
    const ticket = req.query.ticket
    if (req.method !== 'GET' || typeof ticket !== 'string' || !tickets.get(ticket)?.(res)) {
      res.status(401).set('Cache-Control', 'no-store').json({ success: false, error: 'USAGE_EXPORT_EXPIRED' })
    }
  })
}

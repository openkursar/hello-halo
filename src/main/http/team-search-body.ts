import express, { type RequestHandler } from 'express'

// Localized titles are matched on the client. Keep the larger ID list behind authentication.
export function isTeamOutputSearch(method: string, path: string): boolean {
  return method === 'POST' && /^\/api\/teams\/[^/]+\/outputs\/search\/?$/i.test(path)
}

const parse = express.json({ limit: '1mb' })
export const parseTeamOutputSearch: RequestHandler = (req, res, next) => {
  if (!isTeamOutputSearch(req.method, req.path)) return next()
  parse(req, res, (error?: { type?: string }) => {
    if (!error) return next()
    if (error.type !== 'entity.too.large' && error.type !== 'entity.parse.failed') return next(error)
    console.warn('[HTTP] Output search rejected:', error.type)
    res.status(error.type === 'entity.too.large' ? 413 : 400).json({ success: false, error: 'Invalid or oversized output search' })
  })
}

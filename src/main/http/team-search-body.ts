import express, { type RequestHandler } from 'express'

// Localized titles are matched on the client. Keep the larger ID list behind authentication.
export function isTeamOutputSearch(method: string, path: string): boolean {
  return method === 'POST' && /^\/api\/teams\/[^/]+\/outputs\/search\/?$/i.test(path)
}

export function isTeamTaskList(method: string, path: string): boolean {
  return method === 'POST' && /^\/api\/teams\/native-tasks\/?$/i.test(path)
}

function parseQuery(limit: string, name: string): RequestHandler {
  const parse = express.json({ limit })
  return (req, res, next) => {
    parse(req, res, (error?: { type?: string }) => {
      if (!error) return next()
      if (error.type !== 'entity.too.large' && error.type !== 'entity.parse.failed') return next(error)
      console.warn(`[HTTP] ${name} rejected:`, error.type)
      res.status(error.type === 'entity.too.large' ? 413 : 400).json({ success: false, error: `Invalid or oversized ${name}` })
    })
  }
}

// Ranking needs the complete read and exclusion sets before pagination.
export const parseTeamTaskList = parseQuery('4mb', 'team task query')
const parseSearch = parseQuery('1mb', 'output search')
export const parseTeamOutputSearch: RequestHandler = (req, res, next) => {
  if (!isTeamOutputSearch(req.method, req.path)) return next()
  parseSearch(req, res, next)
}

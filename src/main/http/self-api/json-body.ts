/**
 * JSON request bodies for the self-API listener.
 *
 * A command line can re-encode inline text in the system code page before curl
 * sends it (Windows sends Chinese as GBK). Parsed as UTF-8, such a body turns
 * into replacement characters that a route stores with a 200, and the garbling
 * surfaces later in front of people. It is refused instead, with the fix.
 */

import { isUtf8 } from 'node:buffer'
import express, { type ErrorRequestHandler, type RequestHandler } from 'express'

const NOT_UTF8 = 'halo.self_api.body_not_utf8'

function assertUtf8(_req: unknown, _res: unknown, body: Buffer, encoding: string): void {
  if (encoding.toLowerCase() !== 'utf-8' || isUtf8(body)) return
  throw Object.assign(new Error('The request body is not valid UTF-8.'), { type: NOT_UTF8 })
}

/** `limit` as express.json takes it; omitted keeps its default. */
export function createSelfApiJsonParser(limit?: string): RequestHandler {
  return express.json({ verify: assertUtf8, ...(limit ? { limit } : {}) })
}

/** Must directly follow a parser made above; answers its encoding refusal and passes every other error on. */
export const rejectNonUtf8Body: ErrorRequestHandler = (err, req, res, next) => {
  if ((err as { type?: unknown } | null)?.type !== NOT_UTF8) return next(err)
  console.warn(`[SelfApi] Refused a request body that is not UTF-8: method=${req.method} path=${req.path}`)
  res.status(400).json({
    success: false,
    code: NOT_UTF8,
    error:
      'The request body is not valid UTF-8, so its text would have been stored garbled. Nothing was changed. ' +
      'This is probably inline text that the command line re-encoded in the system code page (Windows does this for Chinese). ' +
      'Write the JSON to a file saved as UTF-8 and send it with --data-binary "@<file>", keeping ' +
      '-H "Content-Type: application/json". Then retry once.',
  })
}

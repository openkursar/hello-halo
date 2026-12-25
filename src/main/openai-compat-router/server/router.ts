/**
 * Express Router
 *
 * Defines API routes for the OpenAI compatibility layer
 */

import express, { type Express, type Request, type Response } from 'express'
import type { AnthropicRequest } from '../types'
import { decodeBackendConfig, DELEGATED_ROUTING_HEADER } from '../utils'
import { GROUP_MODEL_ID } from '../../../shared/types/ai-sources'
import { handleMessagesRequest, handleCountTokensRequest } from './request-handler'
import { handleResponsesRequest } from './codex-responses-handler'
import { handleGroupMessagesRequest } from './group-dispatch'
import { resolveGroupPlan } from './request-groups'
import { withCurrentCredentials } from './request-credentials'
import { createUsageRequest, HALO_USAGE_HEADERS } from './usage-dispatch'

// The sending engine uses the same uncompressed JSON ceiling as the parser.
export const ROUTER_MAX_REQUEST_BYTES = 50 * 1024 * 1024

export interface RouterOptions {
  debug?: boolean
  timeoutMs?: number
}

/**
 * Create and configure the Express application
 */
export function createApp(options: RouterOptions = {}): Express {
  const app = express()
  const { debug = false, timeoutMs } = options

  // Body parser with large limit for images
  // verify callback captures the raw body buffer before JSON parsing,
  // enabling zero-cost forwarding when interceptors don't modify the request.
  app.use(express.json({
    limit: ROUTER_MAX_REQUEST_BYTES,
    verify: (req: any, _res, buf) => {
      req.rawBody = buf
    }
  }))

  app.use((error: unknown, _req: Request, res: Response, next: express.NextFunction) => {
    if ((error as { type?: string } | null)?.type !== 'entity.too.large') return next(error)
    console.warn(`[Router] request_rejected reason=entity_too_large limit_bytes=${ROUTER_MAX_REQUEST_BYTES}`)
    res.status(413).json({
      type: 'error',
      error: { type: 'request_too_large', message: `The request exceeds the local ${ROUTER_MAX_REQUEST_BYTES} byte limit. Reduce the size of the attached files or conversation.` }
    })
  })

  // Health check endpoint
  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', timestamp: new Date().toISOString() })
  })

  // Main messages endpoint
  app.post('/v1/messages', async (req: Request, res: Response) => {
    const anthropicRequest = (req.body || {}) as AnthropicRequest

    // Extract API key from header. Delegated callers authenticate themselves,
    // so their Authorization header belongs to the upstream and x-api-key is
    // absent — their backend config arrives on a dedicated header instead.
    const rawKey = req.headers['x-api-key'] ?? req.headers[DELEGATED_ROUTING_HEADER]
    const rawKeyStr = Array.isArray(rawKey) ? rawKey[0] : rawKey

    if (!rawKeyStr) {
      console.log(`[Router] decode_backend_config_failed endpoint=/v1/messages reason=missing_x_api_key from=${req.ip || ''}:${req.socket?.remotePort ?? ''}`)
      return res.status(401).json({
        type: 'error',
        error: { type: 'authentication_error', message: 'x-api-key is required' }
      })
    }

    // Decode backend configuration from API key
    const decodedConfig = decodeBackendConfig(String(rawKeyStr))
    if (!decodedConfig) {
      console.log(`[Router] decode_backend_config_failed endpoint=/v1/messages reason=invalid_format raw_head="${String(rawKeyStr).slice(0, 200).replace(/"/g, "'")}" from=${req.ip || ''}:${req.socket?.remotePort ?? ''}`)
      return res.status(400).json({
        type: 'error',
        error: {
          type: 'invalid_request_error',
          message: 'Invalid x-api-key format. Expect base64(JSON.stringify({ url, key, model?, apiType? }))'
        }
      })
    }

    console.log(`[Router] in_detail endpoint=/v1/messages method=${req.method} url=${req.url} from=${req.ip || ''}:${req.socket?.remotePort ?? ''} backend_host=${(() => { try { return new URL(decodedConfig.url).host } catch { return decodedConfig.url } })()} model_override=${decodedConfig.model || ''} api_type=${decodedConfig.apiType || ''} ts=${Date.now()}`)

    // Forward all SDK headers for transparent passthrough, excluding hop-by-hop
    // headers and those that will be overridden by fetchAnthropicUpstream.
    // Upstream may validate any header at any time — we must not silently drop them.
    const HOP_BY_HOP = new Set([
      'host', 'connection', 'content-length', 'transfer-encoding', 'x-api-key',
      // Router-local routing identity; upstream must never see it.
      DELEGATED_ROUTING_HEADER
    ])
    const sdkHeaders: Record<string, string> = {}
    for (const [key, value] of Object.entries(req.headers)) {
      if (!HOP_BY_HOP.has(key) && !HALO_USAGE_HEADERS.has(key) && value) {
        sdkHeaders[key] = Array.isArray(value) ? value[0] : value
      }
    }
    const queryString = req.url.includes('?') ? req.url.split('?')[1] : undefined

    const rawBody = (req as any).rawBody as Buffer | undefined
    const usageRequest = createUsageRequest(req.headers, anthropicRequest.model, decodedConfig.usageSessionKey)

    // A load-balancing group is named by id in the session's config; each member
    // brings its own account's credential, so the session's own is not resolved.
    const groupPlan = decodedConfig.sourceId ? resolveGroupPlan(decodedConfig.sourceId) : null
    if (groupPlan) {
      return handleGroupMessagesRequest(anthropicRequest, decodedConfig, groupPlan, res, {
        debug, timeoutMs, sdkHeaders, queryString, rawBody, usageRequest
      })
    }
    if (decodedConfig.model === GROUP_MODEL_ID) {
      console.warn(`[Router] group_missing source=${decodedConfig.sourceId ?? ''}: the group this session names no longer exists`)
      return res.status(404).json({
        type: 'error',
        error: { type: 'not_found_error', message: 'This load-balancing group no longer exists. Choose another model.' }
      })
    }

    const credentialed = await withCurrentCredentials(decodedConfig)
    if ('error' in credentialed) {
      return res.status(401).json({ type: 'error', error: { type: 'authentication_error', message: credentialed.error } })
    }

    // Handle the request
    await handleMessagesRequest(anthropicRequest, credentialed.config, res, {
      debug, timeoutMs, sdkHeaders, queryString, rawBody, usageRequest
    })
  })

  app.post('/v1/responses', async (req: Request, res: Response) => {
    const rawAuth = req.headers.authorization
    const auth = Array.isArray(rawAuth) ? rawAuth[0] : rawAuth
    const token = auth?.startsWith('Bearer ') ? auth.slice('Bearer '.length) : undefined

    if (!token) {
      console.log(`[Router] decode_backend_config_failed endpoint=/v1/responses reason=missing_bearer from=${req.ip || ''}:${req.socket?.remotePort ?? ''}`)
      return res.status(401).json({
        error: { type: 'authentication_error', message: 'Authorization Bearer token is required' }
      })
    }

    const decodedConfig = decodeBackendConfig(token)
    if (!decodedConfig) {
      console.log(`[Router] decode_backend_config_failed endpoint=/v1/responses reason=invalid_format raw_head="${String(token).slice(0, 200).replace(/"/g, "'")}" from=${req.ip || ''}:${req.socket?.remotePort ?? ''}`)
      return res.status(400).json({
        error: {
          type: 'invalid_request_error',
          message: 'Invalid Authorization token format. Expect Bearer base64(JSON.stringify({ url, key, model?, apiType? }))'
        }
      })
    }

    console.log(`[Router] in_detail endpoint=/v1/responses method=${req.method} url=${req.url} from=${req.ip || ''}:${req.socket?.remotePort ?? ''} backend_host=${(() => { try { return new URL(decodedConfig.url).host } catch { return decodedConfig.url } })()} model_override=${decodedConfig.model || ''} api_type=${decodedConfig.apiType || ''} ts=${Date.now()}`)

    if (decodedConfig.sourceId && (resolveGroupPlan(decodedConfig.sourceId) || decodedConfig.model === GROUP_MODEL_ID)) {
      console.warn(`[Router] group_refused endpoint=/v1/responses source=${decodedConfig.sourceId}: groups are served on the Messages endpoint only`)
      return res.status(400).json({
        error: { type: 'invalid_request_error', message: 'Load-balancing groups are not available on this endpoint.' }
      })
    }

    const credentialed = await withCurrentCredentials(decodedConfig)
    if ('error' in credentialed) {
      return res.status(401).json({ error: { type: 'authentication_error', message: credentialed.error } })
    }

    // Collect SDK headers so the handler can restore session-affinity headers
    // onto the upstream request.
    const HOP_BY_HOP = new Set([
      'host', 'connection', 'content-length', 'transfer-encoding', 'authorization',
      // Router-local routing identity; upstream must never see it.
      DELEGATED_ROUTING_HEADER
    ])
    const sdkHeaders: Record<string, string> = {}
    for (const [key, value] of Object.entries(req.headers)) {
      if (!HOP_BY_HOP.has(key) && !HALO_USAGE_HEADERS.has(key) && value) {
        sdkHeaders[key] = Array.isArray(value) ? value[0] : value
      }
    }

    const request = req.body || {}
    const usageRequest = createUsageRequest(req.headers, request.model, decodedConfig.usageSessionKey)
    await handleResponsesRequest(request, credentialed.config, res, { debug, timeoutMs, sdkHeaders, usageRequest })
  })

  // Token counting endpoint
  app.post('/v1/messages/count_tokens', (req: Request, res: Response) => {
    const { messages, system, model } = (req.body || {}) as { messages?: unknown; system?: unknown; model?: string }
    const result = handleCountTokensRequest(messages, system, model)
    res.json(result)
  })

  // Matched routes log their own requests; anything else falls through to
  // Express's default 404.
  app.use((req, _res, next) => {
    console.warn(`[Router] unmatched_route method=${req.method} url=${req.url}`)
    next()
  })

  return app
}

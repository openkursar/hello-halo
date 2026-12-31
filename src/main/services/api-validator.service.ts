/**
 * API Validator Service
 *
 * Validates the selected API connection through Halo SDK, independently of the default engine.
 * This ensures the entire pipeline (router, SDK, upstream API) works correctly.
 *
 * Why use SDK instead of direct HTTP?
 * 1. Tests the complete data path including OpenAI compat router
 * 2. Handles proxy/network configurations correctly
 * 3. Validates credentials in the same way production code does
 *
 * Uses the same SDK pattern as the agent module (session-manager.ts)
 */

import { createSession } from './agent/resolved-sdk'
import { ensureOpenAICompatRouter, encodeBackendConfig, normalizeApiUrl, resolveOpenAIWireEndpoint } from '../openai-compat-router'
import type { BackendConfig } from '../openai-compat-router'
import { buildSdkEnv } from './agent/sdk-config'
import { getTempSpacePath } from '../foundation/config.service'
import { DEFAULT_MODEL } from '../../shared/types/ai-sources'
import { getHeadlessElectronPath } from './agent/helpers'
import { normalizeApiKey } from '../../shared/api-key'
import { redactApiKey } from '../../shared/gateway-error-text'
import type { ApiValidationProtocol } from '../../shared/rpc/contracts/config.contract'
import {
  EngineFailure,
  describeConnectionFailure,
  describeEndedStream,
  noticeFromEngineTexts,
  type ConnectionFailure,
  type FailureNotice
} from './api-validator-failure'

// Re-export normalizeApiUrl for external use (moved to router module)
export { normalizeApiUrl } from '../openai-compat-router'

export interface ValidateApiParams {
  apiKey: string
  apiUrl: string
  provider: ApiValidationProtocol
  model?: string
}

export interface ValidateApiResult {
  valid: boolean
  message?: string
  /** The gateway's own words about a refusal: key redacted, bounded, never markup. */
  detail?: string
  model?: string
  normalizedUrl: string
}

interface ValidationFrame {
  type?: string
  subtype?: string
  is_error?: boolean
  error?: unknown
  errors?: unknown
  result?: unknown
  error_status?: unknown
  error_message?: unknown
  message?: { content?: Array<{ type?: string; text?: unknown }> }
}

interface ValidationSession {
  send(message: string): void | Promise<void>
  stream(): AsyncIterable<ValidationFrame>
  close(): void
}

function validationFrameError(frame: ValidationFrame, apiKey: string): EngineFailure {
  const details = [frame.error, ...(Array.isArray(frame.errors) ? frame.errors : []), frame.result]
  if (frame.type === 'assistant' && frame.error) {
    details.push(...(frame.message?.content ?? []).filter(block => block.type === 'text').map(block => block.text))
  }
  const texts = details.filter((value): value is string => typeof value === 'string').map(value => redactApiKey(value, apiKey).slice(0, 2000))
  return new EngineFailure(texts.join('\n') || 'Connection failed', noticeFromEngineTexts(texts))
}

/** What the engine says it is retrying: the gateway's status and words, when it gave any. */
function retryNotice(frame: ValidationFrame, apiKey: string): FailureNotice {
  return {
    status: typeof frame.error_status === 'number' ? frame.error_status : undefined,
    reason: typeof frame.error_message === 'string' ? redactApiKey(frame.error_message, apiKey).slice(0, 2000) : undefined
  }
}

/**
 * Validate API connection by sending a test message through SDK
 *
 * This function:
 * 1. Normalizes the URL based on provider type
 * 2. Starts the OpenAI compat router if needed
 * 3. Creates a temporary SDK session with the test config
 * 4. Sends a minimal test message and streams response
 * 5. Returns validation result
 *
 * Uses the same SDK pattern as session-manager.ts: send() + stream()
 */
export async function validateApiConnection(params: ValidateApiParams): Promise<ValidateApiResult> {
  const { apiUrl, provider, model } = params
  // The string a saved account chats with; a key padded by a paste is tested, and redacted, without its padding.
  const apiKey = normalizeApiKey(params.apiKey)

  // Step 1: Normalize URL
  const normalizedUrl = normalizeApiUrl(apiUrl, provider)
  // GPT-5.x/GPT-6.x on OpenAI's own API only work through /v1/responses.
  // The test must hit the same endpoint a real chat will use.
  const wire = provider === 'openai' && model
    ? resolveOpenAIWireEndpoint(normalizedUrl, model)
    : { url: normalizedUrl, apiType: provider === 'responses' ? 'responses' as const : undefined }

  // Step 2: Build backend config for router
  let anthropicBaseUrl: string
  let anthropicApiKey: string

  if (provider !== 'anthropic') {
    // Route through OpenAI compat router
    const routerInfo = await ensureOpenAICompatRouter({ debug: false })

    const backendConfig: BackendConfig = { ...wire, key: apiKey }

    anthropicBaseUrl = routerInfo.baseUrl
    anthropicApiKey = encodeBackendConfig(backendConfig)
  } else {
    // Direct Anthropic API
    anthropicBaseUrl = normalizedUrl
    anthropicApiKey = apiKey
  }

  // Step 3: Determine test model
  // For OpenAI compat: MUST use the user-configured model, because each provider has its own
  // model namespace (e.g. Gemini uses 'gemini-2.5-pro', not Claude model names).
  // Do NOT fall back to a Claude model name for OpenAI-compat providers — providers like Gemini
  // will reject unknown model IDs such as 'claude-sonnet-4-20250514' with a 404/400 error.
  // For Anthropic: use model from config or the default Claude Sonnet.
  if (provider !== 'anthropic' && !model) {
    return {
      valid: false,
      normalizedUrl,
      message: 'Please select a model before testing the connection'
    }
  }
  const testModel = model || DEFAULT_MODEL

  const { url: baseUrl, ...routing } = wire
  const sdkProvider = provider === 'responses' ? 'openai' : provider
  return validateSession({ baseUrl, apiKey, model: testModel, provider: sdkProvider, ...routing }, normalizedUrl, anthropicBaseUrl, anthropicApiKey, testModel)
}

/** Use the saved account's complete routing descriptor, including OAuth, headers and proxy policy. */
export async function validateSavedModel(credentials: import('./agent').ApiCredentials): Promise<boolean> {
  if (credentials.delegatedAuth || !credentials.model) return false
  const { resolveCredentialsForSdk } = await import('./agent')
  const route = await resolveCredentialsForSdk(credentials, undefined, 'halo')
  return (await validateSession(credentials, credentials.baseUrl, route.anthropicBaseUrl, route.anthropicApiKey, route.sdkModel)).valid
}

async function validateSession(credentials: import('./agent').ApiCredentials, normalizedUrl: string, anthropicBaseUrl: string, anthropicApiKey: string, testModel: string): Promise<ValidateApiResult> {
  const { apiKey } = credentials
  const electronPath = getHeadlessElectronPath()

  // Step 5: Create temporary SDK session with same pattern as session-manager.ts
  const abortController = new AbortController()

  let session: ValidationSession | undefined
  let sessionClosed = false
  let cleanupFailed = false
  let timedOut = false
  let timeoutId: ReturnType<typeof setTimeout> | undefined
  const closeSession = () => {
    if (!session || sessionClosed) return
    sessionClosed = true
    try { session.close() }
    catch {
      cleanupFailed = true
      console.warn('[API Validator] Temporary validation session close failed; cleanup may be incomplete')
    }
  }
  const timeout = new Promise<never>((_resolve, reject) => {
    timeoutId = setTimeout(() => {
      timedOut = true
      abortController.abort()
      reject(new Error('Connection timeout'))
    }, 15000)
  })
  let lastRetry: FailureNotice | undefined
  let failureStatus: number | undefined
  let outcome: ValidateApiResult
  const failed = (failure: ConnectionFailure): ValidateApiResult => {
    failureStatus = failure.status
    return { valid: false, normalizedUrl, message: failure.message, ...(failure.detail && { detail: failure.detail }) }
  }

  try {
    const sdkOptions: Record<string, unknown> = {
      engineId: 'halo',
      model: testModel,
      apiCredentials: credentials,
      // Halo's own temp space, never the OS temp dir: on macOS the latter is the
      // shared $TMPDIR that Chromium fills with short-lived `.<bundle-id>.XXXXXX`
      // files, and a CLI subprocess rooted there races their deletion (ENOENT).
      cwd: getTempSpacePath(),
      abortController,
      // Use buildSdkEnv for consistent environment setup matching the agent module.
      // This includes CLAUDE_CONFIG_DIR, proxy normalization, and all required flags.
      env: buildSdkEnv({
        anthropicApiKey,
        anthropicBaseUrl
      }),
      systemPrompt: 'Reply with exactly: OK',
      maxTurns: 1,
      tools: [],
      allowedTools: [],
      permissionMode: 'bypassPermissions' as const,
      executable: electronPath,
      executableArgs: ['--no-warnings'],
      extraArgs: {
        'dangerously-skip-permissions': null
      }
    }

    const validate = async () => {
      session = await createSession(sdkOptions) as ValidationSession
      if (abortController.signal.aborted) {
        // Creation can finish after the deadline even when the adapter ignores cancellation.
        closeSession()
        throw new Error('Connection timeout')
      }
      await session.send('test')
      if (abortController.signal.aborted) throw new Error('Connection timeout')
      let answered = false
      for await (const msg of session.stream()) {
        if (abortController.signal.aborted) throw new Error('Connection timeout')
        if (msg.type === 'system' && msg.subtype === 'api_retry') {
          lastRetry = retryNotice(msg, apiKey)
          continue
        }
        if (msg.type === 'error' || (msg.type === 'assistant' && msg.error)) throw validationFrameError(msg, apiKey)
        if (msg.type === 'assistant') answered = true
        if (msg.type === 'result') {
          if (msg.subtype !== 'success' || msg.is_error !== false || (Array.isArray(msg.errors) && msg.errors.length > 0)) {
            throw validationFrameError(msg, apiKey)
          }
          // A gateway that refuses with a success status leaves a turn that ended without any reply.
          return answered ? 'answered' : 'empty'
        }
      }
      return 'ended'
    }
    const verdict = await Promise.race([validate(), timeout])
    if (verdict === 'answered') {
      outcome = { valid: true, normalizedUrl, model: testModel, message: 'Connection successful' }
    } else {
      const failure = verdict === 'ended' ? describeEndedStream(lastRetry, apiKey) : undefined
      outcome = failure ? failed(failure) : { valid: false, normalizedUrl, message: 'No response received from API' }
    }
  } catch (error) {
    outcome = failed(describeConnectionFailure(error, { timedOut, lastRetry }, apiKey))
  } finally {
    clearTimeout(timeoutId)
    abortController.abort()
    closeSession()
  }
  if (cleanupFailed) outcome = { valid: false, normalizedUrl, message: 'Connection failed' }
  const log = outcome.valid ? console.log : console.warn
  // The gateway's words stay out of the log: the router already records the reply it saw.
  log('[API Validator] Validation complete:', { valid: outcome.valid, message: outcome.message, ...(failureStatus !== undefined && { status: failureStatus }) })
  return outcome
}

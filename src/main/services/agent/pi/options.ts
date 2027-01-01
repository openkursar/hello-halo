/** Build one session's Pi launch spec without modifying the user's Pi profile. */
import { getConfig } from '../../../foundation/config.service'
import { clampModelRuntimeLimits } from '../../../../shared/constants/model-runtime-limits'
import {
  copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync,
  readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'fs'
import { homedir, tmpdir } from 'os'
import path from 'path'
import type { EffectiveReasoning } from '@hello-halo/agent-sdk/collaboration'
import { encodeBackendConfig, ensureOpenAICompatRouter, normalizeApiUrl } from '../../../openai-compat-router'
import { isReasoningEffortLevel } from '../../../../shared/constants/reasoning-effort'
import { credentialsToBackendConfig } from '../helpers'
import { getCleanUserEnv, getSdkApiCredentials } from '../sdk-config'
import { hostSystemPromptText } from '../system-prompt'
import { selectedPiExecutable } from './resolve'
import { PI_PROVIDER, resolvePiModel, routerExtension } from './routing'
import type { PiLaunchSpec } from './types'

export interface PiResolvedOptions {
  launch: PiLaunchSpec
  model: string
  provider: string
  /** Private directory containing the provider extension, overlay agent dir and optional prompt. */
  sessionDir: string
}

const RESOURCE_LIST_KEYS = ['extensions', 'skills', 'prompts', 'themes'] as const

function expandHome(value: string): string {
  if (value === '~') return homedir()
  if (value.startsWith('~/') || value.startsWith('~\\')) {
    return path.join(homedir(), value.slice(2))
  }
  return value
}

function resolveRelativePath(value: string, baseDir: string): string {
  if (value.startsWith('./') || value.startsWith('../') || value.startsWith('.\\') || value.startsWith('..\\')) {
    return path.resolve(baseDir, value)
  }
  return value
}

function resolveResourceEntry(entry: unknown, baseDir: string): unknown {
  if (typeof entry !== 'string') return entry
  const prefix = entry.startsWith('+') || entry.startsWith('-') || entry.startsWith('!') ? entry[0] : ''
  const raw = prefix ? entry.slice(1) : entry
  return prefix + resolveRelativePath(raw, baseDir)
}

function resolvePackageEntry(entry: unknown, baseDir: string): unknown {
  if (typeof entry === 'string') return resolveRelativePath(entry, baseDir)
  if (entry && typeof entry === 'object' && !Array.isArray(entry) && typeof (entry as { source?: unknown }).source === 'string') {
    const obj = entry as Record<string, unknown>
    return { ...obj, source: resolveRelativePath(obj.source as string, baseDir) }
  }
  return entry
}

function defaultPiSessionDir(workDir: string, agentDir: string): string {
  const resolvedCwd = path.resolve(workDir)
  const safePath = `--${resolvedCwd.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`
  return path.join(agentDir, 'sessions', safePath)
}

function linkUserEntry(source: string, target: string, isDirectory: boolean): void {
  if (isDirectory) {
    symlinkSync(source, target, process.platform === 'win32' ? 'junction' : 'dir')
    return
  }
  try {
    symlinkSync(source, target, 'file')
  } catch (error: any) {
    if (error?.code !== 'EPERM' && error?.code !== 'EACCES') throw error
    try {
      linkSync(source, target)
    } catch {
      copyFileSync(source, target)
    }
  }
}

/**
 * Create a per-session Pi agent directory overlay that inherits the user's
 * skills, extensions, sessions and settings while setting `steeringMode: "all"`
 * without writing to the user's standalone `settings.json`.
 */
function preparePiAgentDir(sessionDir: string, workDir: string, env: Record<string, string>): void {
  const userAgentDir = env.PI_CODING_AGENT_DIR
    ? path.resolve(expandHome(env.PI_CODING_AGENT_DIR))
    : path.join(homedir(), '.pi', 'agent')
  const overlayDir = path.join(sessionDir, 'agent')
  mkdirSync(overlayDir, { recursive: true })

  let linkedSessions = false
  if (existsSync(userAgentDir)) {
    for (const name of readdirSync(userAgentDir)) {
      if (name === 'settings.json' || name === 'settings.json.lock') continue
      const source = path.join(userAgentDir, name)
      let isDirectory = false
      try {
        isDirectory = statSync(source).isDirectory()
      } catch {
        continue
      }
      linkUserEntry(source, path.join(overlayDir, name), isDirectory)
      if (name === 'sessions' && isDirectory) linkedSessions = true
    }
  }

  let settings: Record<string, unknown> = {}
  const userSettingsPath = path.join(userAgentDir, 'settings.json')
  if (existsSync(userSettingsPath)) {
    try {
      const raw = readFileSync(userSettingsPath, 'utf8').replace(/^\uFEFF/, '')
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        settings = { ...(parsed as Record<string, unknown>) }
      }
    } catch (error) {
      console.warn('[Pi][options] Could not parse user Pi settings.json; continuing with defaults:', error)
    }
  }

  if (typeof settings.sessionDir === 'string') {
    settings.sessionDir = resolveRelativePath(settings.sessionDir, userAgentDir)
  }
  for (const key of RESOURCE_LIST_KEYS) {
    if (Array.isArray(settings[key])) {
      settings[key] = (settings[key] as unknown[]).map(entry => resolveResourceEntry(entry, userAgentDir))
    }
  }
  if (Array.isArray(settings.packages)) {
    settings.packages = (settings.packages as unknown[]).map(entry => resolvePackageEntry(entry, userAgentDir))
  }
  settings.steeringMode = 'all'
  writeFileSync(path.join(overlayDir, 'settings.json'), JSON.stringify(settings, null, 2) + '\n')

  if (!linkedSessions && !env.PI_CODING_AGENT_SESSION_DIR && typeof settings.sessionDir !== 'string') {
    env.PI_CODING_AGENT_SESSION_DIR = defaultPiSessionDir(workDir, userAgentDir)
  }
  env.PI_CODING_AGENT_DIR = overlayDir
}

export async function resolvePiOptions(
  sdkOptions: Record<string, any>
): Promise<PiResolvedOptions> {
  const credentials = getSdkApiCredentials(sdkOptions)
  const workDir = sdkOptions.cwd || process.cwd()

  const executable = await selectedPiExecutable(getConfig().agent?.piRuntime)
  if (!executable) {
    throw new Error('Reconnect the local Pi installation in Settings.')
  }

  const { model, fellBack } = resolvePiModel(sdkOptions.model, credentials.model)
  if (fellBack) {
    console.warn(
      `[Pi][options] no model on the source; falling back to ${model}`
    )
  }

  // Pi runs with `--thinking off` and leaves effort to the loopback router, so
  // the router key carries the level on every session: frozen reasoning first,
  // then the conversation's pick ('off' included), then the resolved session
  // level. Pi emits only `thinking: { type: 'disabled' }`, which the router
  // reshapes from this one field on both wires.
  const router = await ensureOpenAICompatRouter({ debug: false })
  const inheritedReasoning: EffectiveReasoning | undefined = sdkOptions.inheritedReasoning
    ? { ...sdkOptions.inheritedReasoning }
    : undefined
  // Native Anthropic sources carry a bare Messages root without an apiType;
  // Pi speaks Anthropic Messages to the router, so send native and explicit
  // passthrough accounts to the Messages passthrough path (not OpenAI conversion).
  const nativeAnthropic = credentials.provider === 'anthropic' || credentials.apiType === 'anthropic_passthrough'
  const backend = credentialsToBackendConfig(credentials, nativeAnthropic ? {
    url: normalizeApiUrl(credentials.baseUrl, 'anthropic_passthrough'),
    apiType: 'anthropic_passthrough',
  } : undefined)
  if (inheritedReasoning && !(credentials.isGroup && inheritedReasoning.mode === 'provider-default')) {
    const inheritedEffort = inheritedReasoning.mode === 'effort' || inheritedReasoning.mode === 'adaptive'
      ? inheritedReasoning.effort
      : 'off'
    backend.pickedReasoningEffort = isReasoningEffortLevel(inheritedEffort) ? inheritedEffort : undefined
    backend.reasoningEffort = inheritedEffort
  } else {
    const effort = isReasoningEffortLevel(sdkOptions.pickedReasoningEffort) ? sdkOptions.pickedReasoningEffort
      : isReasoningEffortLevel(sdkOptions.reasoningEffort) ? sdkOptions.reasoningEffort
        : undefined
    backend.pickedReasoningEffort = effort
    if (effort) backend.reasoningEffort = effort
  }
  const apiKey = encodeBackendConfig(backend)

  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(getCleanUserEnv())) {
    if (value !== undefined) env[key] = value
  }
  env.HALO_PI_ROUTER_KEY = apiKey

  const appendText = hostSystemPromptText(sdkOptions.systemPrompt)
  const sessionDir = mkdtempSync(path.join(tmpdir(), 'halo-pi-'))
  try {
    preparePiAgentDir(sessionDir, workDir, env)
    const extension = path.join(sessionDir, 'provider.mjs')
    const limits = clampModelRuntimeLimits(credentials.capabilities)
    writeFileSync(extension, routerExtension(model, router.baseUrl, limits))
    const args = [
      '--mode', 'rpc', '--extension', extension,
      '--provider', PI_PROVIDER, '--model', model,
      '--thinking', 'off', '--approve',
    ]
    if (appendText) {
      const prompt = path.join(sessionDir, 'append-system-prompt.md')
      writeFileSync(prompt, appendText)
      args.push('--append-system-prompt', prompt)
    }
    if (typeof sdkOptions.resume === 'string' && sdkOptions.resume) args.push('--session-id', sdkOptions.resume)
    return {
      launch: { command: executable, args, env, cwd: workDir },
      model,
      provider: PI_PROVIDER,
      sessionDir,
    }
  } catch (error) {
    rmSync(sessionDir, { recursive: true, force: true })
    throw error
  }
}

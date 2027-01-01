/** Build one session's Pi launch spec without modifying the user's Pi profile. */
import { getConfig } from '../../../foundation/config.service'
import { clampModelRuntimeLimits } from '../../../../shared/constants/model-runtime-limits'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { homedir, tmpdir } from 'os'
import { randomUUID } from 'node:crypto'
import path from 'path'
import type { EffectiveReasoning } from '@hello-halo/agent-sdk/collaboration'
import { encodeBackendConfig, ensureOpenAICompatRouter, normalizeApiUrl } from '../../../openai-compat-router'
import { isReasoningEffortLevel } from '../../../../shared/constants/reasoning-effort'
import { reasoningEffortProfileById } from '../../../../shared/constants/reasoning-effort-profiles'
import { credentialsToBackendConfig } from '../helpers'
import { getCleanUserEnv, getSdkApiCredentials, selfApiEnvironment } from '../sdk-config'
import { isApiRefMcpServer } from '../../api-ref'
import { applyOfficeRuntimeEnv } from '../../office-runtime'
import { hostSystemPromptText } from '../system-prompt'
import { applySessionHostEnvironment } from '../session-host-env'
import { selectedPiExecutable } from './resolve'
import { PI_PROVIDER, resolvePiModel, routerExtension } from './routing'
import type { PiLaunchSpec } from './types'
import { PiTools } from './tools'

export interface PiResolvedOptions {
  launch: PiLaunchSpec
  model: string
  provider: string
  /** Private directory containing the provider extension and optional prompt. */
  sessionDir: string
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

  // A disabled wire block suppresses provider-specific efforts. Leave thinking
  // enabled for passthrough values and for groups with no explicit pick.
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
    const picked = sdkOptions.pickedReasoningEffort
    const resolved = sdkOptions.reasoningEffort
    const effort = isReasoningEffortLevel(picked) ? picked : resolved
    // Groups choose a model per request. A default depth must not override that member.
    if (!credentials.isGroup || isReasoningEffortLevel(picked) || resolved === 'off') {
      if (isReasoningEffortLevel(effort)) backend.pickedReasoningEffort = effort
      if (effort) backend.reasoningEffort = effort
    }
  }
  if (credentials.isGroup) backend.piGroupThinking = true
  const apiKey = encodeBackendConfig(backend)

  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(getCleanUserEnv())) {
    if (value !== undefined) env[key] = value
  }
  delete env.WEBCLI_HOST_ENDPOINT
  delete env.WEBCLI_HOST_TOKEN
  // Fresh scheduled runs create a transient session without the session manager.
  if (!sdkOptions.sessionHostEnv && sdkOptions.workerGroup) await applySessionHostEnvironment(sdkOptions)
  Object.assign(env, sdkOptions.sessionHostEnv)
  applyOfficeRuntimeEnv(env)
  delete env.HALO_PI_ROUTER_KEY
  const challenge = randomUUID()

  const hostTools = new PiTools()
  const sessionDir = mkdtempSync(path.join(tmpdir(), 'halo-pi-'))
  try {
    await hostTools.prepare(sdkOptions)
    if (isApiRefMcpServer(sdkOptions.mcpServers?.['halo-api-ref']) &&
        hostTools.descriptors.some(tool => tool.name === 'mcp__halo-api-ref__halo_api_ref')) {
      Object.assign(env, selfApiEnvironment(sdkOptions.env))
    }
    const appendText = [hostSystemPromptText(sdkOptions.systemPrompt), ...hostTools.instructions].filter(Boolean).join('\n\n')
    const extension = path.join(sessionDir, 'provider.mjs')
    const limits = clampModelRuntimeLimits(credentials.capabilities)
    const disabled = new Set<string>(sdkOptions.disallowedTools)
    const excluded = ['Read', 'Write', 'Edit', 'Bash', 'Grep'].filter(name => disabled.has(name)).map(name => name.toLowerCase())
    writeFileSync(extension, routerExtension(model, router.baseUrl, limits, challenge, hostTools.descriptors, {
      maxTurns: sdkOptions.maxTurns, excluded, required: sdkOptions.requiredMcpTools,
    }))
    // Pi's set_steering_mode persists the preference. Isolate settings but keep
    // the native session directory Pi derives from the original profile and cwd.
    const profile = env.PI_CODING_AGENT_DIR || path.join(homedir(), '.pi', 'agent')
    const folder = `--${path.resolve(workDir).replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`
    env.PI_CODING_AGENT_SESSION_DIR ||= path.join(profile, 'sessions', folder)
    env.PI_CODING_AGENT_DIR = sessionDir
    env.PI_SKIP_VERSION_CHECK = '1'
    writeFileSync(path.join(sessionDir, 'settings.json'), JSON.stringify({ steeringMode: 'all' }))
    const picked = backend.pickedReasoningEffort
    const thinking = picked
      ? picked !== 'off' && nativeAnthropic && reasoningEffortProfileById(model).thinkingToggle
      : credentials.isGroup || backend.reasoningEffort
    const args = [
      '--mode', 'rpc', '--no-extensions', '--extension', extension,
      '--provider', PI_PROVIDER, '--model', model,
      '--thinking', thinking ? 'high' : 'off',
      '--no-approve', '--no-mcp', '--no-skills',
    ]
    if (excluded.length) args.push('--exclude-tools', excluded.join(','))
    if (appendText) {
      const prompt = path.join(sessionDir, 'append-system-prompt.md')
      writeFileSync(prompt, appendText)
      args.push('--append-system-prompt', prompt)
    }
    if (typeof sdkOptions.resume === 'string' && sdkOptions.resume) args.push('--session-id', sdkOptions.resume)
    return {
      launch: { command: executable, args, env, cwd: workDir, bootstrap: { challenge, apiKey }, hostTools },
      model,
      provider: PI_PROVIDER,
      sessionDir,
    }
  } catch (error) {
    await hostTools.close()
    rmSync(sessionDir, { recursive: true, force: true })
    throw error
  }
}

/** Build one session's Pi launch spec without modifying the user's Pi profile. */
import { getConfig } from '../../../foundation/config.service'
import { clampModelRuntimeLimits } from '../../../../shared/constants/model-runtime-limits'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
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

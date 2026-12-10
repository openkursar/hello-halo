/**
 * Resolve Halo's SDK options into what the pi child process needs to launch.
 *
 * The explicit resolve step the other adapter sessions also have
 * (`dsh/options.ts`, `codex/options.ts`): credentials are captured in the
 * supplied SDK options; only process paths are read here. The session adapter
 * and normalizer stay free of global state and testable without a subprocess.
 *
 * pi is the user's own install running against the loopback router, exactly
 * like the Claude Code CLI: the router is the only code that turns a source
 * descriptor into a request, so the child gets `ANTHROPIC_BASE_URL` pointed at
 * it and the descriptor encoded as the key. pi's Anthropic provider honors
 * those variables, and the user's own pi configuration (agent dir, skills,
 * MCP servers) keeps working because the child inherits the user's environment
 * and home directory.
 */

import { mkdtempSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import path from 'path'
import type { EffectiveReasoning } from '@hello-halo/agent-sdk/collaboration'
import { encodeBackendConfig, ensureOpenAICompatRouter } from '../../../openai-compat-router'
import { isReasoningEffortLevel } from '../../../../shared/constants/reasoning-effort'
import { credentialsToBackendConfig } from '../helpers'
import { getCleanUserEnv, getSdkApiCredentials } from '../sdk-config'
import { hostSystemPromptText } from '../system-prompt'
import { resolvePiExecutable } from './resolve'
import { PI_PROVIDER, resolvePiModel } from './routing'
import type { PiLaunchSpec } from './types'

export interface PiResolvedOptions {
  launch: PiLaunchSpec
  model: string
  provider: string
  /**
   * Temp file holding Halo's engine-neutral system-prompt append, passed via
   * `--append-system-prompt <file>` (a path reads the file's contents, which
   * sidesteps OS argument-length limits). Owned by the PiSession that consumes
   * these options — deleted when the session closes.
   */
  systemPromptFile: string | null
}

export async function resolvePiOptions(
  sdkOptions: Record<string, any>
): Promise<PiResolvedOptions> {
  const credentials = getSdkApiCredentials(sdkOptions)
  const workDir = sdkOptions.cwd || process.cwd()

  const executable = resolvePiExecutable()
  if (!executable) {
    throw new Error(
      'pi executable not found. Install pi (https://pi.dev) or set HALO_PI_PATH to its binary.'
    )
  }

  const { model, fellBack } = resolvePiModel(sdkOptions.model, credentials.model)
  if (fellBack) {
    console.warn(
      `[Pi][options] no model on the source; falling back to ${model}`
    )
  }

  // The loopback router is where a backend descriptor becomes a request; the
  // child speaks Anthropic Messages to it and the descriptor travels as the key.
  // The picked reasoning effort reaches the router through the descriptor, same
  // as the other router-backed engines — without it the user's reasoning choice
  // would be silently dropped.
  const router = await ensureOpenAICompatRouter({ debug: false })
  const inheritedReasoning: EffectiveReasoning | undefined = sdkOptions.inheritedReasoning
    ? { ...sdkOptions.inheritedReasoning }
    : undefined
  const backend = credentialsToBackendConfig(credentials)
  if (inheritedReasoning && !(credentials.isGroup && inheritedReasoning.mode === 'provider-default')) {
    const effort = inheritedReasoning.mode === 'effort' || inheritedReasoning.mode === 'adaptive'
      ? inheritedReasoning.effort!
      : 'off'
    backend.pickedReasoningEffort = isReasoningEffortLevel(effort) ? effort : undefined
    backend.reasoningEffort = effort
  }
  const apiKey = encodeBackendConfig(backend)

  // Halo's layer for engines that write their own guidance: identity and
  // product context, nothing that names a tool (see system-prompt.ts). pi
  // reads the append from a file, which keeps multi-KB prompts inside OS
  // argument limits on every platform.
  const appendText = hostSystemPromptText(sdkOptions.systemPrompt)
  let systemPromptFile: string | null = null
  if (appendText) {
    const dir = mkdtempSync(path.join(tmpdir(), 'halo-pi-'))
    systemPromptFile = path.join(dir, 'append-system-prompt.md')
    writeFileSync(systemPromptFile, appendText, 'utf-8')
  }

  // The child must see the user's own environment — HOME (pi's agent dir with
  // its login and settings) and PATH (the tools pi's bash discovers) are the
  // point of driving the user's install — but never ambient AI credentials:
  // start from the cleaned user env (AI SDK and self-API variables stripped,
  // exactly what the other engine subprocesses get) and set only the router
  // variables. An inherited ANTHROPIC_* value would bypass the loopback router
  // and lose the descriptor, model routing and the encoded key.
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(getCleanUserEnv())) {
    if (value !== undefined) env[key] = value
  }
  env.ANTHROPIC_BASE_URL = router.baseUrl
  env.ANTHROPIC_API_KEY = apiKey

  const args = [
    '--mode', 'rpc',
    '--provider', PI_PROVIDER,
    '--model', model,
    // Reasoning depth is the router's job (the picked level rides in the
    // encoded descriptor); a second effort layer on the engine would
    // double-apply it.
    '--thinking', 'off',
    // Trust project-local files for this run: pi loads the working directory's
    // AGENTS.md / .pi configuration without an interactive trust prompt, which
    // a headless RPC child could never answer.
    '--approve',
  ]
  if (systemPromptFile) args.push('--append-system-prompt', systemPromptFile)

  // A replayed Halo session id reopens the stored pi session with that id,
  // creating it when unknown — the same resume contract the CC engine has.
  const resume = typeof sdkOptions.resume === 'string' ? sdkOptions.resume : ''
  if (resume) args.push('--session-id', resume)

  return {
    launch: { command: executable, args, env, cwd: workDir },
    model,
    provider: PI_PROVIDER,
    systemPromptFile,
  }
}

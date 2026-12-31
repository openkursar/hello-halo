import { app } from 'electron'
import { existsSync } from 'node:fs'
import { delimiter, dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type * as NativeSdk from '@hello-halo/agent-sdk/native'
import type { Options } from '@hello-halo/agent-sdk'
import { prepareSessionSkills, withSkillNotice } from '../skill-availability'
import { watchInputProfile } from '../input-profile'
import { buildToolDiscoveryOptions, usesOnDemandToolLoading } from '../tool-discovery'
import { compactionContextHook, getCompactionContextReader } from '../compaction-context'
import { getBundledRipgrepPath } from './ripgrep'
import { updateEnvPath } from '../../child-env'
import { NativeSessionResumeError } from '../../../../shared/types/engine-session'

/** Host lifecycle and opaque grouping; execution resources belong entirely to the SDK. */
export function createHaloSdkModule(sdk: typeof NativeSdk) {
  const unpack = (path: string) => app.isPackaged ? path.replace(/\.asar([/\\])/, '.asar.unpacked$1') : path
  const runtime = sdk.createNativeRuntime({
    // Leave room for the remaining services within the application's five-second quit budget.
    shutdownTimeoutMs: 3000,
  })
  const appPath = app.getAppPath()
  const builtSetup = join(appPath, 'worker/halo-setup.cjs')
  const setupPath = !app.isPackaged && existsSync(builtSetup)
    ? builtSetup
    : join(appPath, 'out/main/worker/halo-setup.cjs')
  const setupModule = pathToFileURL(unpack(setupPath)).href
  const prepare = async (options: Record<string, any>) => {
    const { haloRequestIdentity, workerGroup, pluginSkillConversationId: _pluginSkillConversationId, ...sessionOptions } = options
    sessionOptions.collaboration = { mode: 'hosted' }
    const compactionContext = getCompactionContextReader(sessionOptions.mcpServers?.['halo-team'])
    if (compactionContext) {
      const hooks = sessionOptions.hooks ?? {}
      sessionOptions.hooks = { ...hooks, PreCompact: [...(hooks.PreCompact ?? []), compactionContextHook(compactionContext)] }
    }
    const onDemand = usesOnDemandToolLoading('halo', options)
    const toolDiscovery = onDemand ? buildToolDiscoveryOptions(sessionOptions.mcpServers) : undefined
    if (toolDiscovery) sessionOptions.toolDiscovery = toolDiscovery
    else delete sessionOptions.toolDiscovery
    // The requested mode; a resumed conversation may keep the one it recorded.
    const model = options.apiCredentials?.model || '(unknown)'
    const callingMode = sessionOptions.toolCallingMode
    const loading = onDemand ? `on-demand (model ${model})`
      : callingMode && callingMode !== 'native' ? `all (${callingMode} tool calling)`
        : `all (model ${model} is not on the on-demand list)`
    console.log(`[Agent][Halo] Tool loading requested: ${loading}${haloRequestIdentity?.sessionId ? ` conv=${haloRequestIdentity.sessionId}` : ''}`)
    if (haloRequestIdentity) delete sessionOptions.requestIdentity
    if (sessionOptions.env?.CLAUDE_CODE_GIT_BASH_PATH && !sessionOptions.env.AGENT_GIT_BASH_PATH) {
      sessionOptions.env = { ...sessionOptions.env, AGENT_GIT_BASH_PATH: sessionOptions.env.CLAUDE_CODE_GIT_BASH_PATH }
    }
    const ripgrepPath = getBundledRipgrepPath()
    if (ripgrepPath && !sessionOptions.env?.AGENT_RIPGREP_PATH) {
      const env = { ...sessionOptions.env, AGENT_RIPGREP_PATH: ripgrepPath }
      // Last on the agent shell's PATH: `rg` works there too, and an rg of the user's own still wins.
      updateEnvPath(env, current => current ? `${current}${delimiter}${dirname(ripgrepPath)}` : dirname(ripgrepPath))
      sessionOptions.env = env
    }
    const skills = await prepareSessionSkills(options)
    sessionOptions.skillCatalog = skills.catalog
    return {
      options: sessionOptions as Options,
      notice: skills.notice,
      placement: { group: workerGroup, setup: haloRequestIdentity ? { module: setupModule, data: haloRequestIdentity } : undefined },
    }
  }
  return {
    tool: sdk.tool,
    createSdkMcpServer: sdk.createSdkMcpServer,
    setLogger: sdk.setLogger,
    initialize: () => runtime.initialize(),
    close: () => runtime.close(),
    diagnostics: () => runtime.diagnostics(),
    async readSessionToolContextMode(sessionId: string, options: NativeSdk.ReadSessionToolContextModeOptions,
      controls: { signal: AbortSignal; group?: string }) {
      try {
        return await runtime.readSessionToolContextMode(sessionId, options, controls)
      } catch (error) {
        if (sdk.isResumeHistoryError(error)) throw new NativeSessionResumeError('halo', sessionId, error)
        throw error
      }
    },
    async createSession(options: Record<string, any>) {
      const prepared = await prepare(options)
      try {
        return withSkillNotice(await runtime.createSession(prepared.options, prepared.placement), prepared.notice)
      } catch (error) {
        // The SDK refused a strict resume: the host continues from its own transcript.
        if (sdk.isResumeHistoryError(error) && typeof options.resume === 'string') {
          console.warn(`[Agent][Halo] Stored session ${options.resume} not restorable as recorded: ${error.reason}`)
          throw new NativeSessionResumeError('halo', options.resume, error)
        }
        throw error
      }
    },
    async *query(params: { prompt: string; options?: Record<string, any> }) {
      const prepared = await prepare(params.options ?? {})
      const stream = runtime.query({ prompt: params.prompt, options: prepared.options }, prepared.placement)
      const unwatch = prepared.options.usageEvents
        ? watchInputProfile(stream, prepared.options.inputProfile === true) : undefined
      try { yield* withSkillNotice({ stream: () => stream }, prepared.notice).stream() }
      finally { unwatch?.() }
    },
  }
}

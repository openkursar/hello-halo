/** Shared digital-human context, independent of its current channel or team. */

import type { AppSpec } from '../../spec'
import type { InputProfile } from '../../../services/agent/input-profile'
import { buildSystemPrompt, buildSystemPromptWithAIBrowser } from '../../../services/agent'
import { AI_BROWSER_SYSTEM_PROMPT } from '../../../services/ai-browser'
import { HALO_API_USAGE_GUIDE } from '../../../services/api-ref'
import { getKBReferencesForApp } from '../../../services/tlon'

export interface IdentityFragmentsInput {
  profile?: InputProfile
  appId: string
  appSpec: AppSpec
  memoryInstructions: string
  userConfig?: Record<string, unknown>
  usesAIBrowser?: boolean
  usesHaloApi?: boolean
  workDir: string
  modelInfo?: string
  /**
   * Pre-rendered "disabled capabilities" guidance (buildDisabledCapabilitiesGuidance).
   * Present only when the user has turned a toggleable capability off; the caller
   * owns the computation because it has the full InstalledApp. Undefined = omit.
   */
  disabledCapabilities?: string
  /**
   * Pre-rendered "capabilities awaiting setup" guidance
   * (buildUnconfiguredCapabilitiesGuidance). Present only when a capability is
   * toggled ON but its channel/contact is not configured yet. The caller owns
   * the computation because it depends on runtime state (channel config, IM
   * contacts). Undefined = omit.
   */
  unconfiguredCapabilities?: string
}

export function buildIdentityFragments(input: IdentityFragmentsInput): string[] {
  const fragments: string[] = []

  const profile = input.profile
  const promptCtx = {
    profile,
    workDir: input.workDir,
    modelInfo: input.modelInfo,
    knowledgeBases: getKBReferencesForApp(input.appId),
    // Who it is comes from its App Instructions, not Halo's introduction.
    ownIdentity: input.appSpec.type === 'automation' && input.appSpec.system_prompt ? 'app-instructions' as const : 'runtime' as const,
  }
  let base = input.usesAIBrowser
    ? buildSystemPromptWithAIBrowser(promptCtx, AI_BROWSER_SYSTEM_PROMPT)
    : buildSystemPrompt(promptCtx)
  if (input.usesHaloApi) {
    const guide = '\n\n' + HALO_API_USAGE_GUIDE.trim()
    profile?.add('guide', guide)
    base += guide
  }
  fragments.push(base)

  // Capability awareness: name the capabilities the user turned off and where to
  // re-enable them. Sits right after the base (tool) layer so the model reads it
  // alongside what it *can* do.
  if (input.disabledCapabilities) {
    profile?.section('guide', input.disabledCapabilities)
    fragments.push(input.disabledCapabilities)
  }

  // Capability awareness (setup gap): capabilities toggled ON but tool-less
  // until a channel/contact is configured. Keeps the model from claiming a tool
  // it does not actually have loaded.
  if (input.unconfiguredCapabilities) {
    profile?.section('guide', input.unconfiguredCapabilities)
    fragments.push(input.unconfiguredCapabilities)
  }

  // App "soul" — the spec's system_prompt defines what this digital human does.
  if (input.appSpec.type === 'automation' && input.appSpec.system_prompt) {
    const instructions = `## App Instructions\n\n${input.appSpec.system_prompt}`
    profile?.section('instructions', instructions)
    fragments.push(instructions)
  }

  if (input.memoryInstructions) {
    profile?.section('memory', input.memoryInstructions)
    fragments.push(input.memoryInstructions)
  }

  if (input.userConfig && Object.keys(input.userConfig).length > 0) {
    fragments.push(
      `## User Configuration\n\n` +
      `The user has configured the following settings for this App:\n\n` +
      `\`\`\`json\n${JSON.stringify(input.userConfig, null, 2)}\n\`\`\``
    )
    profile?.section('environment', fragments.at(-1)!)
  }

  return fragments
}

/**
 * Engine Capabilities — declarative description of what each agent SDK engine
 * can natively do.
 *
 * The renderer reads these flags via `agent:get-engine-capabilities` and uses
 * them to drive UI affordances (e.g. show "thinking..." placeholder when
 * reasoning is final-only, adapt tool rendering when the tool representation is
 * imperative). This keeps UI components engine-agnostic — they branch on
 * capability flags, never on engineId.
 *
 * The capability descriptor is THE single source of truth for engine
 * differences observable by the user. New differences MUST be encoded here
 * rather than by sniffing tool names or peeking at the engine string.
 *
 * IMPORTANT: this type is shared across the main/preload/renderer boundary
 * via IPC. Keep it serializable (no functions, no class instances). Adding
 * new fields is safe — renderer fallbacks tolerate missing flags.
 */

import type { EngineId } from '../../../shared/types/engine'
export { ENGINE_IDS, isEngineId, type EngineId } from '../../../shared/types/engine'

/**
 * Logical tool kinds Halo's UI knows how to render. The renderer maps tool
 * calls to one of these via either:
 *   1. CC-shaped native name (Bash, Read, Edit, ...)
 *   2. Synthetic mapping declared in `EngineCapabilities.tools.synthetic`
 *
 * "Unknown" is the catch-all that renders a generic tool card.
 */
export type ToolKind =
  | 'Bash'
  | 'Read'
  | 'Write'
  | 'Edit'
  | 'Grep'
  | 'Glob'
  | 'WebSearch'
  | 'WebFetch'
  | 'TodoWrite'
  | 'Task'
  | 'Skill'
  | 'AskUserQuestion'
  | 'NotebookEdit'
  | 'Mcp'
  | 'Unknown'

/**
 * Todo state machine the engine emits. Anthropic CC has 3 states with an
 * activeForm field. Codex's plan is a 2-state binary (pending/completed),
 * so the UI must collapse the in_progress state when capabilities advertise
 * a 2-state model.
 */
export type TodoState = 'pending' | 'in_progress' | 'completed'

/** Streaming granularity for a content channel. */
export type StreamGranularity = 'token' | 'item' | 'final-only' | 'turn' | 'none'

export interface EngineCapabilities {
  engineId: EngineId
  /** Display label for engine badge (i18n is applied at render site). */
  displayName: string
  streaming: {
    /** Assistant text channel granularity. */
    text: 'token' | 'item' | 'turn'
    /** Reasoning / thinking channel granularity. */
    reasoning: 'token' | 'item' | 'final-only' | 'none'
    /** Tool input streaming (input_json_delta in CC). */
    toolInput: 'token' | 'final-only'
    /** Tool output (e.g. shell stdout) streaming. */
    toolOutput: 'token' | 'item' | 'final-only'
  }
  tools: {
    /** Tool kinds the engine emits with its native CC-compatible name. */
    native: ToolKind[]
    /**
     * Synthetic mappings: engine emits `from` (its own item type) which the
     * adapter rewrites into a CC-shaped tool_use named for `kind`. `lossy`
     * indicates the rewritten input/output may not have full fidelity with
     * the CC original (UI may show a lighter/weaker rendering).
     */
    synthetic: { kind: ToolKind; from: string; lossy: boolean }[]
    /**
     * If true, the engine relies on heuristic shell-command parsing (e.g. a
     * Bash command containing `cat foo.txt` is treated as a Read). Codex
     * does not support this; CC does.
     */
    shellHeuristics: boolean
  }
  todo: {
    /** Todo states this engine emits. */
    states: TodoState[]
    /** Whether todos carry an `activeForm` (present continuous label) field. */
    hasActiveForm: boolean
  }
  features: {
    skills: boolean
    mcp: boolean
    /** Can run explicitly selected owner sessions, not restricted background queries. */
    ownerSessions?: boolean
    hooks: boolean
    /**
     * Whether the engine enforces Halo's permission options — `allowedTools` /
     * `disallowedTools` rules and the `canUseTool` gate.
     *
     * This is what lets a turn driven by somebody other than the owner run at
     * all: an engine that ignores those options would take the policy as advice
     * and run whatever it liked on the owner's machine. Callers must refuse the
     * turn rather than downgrade it — a restriction that silently does nothing
     * is worse than one the owner is told they cannot have.
     */
    permissionRules: boolean
    sessionResume: boolean
    /**
     * Whether the engine can branch a resumed session into a NEW session id
     * (SDK `resume` + `forkSession: true`), so a copy can continue independently
     * without polluting the source. CC and Halo SDK support this; Codex's
     * `thread/resume` only continues the original thread, so it is false there.
     * Gates the "continue in client" fork affordance.
     */
    sessionFork: boolean
    interrupt: boolean
    multimodalImage: boolean
    contextCompaction: boolean
    askUserQuestion: boolean
    /**
     * Whether the engine keeps a per-session goal the host can read and set
     * (`getGoal` / `setGoal` on the session, `goal` seed option) and reports
     * changes as `system` / `goal_updated` stream messages.
     */
    goal: boolean
  }
}

// ============================================================================
// Built-in capability constants
// ============================================================================

/**
 * Anthropic Claude Code SDK — defines the canonical/maximal capability profile.
 * This is the reference target every other engine adapter aims to match.
 */
export const ANTHROPIC_CAPABILITIES: EngineCapabilities = {
  engineId: 'anthropic',
  displayName: 'Claude Code',
  streaming: {
    text: 'token',
    reasoning: 'token',
    toolInput: 'token',
    toolOutput: 'item',
  },
  tools: {
    native: [
      'Bash', 'Read', 'Write', 'Edit', 'Grep', 'Glob',
      'WebSearch', 'WebFetch', 'TodoWrite',
      'Skill', 'AskUserQuestion', 'NotebookEdit', 'Mcp',
    ],
    synthetic: [],
    shellHeuristics: true,
  },
  todo: { states: ['pending', 'in_progress', 'completed'], hasActiveForm: true },
  features: {
    skills: true,
    mcp: true,
    hooks: true,
    permissionRules: true,
    sessionResume: true,
    sessionFork: true,
    interrupt: true,
    multimodalImage: true,
    contextCompaction: true,
    askUserQuestion: true,
    goal: false,
  },
}

/**
 * Halo SDK — mirrors CC's capability set since it implements the same protocol
 * surface, plus the features only it offers.
 */
export const HALO_CAPABILITIES: EngineCapabilities = {
  ...ANTHROPIC_CAPABILITIES,
  engineId: 'halo',
  displayName: 'Halo SDK',
  features: {
    ...ANTHROPIC_CAPABILITIES.features,
    goal: true,
  },
}

/**
 * Codex (app-server), DeepSeek Harness and pi — see the adapter subtrees for
 * the canonical definitions. Re-exported here so callers don't need to reach
 * into an adapter subtree to get a descriptor.
 */
export { CODEX_CAPABILITIES } from './codex/capabilities'
export { DSH_CAPABILITIES } from './dsh/capabilities'
export { PI_CAPABILITIES } from './pi/capabilities'

import { CODEX_CAPABILITIES } from './codex/capabilities'
import { DSH_CAPABILITIES } from './dsh/capabilities'
import { PI_CAPABILITIES } from './pi/capabilities'

/**
 * Resolve capabilities for an engine id. Used by `getEngineCapabilities()`
 * in resolved-sdk.ts when the engine adapter does not export its own.
 */
export function defaultCapabilitiesFor(engineId: EngineId): EngineCapabilities {
  switch (engineId) {
    case 'anthropic': return ANTHROPIC_CAPABILITIES
    case 'halo': return HALO_CAPABILITIES
    case 'codex': return CODEX_CAPABILITIES
    case 'dsh': return DSH_CAPABILITIES
    case 'pi': return PI_CAPABILITIES
  }
}

/**
 * Contract of one-shot background `query()` tasks (team member suggestions,
 * memory consolidation) on Pi, whose adapter cannot take Halo MCP servers,
 * hooks or a tool-free allowlist. Non-Pi engines keep their existing query
 * dispatch (an empty auto-allow list is not a universal tool prohibition), and
 * interactive `createSession` use is never restricted here.
 */
export function assertQueryTaskCapabilities(
  engineId: EngineId,
  capabilities: Pick<EngineCapabilities, 'displayName' | 'features'>,
  options: Record<string, any>
): void {
  if (engineId !== 'pi') return
  const features = capabilities.features
  const missing: string[] = []
  const serverNames = options.mcpServers && typeof options.mcpServers === 'object'
    ? Object.keys(options.mcpServers)
    : []
  const allowedTools = Array.isArray(options.allowedTools) ? options.allowedTools as unknown[] : undefined
  const mcpAllowlisted = allowedTools?.some(tool => typeof tool === 'string' && tool.startsWith('mcp__')) === true
  if ((serverNames.length > 0 || mcpAllowlisted) && !features.mcp) missing.push('MCP servers')
  if (options.hooks && typeof options.hooks === 'object' && Object.keys(options.hooks).length > 0 && !features.hooks) {
    missing.push('hooks')
  }
  // Pi ignores allowedTools entirely; on Pi an explicit `allowedTools: []`
  // task contract cannot be honored without running its full built-in tool set.
  if (allowedTools && allowedTools.length === 0) missing.push('a tool-free policy (allowedTools: [])')
  if (missing.length > 0) {
    throw new Error(
      `Engine "${capabilities.displayName}" cannot run this task because it cannot honor ${missing.join(', ')}. ` +
      `The task was declined without switching engines.`,
    )
  }
}

/**
 * pi agent (pi.dev) capability descriptor.
 *
 * Describes what Halo can observe through the pi RPC surface (`prompt` /
 * `steer` / `follow_up` / `abort` / `get_state` / `set_model` commands plus the
 * session event stream defined in pi's `json.md`). pi is the user's own local
 * install running against the loopback router, so the description below is a
 * claim about that wire, not about a runtime Halo composes.
 *
 * Consequences encoded below:
 *   - pi's built-in tools arrive under their own lowercase names, so every
 *     mapping is synthetic; there is no CC-shaped native tool.
 *   - Halo's per-session MCP servers, permission rules, hooks and skill roots
 *     have no injection channel on the wire. pi brings whatever its own
 *     config (agent dir + working-directory project files) provides. Flags
 *     for surfaces Halo cannot reach stay false: over-claiming shows the
 *     user affordances that silently do nothing.
 *   - thinking is pinned off at launch: reasoning depth is the router's job
 *     (the picked level rides in the encoded backend config), and a second
 *     effort layer on the engine would double-apply it.
 *   - Halo's system-prompt layer is an append to pi's own composed prompt
 *     (delivered via `--append-system-prompt`), which is how every engine
 *     receives Halo context on the current architecture.
 */

import type { EngineCapabilities } from '../capabilities'

export const PI_CAPABILITIES: EngineCapabilities = {
  engineId: 'pi',
  displayName: 'Pi',
  streaming: {
    // `text_delta` / `thinking_delta` stream token by token. Thinking is
    // pinned off at launch, so in practice only text arrives live.
    text: 'token',
    reasoning: 'none',
    toolInput: 'token',
    // A tool's output arrives whole on `tool_execution_end`
    // (`partialResult` updates are per-tool and not part of the CC-shaped
    // contract), so only the final form is advertised.
    toolOutput: 'final-only',
  },
  tools: {
    native: [],
    // `from` values are pi's built-in tool names. pi extensions and MCP tools
    // fall through to the generic card, same as the other adapters.
    synthetic: [
      { kind: 'Bash', from: 'bash', lossy: true },
      { kind: 'Read', from: 'read', lossy: true },
      { kind: 'Write', from: 'write', lossy: true },
      { kind: 'Edit', from: 'edit', lossy: true },
      { kind: 'Grep', from: 'grep', lossy: true },
    ],
    shellHeuristics: false,
  },
  // pi ships no todo tool.
  todo: { states: [], hasActiveForm: false },
  // pi has no sub-agent surface on the wire.
  features: {
    // pi discovers skills from the working directory and its own agent dir;
    // Halo's skill-sync roots do not feed it.
    skills: false,
    // Halo-managed MCP servers cannot be handed over on the wire; pi connects
    // only the servers its own configuration names.
    mcp: false,
    hooks: false,
    // No approval channel exists in the protocol; Halo's permission options
    // cannot be enforced, so callers must refuse restricted turns rather
    // than run them unguarded.
    permissionRules: false,
    // `--session-id` reopens the stored session with that id; the adapter checks
    // `get_state.messageCount` so an unknown id (empty new session) is reported
    // as a missing record and recovered from Halo's transcript instead.
    sessionResume: true,
    sessionFork: false,
    // `abort` is a real cancel: the turn stops and the session survives.
    interrupt: true,
    // Images travel inline on the `prompt` command.
    multimodalImage: true,
    // pi compacts on its own; the event stream reports it.
    contextCompaction: true,
    // No elicitation channel exists in either direction.
    askUserQuestion: false,
    // pi's goal feature is not exposed over RPC.
    goal: false,
  },
}

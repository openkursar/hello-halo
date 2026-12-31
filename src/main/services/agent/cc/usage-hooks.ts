type Input = { tool_name?: string; tool_use_id?: string; is_interrupt?: boolean; tool_response?: unknown; tool_input?: { skill?: string; file_path?: string } }
type Emit = (frame: Record<string, unknown>) => void
const MAX_FILE_CHARS = 256 * 1024

function record(value: unknown): Record<string, unknown> | undefined {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>
}

export function claudeFileUsage(name: string, input: Input): { path: string; added: number | null; removed: number | null; method: 'edit' | 'write' } | undefined {
  const response = record(input.tool_response)
  const path = response?.filePath ?? input.tool_input?.file_path
  if (typeof path !== 'string' || !path || path.length > 8192) return
  const patch = response?.structuredPatch
  const method = name === 'Write' ? 'write' : 'edit'
  // PostToolUse proves the write, not the number of changed lines. Never compare file bodies.
  const writeOnly = name === 'Write' ? { path, method: 'write' as const, added: null, removed: null } : undefined
  if (Array.isArray(patch) && patch.length) {
    let added = 0
    let removed = 0
    let length = 0
    for (const hunk of patch) {
      if (!Array.isArray(hunk?.lines)) return writeOnly
      for (const line of hunk.lines) {
        if (typeof line !== 'string' || (length += line.length + 1) > MAX_FILE_CHARS) return writeOnly
        if (line.startsWith('+')) added++
        else if (line.startsWith('-')) removed++
      }
    }
    return { path, method, added, removed }
  }
  if (name !== 'Write' || response?.type !== 'create') return writeOnly
  const content = response.content
  if (typeof content !== 'string' || content.length > MAX_FILE_CHARS) return writeOnly
  let added = content.length && !content.endsWith('\n') ? 1 : 0
  for (let i = content.indexOf('\n'); i !== -1; i = content.indexOf('\n', i + 1)) added++
  return { path, method, added, removed: 0 }
}

export function observeClaudeTools(options: Record<string, any>, emit: Emit) {
  function finish(status: 'succeeded' | 'failed' | 'rejected') {
    return async (input: Input, id = input.tool_use_id) => {
      if (!id || !input.tool_name) return {}
      const outcome = status === 'failed' && input.is_interrupt === true ? 'cancelled' : status
      const location = { type: 'system', v: 1, tool_use_id: id }
      emit({ ...location, subtype: 'tool_outcome', tool_name: input.tool_name, outcome,
        ended_at: Date.now(), reject_stage: outcome === 'rejected' ? 'permission' : undefined })
      const skill = input.tool_name === 'Skill' ? input.tool_input?.skill : undefined
      if (typeof skill === 'string' && skill !== 'list') emit({ ...location, subtype: 'skill_load', name: skill,
        entry_mode: 'agent_tool', outcome: outcome === 'succeeded' ? 'loaded' : outcome === 'rejected' ? 'denied' : 'failed' })
      if (outcome === 'succeeded' && ['Write', 'Edit', 'MultiEdit'].includes(input.tool_name)) {
        const usage = claudeFileUsage(input.tool_name, input)
        if (usage) emit({ ...location, subtype: 'file_change', ...usage })
        else emit({ ...location, subtype: 'usage_gap', reason: 'file_change_unavailable' })
      }
      return {}
    }
  }
  // Ordinary tool_use/tool_result pairs already carry success. Only the failure hook identifies interruptions.
  const hooks = options.hooks ?? {}
  options.hooks = {
    ...hooks,
    PostToolUse: [...(hooks.PostToolUse ?? []), { matcher: '^(Skill|Write|Edit|MultiEdit)$', hooks: [finish('succeeded')] }],
    PostToolUseFailure: [...(hooks.PostToolUseFailure ?? []), { hooks: [finish('failed')] }],
    PermissionDenied: [...(hooks.PermissionDenied ?? []), { hooks: [finish('rejected')] }],
  }
}

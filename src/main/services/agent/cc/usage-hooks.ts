import { diffLines } from 'diff'

type Input = { tool_name?: string; tool_use_id?: string; tool_response?: unknown; tool_input?: { skill?: string; file_path?: string } }
type Emit = (frame: Record<string, unknown>) => void
const MAX_PENDING = 1_000
const MAX_FILE_CHARS = 256 * 1024

function record(value: unknown): Record<string, unknown> | undefined {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>
}

export function claudeFileUsage(name: string, input: Input): { path: string; added: number; removed: number; method: 'edit' | 'write' } | undefined {
  const response = record(input.tool_response)
  const path = response?.filePath ?? input.tool_input?.file_path
  if (typeof path !== 'string' || !path || path.length > 8192) return
  const patch = response?.structuredPatch
  const method = name === 'Write' ? 'write' : 'edit'
  if (Array.isArray(patch) && patch.length) {
    let added = 0
    let removed = 0
    let length = 0
    for (const hunk of patch) {
      if (!Array.isArray(hunk?.lines)) return
      for (const line of hunk.lines) {
        if (typeof line !== 'string' || (length += line.length + 1) > MAX_FILE_CHARS) return
        if (line.startsWith('+')) added++
        else if (line.startsWith('-')) removed++
      }
    }
    return { path, method, added, removed }
  }
  if (name !== 'Write') return
  const after = response?.content
  const before = response?.type === 'create' ? '' : response?.originalFile
  if (typeof before !== 'string' || typeof after !== 'string' || before.length + after.length > MAX_FILE_CHARS) return
  const changes = diffLines(before, after, { maxEditLength: 4_096, timeout: 8 })
  if (!changes) return
  return { path, method, added: changes.reduce((sum, item) => sum + (item.added ? item.count : 0), 0),
    removed: changes.reduce((sum, item) => sum + (item.removed ? item.count : 0), 0) }
}

export function observeClaudeTools(options: Record<string, any>, emit: Emit) {
  const running = new Map<string, number>()
  const pre = async (input: Input, id = input.tool_use_id) => {
    if (id && !running.has(id)) {
      if (running.size >= MAX_PENDING) {
        running.delete(running.keys().next().value!)
        emit({ type: 'system', subtype: 'usage_gap', v: 1, reason: 'collector_overflow' })
      }
      running.set(id, Date.now())
    }
    return {}
  }
  function finish(outcome: 'succeeded' | 'failed' | 'rejected') {
    return async (input: Input, id = input.tool_use_id) => {
      if (!id || !input.tool_name) return {}
      const timestamp = Date.now()
      const requested = running.get(id)
      running.delete(id)
      const location = { type: 'system', v: 1, tool_use_id: id }
      emit({ ...location, subtype: 'tool_outcome', tool_name: input.tool_name, outcome, requested_at: requested ?? timestamp,
        ended_at: timestamp, reject_stage: outcome === 'rejected' ? 'permission' : undefined })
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
  const hooks = { ...options.hooks }
  for (const [event, callback] of Object.entries({ PreToolUse: pre, PostToolUse: finish('succeeded'),
    PostToolUseFailure: finish('failed'), PermissionDenied: finish('rejected') })) {
    hooks[event] = [...(hooks[event] ?? []), { hooks: [callback] }]
  }
  options.hooks = hooks
}

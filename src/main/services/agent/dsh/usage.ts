import { diffLines } from 'diff'
import { fileObservationDeadline, MAX_OBSERVED_CHANGES, MAX_OBSERVED_CHARS } from '../file-observation-budget'

interface ToolCall { name: string; at?: number; args?: string }

function argsFor(call: ToolCall): Record<string, unknown> {
  if (!call.args || call.args.length > MAX_OBSERVED_CHARS) return {}
  try {
    const parsed: unknown = JSON.parse(call.args)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {}
  } catch { return {} }
}

function changes(before: string, after: string, deadline: number) {
  // jsdiff's timeout starts after tokenization. Cap the line arrays before handing it the texts.
  for (const text of [before, after]) {
    if (text.length < 4096) continue
    let lines = 0
    for (let index = text.indexOf('\n'); index >= 0; index = text.indexOf('\n', index + 1)) {
      if (++lines >= 4096) return
    }
  }
  const remaining = deadline - performance.now()
  if (remaining <= 0) return
  const parts = diffLines(before, after, { maxEditLength: 4096, timeout: remaining })
  if (!parts) return
  let added = 0
  let removed = 0
  for (const part of parts) {
    if (part.added) added += part.count
    if (part.removed) removed += part.count
  }
  return { added, removed }
}

export function dshToolUsage(call: ToolCall, id: string, name: string, data: Record<string, any>, at: number | undefined, failed: boolean) {
  const code = data.error?.code
  const outcome = code === 'ABORTED' || code === 'ABORTED_BEFORE_DISPATCH' ? 'cancelled' : failed ? 'failed' : 'succeeded'
  const location = { type: 'system', v: 1, tool_use_id: id, ended_at: at }
  const frames: Record<string, unknown>[] = [{ ...location, subtype: 'tool_outcome', tool_name: name,
    requested_at: call.at, outcome }]
  if (call.name !== 'skill' && call.name !== 'write' && call.name !== 'edit' && call.name !== 'str_replace_editor') return frames
  if (call.name === 'skill') {
    const args = argsFor(call)
    if (typeof args.name === 'string') frames.push({ ...location, subtype: 'skill_load', name: args.name, entry_mode: 'agent_tool',
      outcome: failed ? 'failed' : 'loaded' })
    return frames
  }
  if (failed) return frames
  const deadline = fileObservationDeadline()
  const args = argsFor(call)
  if (call.name === 'str_replace_editor' && args.command === 'view') return frames
  const method = call.name === 'write' || args.command === 'create' ? 'write' : 'edit'
  const path = args.file_path ?? args.path
  const create = data.meta?.operation === 'create' || (call.name === 'str_replace_editor' && args.command === 'create')
  const diff = create ? [{ path, oldText: '', newText: args.content ?? args.file_text }] : data.meta?.diffs
  const gap = { ...location, subtype: 'usage_gap', reason: 'file_change_unavailable' }
  if (!Array.isArray(diff) || diff.length > MAX_OBSERVED_CHANGES) return [...frames, gap]
  const byFile = new Map<string, { added: number; removed: number }>()
  let chars = 0
  for (const hunk of diff) {
    const { path, oldText, newText } = hunk ?? {}
    if (typeof path !== 'string' || !path || path.length > 8192 || typeof oldText !== 'string' || typeof newText !== 'string' ||
        (chars += oldText.length + newText.length) > MAX_OBSERVED_CHARS || performance.now() >= deadline) return [...frames, gap]
    const change = changes(oldText, newText, deadline)
    if (!change || performance.now() >= deadline) return [...frames, gap]
    const count = byFile.get(path) ?? { added: 0, removed: 0 }
    count.added += change.added
    count.removed += change.removed
    byFile.set(path, count)
  }
  for (const [path, stats] of byFile) frames.push({ ...location, subtype: 'file_change', path, method, operation_index: frames.length - 1, ...stats })
  return frames
}

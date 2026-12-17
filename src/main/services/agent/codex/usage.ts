import { fileObservationDeadline, MAX_OBSERVED_CHANGES, MAX_OBSERVED_CHARS } from '../file-observation-budget'
import type { FileChangeItem, ThreadItem } from './types/codex-protocol'

export function countPatchLines(patch: string, deadline = fileObservationDeadline()): { added: number; removed: number } | undefined {
  if (!patch || patch.length > MAX_OBSERVED_CHARS) return
  let added = 0
  let removed = 0
  let oldLeft = 0
  let newLeft = 0
  let sawHunk = false
  let lines = 0
  for (let start = 0; start < patch.length;) {
    if ((lines++ & 255) === 0 && performance.now() >= deadline) return
    const newline = patch.indexOf('\n', start)
    const end = newline < 0 ? patch.length : newline
    const line = patch.slice(start, newline >= 0 && patch.charCodeAt(end - 1) === 13 ? end - 1 : end)
    start = end + 1
    if (oldLeft || newLeft) {
      if (line.startsWith('\\ No newline at end of file')) continue
      if (line[0] === '+') { added++; newLeft-- }
      else if (line[0] === '-') { removed++; oldLeft-- }
      else if (line[0] === ' ') { oldLeft--; newLeft-- }
      else return
      if (oldLeft < 0 || newLeft < 0) return
    } else if (line.startsWith('@@')) {
      const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line)
      if (!hunk) return
      sawHunk = true
      oldLeft = Number(hunk[1] ?? 1)
      newLeft = Number(hunk[2] ?? 1)
    } else if (line && !/^(?:diff --git |index |--- |\+\+\+ |\\ No newline at end of file)/.test(line)) return
  }
  if (sawHunk && !oldLeft && !newLeft) return { added, removed }
}

function countFileChange({ diff, kind }: NonNullable<FileChangeItem['changes']>[number], deadline: number) {
  if (typeof diff !== 'string') return
  if (kind?.type === 'add' || kind?.type === 'delete') {
    let lines = diff.length && !diff.endsWith('\n') ? 1 : 0
    for (let i = 0; i < diff.length; i++) {
      if ((i & 4095) === 0 && performance.now() >= deadline) return
      if (diff.charCodeAt(i) === 10) lines++
    }
    return kind.type === 'add' ? { added: lines, removed: 0 } : { added: 0, removed: lines }
  }
  if (kind?.type === 'update' && typeof kind.move_path === 'string' && kind.move_path.length < diff.length) {
    const suffix = `\n\nMoved to: ${kind.move_path}`
    if (diff.endsWith(suffix)) return countPatchLines(diff.slice(0, -suffix.length), deadline)
  }
  return countPatchLines(diff, deadline)
}

export function codexToolUsage(item: ThreadItem, id: string, name: string, observedStart: number | undefined, ended: number) {
  const status = 'status' in item ? item.status : undefined
  const duration = 'durationMs' in item ? item.durationMs : undefined
  const started = typeof duration === 'number' && Number.isSafeInteger(duration) && duration >= 0 && duration <= ended
    ? ended - duration : undefined
  const error = 'error' in item && item.error
  const exit = item.type === 'commandExecution' ? item.exitCode : undefined
  const success = item.type === 'dynamicToolCall' ? item.success : undefined
  const outcome = status === 'declined' || status === 'denied' ? 'rejected'
    : status === 'cancelled' || status === 'interrupted' ? 'cancelled'
      : error || status === 'failed' || success === false || (typeof exit === 'number' && exit !== 0) ? 'failed'
        : success === true || status === 'completed' || status === 'succeeded' || exit === 0 ? 'succeeded' : 'unknown'
  const location = { type: 'system', v: 1, tool_use_id: id, ended_at: ended }
  const frames: Record<string, unknown>[] = [{ ...location, subtype: 'tool_outcome', tool_name: name, outcome,
    requested_at: observedStart ?? started, started_at: outcome === 'rejected' ? undefined : started,
    mcp_server: item.type === 'mcpToolCall' ? item.server : undefined,
    reject_stage: outcome === 'rejected' ? 'approval' : undefined }]
  if (item.type === 'fileChange' && outcome === 'succeeded') {
    const deadline = fileObservationDeadline()
    const changes = (item as FileChangeItem).changes
    const gap = { ...location, subtype: 'usage_gap', reason: 'file_change_unavailable' }
    if (!Array.isArray(changes) || changes.length > MAX_OBSERVED_CHANGES) return [...frames, gap]
    let chars = 0
    for (const change of changes) {
      if ((chars += change?.diff?.length ?? 0) > MAX_OBSERVED_CHARS) return [...frames, gap]
    }
    const files = []
    for (const [index, change] of changes.entries()) {
      const stats = change && countFileChange(change, deadline)
      if (performance.now() >= deadline) return [...frames, gap]
      if (!stats || !change.path) continue
      files.push({ ...location, subtype: 'file_change', path: change.path, method: 'patch', operation_index: index, ...stats })
    }
    frames.push(...files)
    if (files.length !== changes.length) frames.push(gap)
  }
  return frames
}

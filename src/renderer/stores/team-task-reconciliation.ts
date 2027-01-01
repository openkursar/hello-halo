import type { NativeTeamTask, TeamListItem, TeamListNativeTasksInput, TeamNativeTaskPage } from '../../shared/apps/team-types'
import { teamTaskKey } from './team-chat-pins.store'
import { teamTaskStatus } from './team-chat-seen.store'

type Receipt = [teamId: string, epochId: string, completedAt: number]
type Checkpoint = {
  since: number
  through: number
  teams: [string, boolean][]
  pending: Receipt[]
}

type ReadPage = (input: TeamListNativeTasksInput) => Promise<TeamNativeTaskPage>

/** A receipt for the whole traversal, not just its newest page. Never persist task content. */
function checkpoint(raw: string | null, since: number): Checkpoint | undefined {
  if (!raw) return
  try {
    const saved: Checkpoint = JSON.parse(raw)
    if (saved.since !== since) return
    if (Number.isSafeInteger(saved.through) && saved.through >= 0 &&
        Array.isArray(saved.teams) && saved.teams.every(row => Array.isArray(row) && typeof row[0] === 'string' && typeof row[1] === 'boolean') &&
        Array.isArray(saved.pending) && saved.pending.every(row => Array.isArray(row) && typeof row[0] === 'string' && typeof row[1] === 'string' && Number.isSafeInteger(row[2]))) return saved
    console.warn('[TeamTaskItems] Invalid task checkpoint; replaying from first use')
  } catch {
    console.warn('[TeamTaskItems] Unreadable task checkpoint; replaying from first use')
  }
}

function receipt(task: NativeTeamTask): Receipt {
  return [task.teamId, task.epochId, task.active || task.waitingForMe || task.failure || task.stuckMemberAppId
    ? 0 : Math.max(task.lastActivityAt, task.finishedAt ?? 0)]
}

// Only a traversal of the current checkpoint may retire IDs or advance its watermark.
// A pulse or a superseded traversal can still discover work nobody else saw.
async function commit(key: string, since: number, additions: Receipt[], traversal?: {
  original: string | null; through: number; teams: Checkpoint['teams']
}) {
  const write = () => {
    const raw = localStorage.getItem(key)
    if (traversal && raw === traversal.original) {
      localStorage.setItem(key, JSON.stringify({ since, through: traversal.through, teams: traversal.teams, pending: additions }))
      return
    }
    const current = checkpoint(raw, since)
    if (!current) return
    const pending = new Map(current.pending.map(row => [row[1], row]))
    let changed = false
    for (const row of additions) {
      const known = pending.get(row[1])
      if (!known || (known[2] && (!row[2] || row[2] > known[2]))) {
        pending.set(row[1], row)
        changed = true
      }
    }
    if (changed) localStorage.setItem(key, JSON.stringify({ ...current, pending: [...pending.values()] }))
  }
  try {
    // Web Locks are unavailable on plain HTTP. Keep the fallback read/merge/write synchronous.
    if (globalThis.navigator?.locks) await navigator.locks.request(key, write)
    else write()
  } catch {
    console.warn('[TeamTaskItems] Could not save attention checkpoint; the next read will replay work', { key })
  }
}

export async function reconcileTeamTasks(
  spaceId: string, teams: readonly TeamListItem[], since: number, seen: Record<string, number>,
  readPage: ReadPage, targeted?: { previous: NativeTeamTask[]; ids: Set<string> },
): Promise<NativeTeamTask[]> {
  const key = `halo-team-attention:${spaceId}`
  const query = { spaceId, scope: 'mine' as const, limit: 100 }
  const pending = new Set(targeted?.ids)
  const items = new Map<string, NativeTeamTask>()
  const accept = (task: NativeTeamTask) => {
    pending.delete(task.epochId)
    const status = teamTaskStatus(task, seen[teamTaskKey(task.teamId, task.epochId)], since)
    if (task.active || status === 'waiting' || status === 'error' || status === 'completed-unseen') items.set(task.epochId, task)
    else items.delete(task.epochId)
  }
  const scan = async (attentionSince: number, attentionTeamId?: string) => {
    let cursor: string | undefined
    let through: number | undefined
    do {
      const page = await readPage({ ...query, attentionSince, attentionTeamId, cursor })
      if (!cursor) through = page.attentionThrough
      for (const task of page.items) accept(task)
      if (cursor && cursor === page.nextCursor) throw new Error('Task cursor did not advance')
      cursor = page.nextCursor ?? undefined
    } while (cursor)
    return through
  }
  let original: string | null = null
  let through: number | undefined
  const membership: Checkpoint['teams'] = []
  const priorTargets = new Map<string, number>()
  if (targeted) {
    for (const task of targeted.previous) {
      if (pending.has(task.epochId)) priorTargets.set(task.epochId, receipt(task)[2])
      else accept(task)
    }
  } else {
    try { original = localStorage.getItem(key) } catch {
      console.warn('[TeamTaskItems] Could not read task checkpoint; replaying from first use', { spaceId })
    }
    const saved = checkpoint(original, since)
    // Losing the last remote member can newly expose older unattributed tasks.
    for (const team of teams) membership.push([team.id, (team.localMembers?.length ?? 0) < team.memberCount])
    const previous = new Map(saved?.teams)
    const current = new Set(membership.map(([id]) => id))
    for (const [teamId, id, completedAt] of saved?.pending ?? []) {
      if (current.has(teamId) && (!completedAt || (seen[teamTaskKey(teamId, id)] ?? 0) < completedAt)) pending.add(id)
    }
    through = await scan(saved?.through ?? since)
    if (saved) for (const [id, remote] of membership) {
      if (!previous.has(id) || (previous.get(id) && !remote)) await scan(since, id)
    }
  }
  const ids = [...pending]
  for (let start = 0; start < ids.length; start += 100) {
    const page = await readPage({ ...query, epochIds: ids.slice(start, start + 100) })
    for (const task of page.items) accept(task)
  }
  if (targeted) {
    const additions: Receipt[] = []
    for (const id of ids) {
      const task = items.get(id)
      if (!task) continue
      const row = receipt(task)
      if (priorTargets.get(id) !== row[2]) additions.push(row)
    }
    if (additions.length) await commit(key, since, additions)
  } else if (through !== undefined) {
    await commit(key, since, [...items.values()].map(receipt), { original, through, teams: membership })
  }
  return [...items.values()]
}

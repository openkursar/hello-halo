import type { NativeTeamTask } from '../../shared/apps/team-types'
import { teamTaskKey } from '../stores/team-chat-pins.store'
import type { HiddenTeamChat } from '../stores/team-chat-hidden.store'

export type { NativeTeamTask }
export type TeamTaskRef = Pick<NativeTeamTask, 'teamId' | 'epochId'>

export function taskReferences(requested: readonly TeamTaskRef[], pins: readonly string[], hidden: Record<string, HiddenTeamChat>) {
  const refs = new Map<string, TeamTaskRef>()
  for (const { teamId, epochId } of requested) {
    if (teamId && epochId?.trim()) refs.set(teamTaskKey(teamId, epochId), { teamId, epochId })
  }
  // Only legacy pins and hidden entries lack a structured reference.
  for (const key of [...pins, ...Object.keys(hidden)]) {
    if (refs.has(key) || !key.startsWith('team:')) continue
    const separator = key.lastIndexOf(':')
    const epochId = key.slice(separator + 1)
    if (separator > 5 && epochId.trim()) refs.set(key, { teamId: key.slice(5, separator), epochId })
  }
  return refs
}

interface Entry {
  ref: TeamTaskRef
  task?: NativeTeamTask
  lookup: 'stale' | 'pending' | 'settled' | 'failed'
  revision: number
}

/** A single metadata record can have two independent reasons to stay in the list. */
export class TeamConversationTasks {
  private entries = new Map<string, Entry>()
  private requested = new Map<string, TeamTaskRef>()
  private pageKeys = new Set<string>()
  private revision = 0

  constructor(private spaceId: string) {}

  snapshot() {
    const tasks: NativeTeamTask[] = []
    const pendingKeys = new Set<string>()
    const failedKeys = new Set<string>()
    for (const [key, entry] of this.entries) {
      if (entry.task && !this.pageKeys.has(key)) tasks.push(entry.task)
      if (entry.lookup === 'pending' || entry.lookup === 'stale') pendingKeys.add(key)
      if (entry.lookup === 'failed') failedKeys.add(key)
    }
    for (const key of this.pageKeys) {
      const task = this.entries.get(key)?.task
      if (task) tasks.push(task)
    }
    return { tasks, pageKeys: this.pageKeys as ReadonlySet<string>, pendingKeys, failedKeys, loading: pendingKeys.size > 0, error: failedKeys.size > 0 }
  }

  get(key: string) { return this.entries.get(key)?.task }

  hasTeam(teamId: string) {
    for (const entry of this.entries.values()) if (entry.task?.teamId === teamId) return true
    return false
  }

  referencesTeam(teamId: string) {
    for (const ref of this.requested.values()) if (ref.teamId === teamId) return true
    return false
  }

  request(refs: Map<string, TeamTaskRef>) {
    let changed = false
    for (const key of this.requested.keys()) {
      if (!refs.has(key) && !this.pageKeys.has(key)) changed = this.entries.delete(key) || changed
    }
    this.requested = refs
    for (const [key, ref] of refs) {
      if (this.entries.has(key)) continue
      this.entries.set(key, { ref, revision: 0, lookup: 'stale' })
      changed = true
    }
    return changed
  }

  beginPage() { return ++this.revision }

  overlapsPage(items: NativeTeamTask[]) {
    return items.some(task => this.pageKeys.has(teamTaskKey(task.teamId, task.epochId)))
  }

  applyPage(items: NativeTeamTask[], more: boolean, revision: number, retainTail = false) {
    const next = new Set(more ? this.pageKeys : [])
    for (const task of items) {
      if (task.spaceId !== this.spaceId) continue
      const key = teamTaskKey(task.teamId, task.epochId)
      const entry = this.entries.get(key)
      if (!entry || entry.revision <= revision) {
        const ref = { teamId: task.teamId, epochId: task.epochId }
        this.entries.set(key, { ref, task, revision, lookup: 'settled' })
      }
      if (this.entries.get(key)?.task) next.add(key)
    }
    if (retainTail) {
      for (const key of this.pageKeys) next.add(key)
    } else if (!more) {
      for (const key of this.pageKeys) {
        if (next.has(key)) continue
        if (!this.requested.has(key)) this.entries.delete(key)
        else this.invalidate(key)
      }
    }
    this.pageKeys = next
  }

  /** A newer event supersedes both an in-flight page and any older lookup of this row. */
  invalidate(key: string) {
    const entry = this.entries.get(key)
    if (!entry) return
    entry.revision = ++this.revision
    entry.lookup = 'stale'
  }

  invalidateRequested(teamId?: string, mode: 'all' | 'failed' | 'working' = 'all') {
    for (const [key, entry] of this.entries) {
      if (teamId && entry.ref.teamId !== teamId) continue
      if (mode === 'working') {
        if (entry.task?.active || entry.task?.waitingForMe) this.invalidate(key)
      } else if (mode === 'failed' ? entry.lookup === 'failed' : this.requested.has(key)) this.invalidate(key)
    }
  }

  revoke(teamId: string, removed: boolean) {
    const next = new Set(this.pageKeys)
    for (const [key, entry] of this.entries) {
      if (entry.ref.teamId !== teamId) continue
      next.delete(key)
      if (removed || !this.requested.has(key)) this.entries.delete(key)
      else {
        entry.task = undefined
        this.invalidate(key)
      }
    }
    this.pageKeys = next
  }

  updateTeam(teamId: string, name?: string, active?: Set<string>) {
    let changed = false
    let flipped = false
    for (const [key, entry] of this.entries) {
      const task = entry.task
      if (entry.ref.teamId !== teamId) continue
      if (task && name !== undefined && task.teamName !== name) {
        entry.task = { ...task, teamName: name }
        changed = true
      }
      if (active && !!task?.active !== active.has(entry.ref.epochId)) {
        if (entry.task) entry.task = { ...entry.task, active: active.has(entry.ref.epochId) }
        this.invalidate(key)
        flipped = true
      }
    }
    return { changed, flipped }
  }

  /** Batch by epoch (the API filter), but admit responses only by the full requested identity. */
  takeBatch() {
    const batch = new Map<string, number>()
    const ids = new Set<string>()
    for (const [key, entry] of this.entries) {
      if (entry.lookup !== 'stale') continue
      if (!ids.has(entry.ref.epochId) && ids.size === 100) continue
      ids.add(entry.ref.epochId)
      entry.lookup = 'pending'
      entry.revision = ++this.revision
      batch.set(key, entry.revision)
    }
    if (!ids.size) return
    return {
      epochIds: [...ids],
      finish: (items?: NativeTeamTask[]) => {
        const fresh = new Map(items?.filter(task => task.spaceId === this.spaceId).map(task => [teamTaskKey(task.teamId, task.epochId), task]))
        let next: Set<string> | undefined
        for (const [key, revision] of batch) {
          const entry = this.entries.get(key)
          if (!entry || entry.revision !== revision) continue
          if (!items) {
            entry.lookup = 'failed'
            continue
          }
          const task = fresh.get(key)
          entry.lookup = 'settled'
          entry.task = task && task.teamId === entry.ref.teamId && task.epochId === entry.ref.epochId ? task : undefined
          if (!entry.task && this.pageKeys.has(key)) {
            next ??= new Set(this.pageKeys)
            next.delete(key)
            if (!this.requested.has(key)) this.entries.delete(key)
          }
        }
        if (next) this.pageKeys = next
      },
    }
  }
}

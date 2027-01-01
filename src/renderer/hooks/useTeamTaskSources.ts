import { useEffect, useMemo, useRef, useState } from 'react'
import type { NativeTeamTask, TeamTaskSourceSummary } from '../../shared/apps/team-types'
import { api } from '../api'
import type { CategoryState } from '../stores/conversation-categories.store'
import { teamTaskKey } from '../stores/team-chat-pins.store'
import { taskReferences, type TeamTaskRef } from './team-conversation-tasks'

export interface SidebarSources {
  pages: ReadonlyMap<string, number>
  categories: CategoryState['byRow']
  organizationRevision?: string
  seen: Record<string, number>
  since: number
}

export function taskSourceGroup(task: NativeTeamTask) {
  if (task.kind === 'im') return 'im'
  if (task.kind === 'run' && task.triggerType === 'schedule') return 'schedule'
}

export function sourceKey({ teamId, source }: Pick<TeamTaskSourceSummary, 'teamId' | 'source'>) {
  return `${source}:team:${teamId}`
}

export function useSourceFilter(sidebar: SidebarSources | undefined, organized: readonly TeamTaskRef[]) {
  const categories = sidebar?.categories
  const seen = sidebar?.seen
  const since = sidebar?.since
  const excluded = useMemo(() => {
    if (!categories) return
    const filed = Object.values(categories).flatMap(({ ref }) => ref.kind === 'team' ? [ref] : [])
    return taskReferences(filed, organized)
  }, [categories, organized])
  const reads = useMemo(() => {
    if (!seen) return
    const teams = new Map<string, Map<string, number>>()
    let size = 0
    for (const [key, at] of Object.entries(seen)) {
      size++
      const split = key.lastIndexOf(':')
      const teamId = key.slice(5, split)
      let entries = teams.get(teamId)
      if (!entries) teams.set(teamId, entries = new Map())
      entries.set(key.slice(split + 1), at)
    }
    return { teams, size }
  }, [seen])
  const revision = sidebar?.organizationRevision
  return useMemo(() => excluded && reads && { excluded, reads: reads.teams, size: reads.size + excluded.size, since, revision }, [excluded, reads, since, revision])
}

type Filter = ReturnType<typeof useSourceFilter>

export function changedSourceTeams(before: Filter, after: Filter) {
  if (!before || !after || before.since !== after.since || before.revision !== after.revision) return
  const changed = new Set<string>()
  if (before.excluded !== after.excluded) {
    for (const [key, ref] of before.excluded) if (!after.excluded.has(key)) changed.add(ref.teamId)
    for (const [key, ref] of after.excluded) if (!before.excluded.has(key)) changed.add(ref.teamId)
  }
  if (before.reads !== after.reads) {
    for (const [id, entries] of after.reads) {
      const prior = before.reads.get(id)
      if (!prior || entries.size !== prior.size) {
        changed.add(id)
        continue
      }
      for (const [epoch, at] of entries) {
        if (prior.get(epoch) === at) continue
        changed.add(id)
        break
      }
    }
    for (const id of before.reads.keys()) if (!after.reads.has(id)) changed.add(id)
  }
  return changed
}

export function sourceQuery(filter: Filter, teams?: ReadonlySet<string>) {
  if (!filter) return
  const sidebarExclude: string[] = []
  for (const ref of filter.excluded.values()) if (!teams || teams.has(ref.teamId)) sidebarExclude.push(ref.epochId)
  const sidebarSeen: Record<string, number> = {}
  for (const id of teams ?? filter.reads.keys()) {
    for (const [epoch, at] of filter.reads.get(id) ?? []) sidebarSeen[epoch] = at
  }
  return { sidebar: true as const, ...(filter.revision ? { sidebarExcludeOrganized: true as const } : { sidebarExclude }), sidebarSeen, sidebarSince: filter.since }
}

interface SourcePage {
  spaceId: string
  summary: TeamTaskSourceSummary
  items: NativeTeamTask[]
  cursor: string | null
  failed?: boolean
}

export function useTeamTaskSources(spaceId: string, summaries: TeamTaskSourceSummary[], limits: SidebarSources['pages'] | undefined, filter: Filter) {
  const [pages, setPages] = useState(new Map<string, SourcePage>())
  const byTeam = useMemo(() => {
    const groups = new Map<string, TeamTaskSourceSummary[]>()
    for (const summary of summaries) {
      const entries = groups.get(summary.teamId) ?? []
      if (summary.source === 'schedule') entries.unshift(summary)
      else entries.push(summary)
      groups.set(summary.teamId, entries)
    }
    return groups
  }, [summaries])
  const cache = useRef(new Map<string, SourcePage>())
  const pending = useRef(new Map<string, { summary: TeamTaskSourceSummary; limit: number }>())
  useEffect(() => () => { pending.current.clear() }, [spaceId])
  useEffect(() => {
    if (!limits?.size && !cache.current.size && !pending.current.size) return
    const open = new Set<string>()
    const publish = () => setPages(new Map(cache.current))
    const load = async (summary: TeamTaskSourceSummary, limit: number) => {
      const { teamId, source } = summary
      const key = sourceKey(summary)
      const previous = cache.current.get(key)
      const current = previous?.spaceId === spaceId && previous.summary === summary ? previous : undefined
      if (current && (current.failed || current.items.length >= limit || !current.cursor)) return
      const ongoing = pending.current.get(key)
      if (ongoing?.summary === summary) { ongoing.limit = limit; return }
      const request = { summary, limit }
      pending.current.set(key, request)
      const query = sourceQuery(filter, new Set([teamId]))
      const items = current ? [...current.items] : []
      let cursor = current?.cursor ?? null
      try {
        do {
          const result = await api.teamListNativeTasks({ spaceId, scope: 'mine', ...query, source: { teamId, source }, limit: Math.min(100, request.limit - items.length), cursor: cursor ?? undefined })
          if (pending.current.get(key) !== request) return
          if (!result.success || !result.data) throw new Error(result.error || 'Team task list unavailable')
          items.push(...result.data.items)
          cursor = result.data.nextCursor
        } while (cursor && items.length < request.limit)
        cache.current.set(key, { spaceId, summary, items, cursor })
      } catch (error) {
        if (pending.current.get(key) !== request) return
        console.error('[TeamConversationList] Source page failed', { teamId, source }, error)
        cache.current.set(key, { spaceId, summary, items, cursor, failed: true })
      }
      pending.current.delete(key)
      publish()
    }
    for (const summary of summaries) {
      const key = sourceKey(summary)
      const limit = limits?.get(key)
      if (!limit || !spaceId || !filter) continue
      open.add(key)
      void load(summary, limit)
    }
    const size = cache.current.size
    for (const key of pending.current.keys()) if (!open.has(key)) pending.current.delete(key)
    for (const key of cache.current.keys()) if (!open.has(key)) cache.current.delete(key)
    if (size !== cache.current.size) publish()
  }, [spaceId, summaries, limits, filter])
  return useMemo(() => {
    const items = new Map<string, NativeTeamTask>()
    const failed = new Set<string>()
    for (const summary of summaries) {
      const key = sourceKey(summary)
      const page = pages.get(key)
      if (!limits?.has(key) || page?.spaceId !== spaceId) continue
      if (page.failed) failed.add(key)
      for (const item of page.items) if (item.teamId === summary.teamId) items.set(teamTaskKey(item.teamId, item.epochId), item)
    }
    return { items, failed, byTeam }
  }, [spaceId, summaries, limits, pages, byTeam])
}

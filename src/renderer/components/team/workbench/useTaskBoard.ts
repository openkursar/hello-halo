import { useEffect, useMemo, useRef, useState } from 'react'
import type { BlackboardFinding, BlackboardTask, EpochBoard, EpochRoster, TeamActivity, TeamDetail } from '../../../../shared/apps/team-types'
import { useTeamStore } from '../../../stores/team.store'
import { api } from '../../../api'
import { EXECUTION_RECOVERY_PREFIX, isFailureIgnoredRecord } from '../../../../shared/apps/team-failures'

const EMPTY_ACTIVITIES: TeamActivity[] = []
const ROSTER_REFRESH_MS = 200

/**
 * The same task is observed from several places at once (the homepage
 * conversation, its progress on the canvas, the team page), and each answers the
 * same team event. A board or roster read already in flight for that task is
 * joined rather than repeated; reads that do not overlap still each go out.
 */
const sharedReads = new Map<string, Promise<unknown>>()
function shared<T>(key: string, run: () => Promise<T>): Promise<T> {
  const running = sharedReads.get(key) as Promise<T> | undefined
  if (running) return running
  const promise = run().finally(() => { if (sharedReads.get(key) === promise) sharedReads.delete(key) })
  sharedReads.set(key, promise)
  return promise
}

type ObservedBoard = { scope: string; board: EpochBoard | null; boardVersion: number; activities: TeamActivity[]; tasks: BlackboardTask[]; findings: BlackboardFinding[] }
type Resolution = 'failureIgnored' | 'executionRecovered'
function mergeRows<T extends { id: string; updatedAt?: number; body?: string | null; failureIgnored?: boolean; executionRecovered?: boolean }>(previous: T[], incoming: T[], ignored?: ReadonlyMap<string, Resolution>): T[] {
  if (!incoming.length && !ignored?.size) return previous
  const rows = new Map(previous.map(row => [row.id, row]))
  let changed = false
  for (const row of incoming) {
    const old = rows.get(row.id)
    if (old?.updatedAt !== undefined && row.updatedAt !== undefined && old.updatedAt > row.updatedAt) continue
    if (old === row) continue
    changed = true
    const merged = old?.body && row.body === null ? { ...row, body: old.body } : row
    rows.set(row.id, old?.executionRecovered ? { ...merged, executionRecovered: true }
      : old?.failureIgnored ? { ...merged, failureIgnored: true } : merged)
  }
  // An ignore can arrive before the task snapshot, or target a row outside the live window.
  if (ignored) for (const [id, resolution] of ignored) {
    const row = rows.get(id)
    if (row && !row[resolution]) {
      rows.set(id, { ...row, [resolution]: true })
      changed = true
    }
  }
  return changed ? [...rows.values()] : previous
}

export function useTaskBoard(detail: TeamDetail, epochId: string | null) {
  const scope = `${detail.team.id}:${epochId}`
  const [saved, setSaved] = useState<ObservedBoard | null>(null)
  const [failure, setFailure] = useState<string | null>(null)
  const [rosterFailure, setRosterFailure] = useState<{ scope: string; version: number } | null>(null)
  const [roster, setRoster] = useState<{ scope: string; version: number; data: EpochRoster } | null>(null)
  const snapshots = useRef(0)
  const [revision, setRevision] = useState(0)
  const loadBoard = useTeamStore(s => s.loadEpochBoard)
  useEffect(() => {
    if (!epochId) return
    let cancelled = false
    let inFlight = false
    let trailing = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const refresh = async () => {
      inFlight = true
      trailing = false
      const version = ++snapshots.current
      try {
        const response = await shared(`roster:${scope}`, () => api.teamEpochRoster(detail.team.id, epochId))
        if (cancelled) return
        if (!response.success || !response.data) throw new Error(response.error || 'Work roster is unavailable')
        setRoster({ scope, version, data: response.data })
        setRosterFailure(null)
      } catch (error) {
        if (!cancelled) {
          console.warn(`[TaskBoard] Roster refresh failed team=${detail.team.id} epoch=${epochId}:`, error)
          setRosterFailure({ scope, version })
        }
      } finally {
        inFlight = false
        if (trailing && !cancelled) schedule()
      }
    }
    const schedule = () => {
      trailing = true
      if (inFlight || timer) return
      timer = setTimeout(() => { timer = undefined; void refresh() }, ROSTER_REFRESH_MS)
    }
    const off = api.onTeamUpdated(data => {
      const event = data as { teamId: string; changed?: string[]; epochId?: string }
      if (event.teamId === detail.team.id && (!event.changed || event.changed.includes('members') || event.changed.includes('status') || event.changed.includes('work')) && (!event.epochId || event.epochId === epochId)) {
        schedule()
      }
    })
    return () => { cancelled = true; if (timer) clearTimeout(timer); off() }
  }, [detail.team.id, epochId, scope])
  const buffered = detail.activities ?? EMPTY_ACTIVITIES
  const current = saved?.scope === scope ? saved : null
  const live = useMemo(() => {
    let ignored: Map<string, Resolution> | undefined
    const activities = buffered.filter(row => {
      if (row.epochId !== epochId) return false
      if (!isFailureIgnoredRecord(row)) return true
      ignored ??= new Map()
      ignored.set(row.refId!, row.correlationId?.startsWith(EXECUTION_RECOVERY_PREFIX) ? 'executionRecovered' : 'failureIgnored')
      return false
    })
    return { activities, ignored, tasks: detail.tasks.filter(row => row.epochId === epochId), findings: detail.findings.filter(row => row.epochId === epochId) }
  }, [buffered, detail.tasks, detail.findings, epochId])
  const ignored = useRef(live.ignored)
  ignored.current = live.ignored
  const known = useMemo(() => new Set(current?.activities.map(row => row.id)), [current?.activities])
  const coverageLost = !!current?.board && buffered.length >= 500 && live.activities.length > 0 && !live.activities.some(row => known.has(row.id))
  useEffect(() => { if (coverageLost) setRevision(value => value + 1) }, [coverageLost])
  useEffect(() => {
    if (!epochId) return
    setSaved(previous => {
      const retained = previous?.scope === scope ? previous : null
      const activities = mergeRows(retained?.activities ?? [], live.activities, live.ignored)
      const tasks = mergeRows(retained?.tasks ?? [], live.tasks)
      const findings = mergeRows(retained?.findings ?? [], live.findings)
      if (retained && activities === retained.activities && tasks === retained.tasks && findings === retained.findings) return retained
      return { scope, board: retained?.board ?? null, boardVersion: retained?.boardVersion ?? 0, activities, tasks, findings }
    })
  }, [scope, epochId, live])
  useEffect(() => {
    let cancelled = false
    if (!epochId) return
    const boardVersion = ++snapshots.current
    void shared(`board:${scope}`, () => loadBoard(detail.team.id, epochId)).then(board => {
      if (cancelled) return
      setFailure(board ? null : scope)
      if (board) setRosterFailure(previous => previous?.scope === scope && previous.version > boardVersion ? previous : null)
      if (board) setSaved(previous => {
        const retained = previous?.scope === scope ? previous : null
        return { scope, board, boardVersion, activities: mergeRows(board.activities ?? [], retained?.activities ?? [], ignored.current), tasks: mergeRows(board.tasks, retained?.tasks ?? []), findings: mergeRows(board.findings, retained?.findings ?? []) }
      })
    })
    return () => { cancelled = true }
  }, [detail.team.id, scope, epochId, loadBoard, revision])
  const board = useMemo(() => current?.board ? {
    ...current.board,
    ...(roster?.scope === scope && roster.version > current.boardVersion ? roster.data : {}),
    tasks: current.tasks, findings: current.findings, activities: current.activities,
  } : null, [current, roster, scope])
  return { board, activities: current?.activities ?? [], failed: !!epochId && (failure === scope || rosterFailure?.scope === scope), retry: () => setRevision(value => value + 1) }
}

export type TaskBoardState = ReturnType<typeof useTaskBoard>

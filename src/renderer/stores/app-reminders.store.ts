import { useEffect, useMemo } from 'react'
import { create } from 'zustand'
import { api } from '../api'
import { REMINDER_COUNT_BATCH, type ConversationReminderView, type ReminderCounts } from '../../shared/apps/conversation-reminders'

const EMPTY: ConversationReminderView[] = []

interface AppRemindersState {
  counts: Record<string, ReminderCounts>
  byApp: Record<string, ConversationReminderView[]>
  load: (appId: string) => Promise<ConversationReminderView[] | null>
  cancel: (appId: string, reminderId: string) => Promise<boolean>
}

interface ReminderReader {
  rows: number
  details: number
  revision: number
  countToken?: symbol
}

// Virtualized rows share a sparse snapshot while any row of the same digital human is visible.
const readers = new Map<string, ReminderReader>()
let unsubscribe: (() => void) | undefined
const pending = new Set<string>()

function refreshCount(appId: string, reader: ReminderReader): void {
  reader.countToken = Symbol()
  if (!pending.size) queueMicrotask(() => {
    const ids = Array.from(pending)
    pending.clear()
    for (let i = 0; i < ids.length; i += REMINDER_COUNT_BATCH) {
      void readCounts(ids.slice(i, i + REMINDER_COUNT_BATCH))
    }
  })
  pending.add(appId)
}

async function readCounts(ids: string[]): Promise<void> {
  const tokens = ids.map(id => readers.get(id)?.countToken)
  try {
    const res = await api.appReminderCounts(ids)
    const values = res.data
    if (!res.success || values?.length !== ids.length) throw new Error('Incomplete counts')
    useAppRemindersStore.setState(state => {
      const counts = { ...state.counts }
      ids.forEach((id, i) => {
        if (tokens[i] && readers.get(id)?.countToken === tokens[i]) counts[id] = values[i]
      })
      return { counts }
    })
  } catch (error) {
    console.warn('[AppReminders] Could not refresh visible counts', { apps: ids.length }, error)
  }
}

const changedApps = new Set<string>()
let refreshTimer: ReturnType<typeof setTimeout> | undefined

function scheduleRefresh(id: string): void {
  if (!readers.has(id)) return
  changedApps.add(id)
  if (refreshTimer) return
  refreshTimer = setTimeout(() => {
    refreshTimer = undefined
    for (const appId of changedApps) {
      const reader = readers.get(appId)
      if (reader?.details) void useAppRemindersStore.getState().load(appId)
      else if (reader?.rows) refreshCount(appId, reader)
    }
    changedApps.clear()
  }, 400)
}

export const useAppRemindersStore = create<AppRemindersState>((set, get) => ({
  counts: {},
  byApp: {},
  load: async (appId) => {
    const owner = readers.get(appId)
    const revision = owner && ++owner.revision
    const token = owner?.countToken
    try {
      const res = await api.appListReminders(appId)
      if (!res.success) throw new Error('Reminder list unavailable')
      const reminders = res.data ?? []
      if (owner && readers.get(appId) === owner && owner.revision === revision) set(state => {
        let counts = state.counts
        if (owner.rows && token === owner.countToken) {
          pending.delete(appId)
          owner.countToken = Symbol()
          const snapshot: ReminderCounts = Object.create(null)
          for (const { conversationId, nextAt } of reminders) {
            if (nextAt !== null) snapshot[conversationId] = (snapshot[conversationId] ?? 0) + 1
          }
          counts = { ...counts, [appId]: snapshot }
        }
        return { counts, byApp: owner.details ? { ...state.byApp, [appId]: reminders } : state.byApp }
      })
      return reminders
    } catch {
      console.warn('[AppReminders] Could not refresh reminders', { appId })
      return null
    }
  },
  cancel: async (appId, reminderId) => {
    const res = await api.appCancelReminder(appId, reminderId)
    await get().load(appId)
    return res.success
  },
}))

function retainReminders(appId: string, kind: 'rows' | 'details'): () => void {
  if (!readers.size) {
    unsubscribe = api.onImSessionUpdated?.(data => {
      const id = (data as { appId?: string } | null)?.appId
      if (id) scheduleRefresh(id)
    })
  }
  const reader: ReminderReader = readers.get(appId) ?? { rows: 0, details: 0, revision: 0 }
  readers.set(appId, reader)
  if (++reader[kind] === 1) {
    if (kind === 'rows') refreshCount(appId, reader)
    else void useAppRemindersStore.getState().load(appId)
  }
  return () => {
    if (--reader[kind]) return
    if (kind === 'rows') {
      reader.countToken = undefined
      pending.delete(appId)
      useAppRemindersStore.setState(state => {
        const { [appId]: _removed, ...counts } = state.counts
        return { counts }
      })
    } else {
      useAppRemindersStore.setState(state => {
        const { [appId]: _removed, ...byApp } = state.byApp
        return { byApp }
      })
    }
    if (reader.details || reader.rows) return
    changedApps.delete(appId)
    readers.delete(appId)
    if (!readers.size) {
      clearTimeout(refreshTimer)
      refreshTimer = undefined
      unsubscribe?.()
      unsubscribe = undefined
    }
  }
}

export function useReminderCount(appId: string | null, id: string): number {
  useEffect(() => appId ? retainReminders(appId, 'rows') : undefined, [appId])
  return useAppRemindersStore(state => appId ? state.counts[appId]?.[id] ?? 0 : 0)
}

export function useConversationReminders(appId: string | null | undefined, conversationId: string | null | undefined): ConversationReminderView[] {
  const all = useAppRemindersStore(state => (appId ? state.byApp[appId] : undefined) ?? EMPTY)
  useEffect(() => appId ? retainReminders(appId, 'details') : undefined, [appId])
  return useMemo(() => !conversationId || all === EMPTY ? EMPTY
    : all.filter(reminder => reminder.conversationId === conversationId && reminder.nextAt !== null), [all, conversationId])
}

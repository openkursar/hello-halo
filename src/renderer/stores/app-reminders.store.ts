/**
 * The reminders digital humans set in their conversations, read per digital human
 * and kept while a list row, a composer or a conversation needs them. A reminder is
 * set, cancelled or comes due inside a turn of its conversation, so a digital human's
 * reminders are read again when a turn of an open conversation ends (see
 * useRemindersAfterTurns: the session update arrives as a turn starts, before its
 * reminder tool has run) and on that update too, for list rows of other conversations.
 */

import { useEffect, useMemo } from 'react'
import { create } from 'zustand'
import { api } from '../api'
import type { ConversationReminderView } from '../../shared/apps/conversation-reminders'

const EMPTY: ConversationReminderView[] = []

interface AppRemindersState {
  byApp: Record<string, ConversationReminderView[]>
  load: (appId: string) => Promise<ConversationReminderView[] | null>
  cancel: (appId: string, reminderId: string) => Promise<boolean>
}

interface ReminderReader {
  count: number
  timer?: ReturnType<typeof setTimeout>
  release?: ReturnType<typeof setTimeout>
  revision: number
}

const readers = new Map<string, ReminderReader>()
let unsubscribe: (() => void) | undefined

export const useAppRemindersStore = create<AppRemindersState>((set, get) => ({
  byApp: {},
  load: async (appId) => {
    const owner = readers.get(appId)
    const revision = owner && ++owner.revision
    try {
      const res = await api.appListReminders(appId)
      if (!res.success) throw new Error('Reminder list unavailable')
      const reminders = res.data ?? []
      if (owner && readers.get(appId) === owner && owner.revision === revision) set(state => ({ byApp: { ...state.byApp, [appId]: reminders } }))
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

/** Read a digital human's reminders once, and again whenever one of its sessions moves. */
function retainReminders(appId: string): () => void {
  if (!readers.size) {
    unsubscribe = api.onImSessionUpdated?.(data => {
      const id = (data as { appId?: string } | null)?.appId
      if (!id) return
      const reader = readers.get(id)
      if (!reader || reader.timer) return
      reader.timer = setTimeout(() => {
        reader.timer = undefined
        void useAppRemindersStore.getState().load(id)
      }, 400)
    })
  }
  const reader: ReminderReader = readers.get(appId) ?? { count: 0, revision: 0 }
  readers.set(appId, reader)
  clearTimeout(reader.release)
  reader.release = undefined
  reader.count++
  if (!reader.revision) void useAppRemindersStore.getState().load(appId)
  return () => {
    if (--reader.count) return
    // A virtualized row may remount immediately when scrolling back across the boundary.
    const release = () => {
      clearTimeout(reader.timer)
      readers.delete(appId)
      if (!readers.size) { unsubscribe?.(); unsubscribe = undefined }
      useAppRemindersStore.setState(state => {
        if (!(appId in state.byApp)) return state
        const { [appId]: _removed, ...byApp } = state.byApp
        return { byApp }
      })
    }
    if (readers.size > 32) release()
    else reader.release = setTimeout(release, 800)
  }
}

/** The reminders standing in one conversation of a digital human. */
export function useConversationReminders(appId: string | null | undefined, conversationId: string | null | undefined): ConversationReminderView[] {
  const all = useAppRemindersStore(state => (appId ? state.byApp[appId] : undefined) ?? EMPTY)
  useEffect(() => appId ? retainReminders(appId) : undefined, [appId])
  return useMemo(() => !conversationId || all === EMPTY ? EMPTY
    : all.filter(reminder => reminder.conversationId === conversationId && reminder.nextAt !== null), [all, conversationId])
}

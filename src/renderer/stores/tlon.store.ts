/**
 * Tlon Store
 *
 * Manages the Tlon knowledge-base UI state:
 * - Knowledge base list + selection
 * - Per-KB raw files and index content
 * - Per-KB ingest progress (live feedback only)
 *
 * Authoritative learned/unlearned status and counts come from the
 * `listRaw` / `getIngestStatus` pulls — never from progress events.
 * Progress events drive the animated progress bar only; the store
 * re-pulls `listRaw` (throttled during a batch) so the per-file
 * learned status (RawFileStatus.learned) stays truthful.
 *
 * Real-time event handlers are wired from App.tsx using the imported
 * onEvent() transport (same pattern as agent/app events).
 */

import { create } from 'zustand'
import { v4 as uuidv4 } from 'uuid'
import { api } from '../api'
import { useNotificationStore } from './notification.store'
import { useChatStore } from './chat.store'
import i18n from '../i18n'
import type {
  KnowledgeBaseEntry,
  RawFileStatus,
  IngestProgressEvent,
  CreateKBInput,
  UpdateKBInput,
  AddRawFilesResult,
  KBSource,
} from '../../shared/types/tlon'
import type { Conversation, Message, Thought } from '../types'

/** A single turn in a knowledge-base chat (ephemeral, not saved as history). */
export interface TlonChatMessage {
  id: string
  role: 'user' | 'assistant'
  content: string
  error?: boolean
  /** Source documents this answer drew from (clickable citations). */
  sources?: KBSource[]
}

interface TlonChatSession {
  /** Backing conversation id under the temp space (created on first send). */
  conversationId?: string
  messages: TlonChatMessage[]
  generating: boolean
  /** Live activity label shown while the agent works (from thought events). */
  status?: string
  /** Text-corpus files the agent Read this turn, resolved to sources on finish. */
  readPaths?: string[]
}

/**
 * KB chats run on ephemeral conversations in the Halo temp space: never listed
 * or searched, deleted when the chat ends (Clear chat, or leaving the KB), and
 * swept at the next start if Halo quits first.
 */
const TLON_CHAT_SPACE = 'halo-temp'

async function deleteKbChat(conversationId: string): Promise<boolean> {
  try {
    const result = await api.deleteConversation(TLON_CHAT_SPACE, conversationId)
    if (result.success && result.data !== false) {
      useChatStore.getState().forgetConversation(conversationId)
      return true
    }
    console.warn(`[TlonStore] Temporary chat deletion refused conversation=${conversationId}`)
  } catch (error) {
    console.error(`[TlonStore] Temporary chat deletion failed conversation=${conversationId}`, error)
  }
  useNotificationStore.getState().show({
    title: i18n.t('Could not delete this conversation. Please try again.'),
    variant: 'error',
    duration: 5000,
  })
  return false
}

/**
 * Ingest emits an event per file and listRaw re-hashes files on disk, so an
 * unthrottled pull-per-event is O(n²) IO during a big batch. At most one pull
 * per KB per interval; terminal events flush immediately.
 */
const RAW_FILES_PULL_INTERVAL_MS = 1000
const rawFilesPullTimers = new Map<string, ReturnType<typeof setTimeout>>()

/**
 * Failsafe for a KB chat turn: the turn is settled by the agent:complete/error
 * event, but a dropped or unobserved terminal event would otherwise spin the
 * "Searching…" indicator forever. A watchdog, rearmed on every activity event,
 * recovers only when the stream has gone completely silent — a live turn streams
 * thoughts continuously, so this never cuts a legitimately long turn short.
 */
const CHAT_STALL_TIMEOUT_MS = 120_000
const chatWatchdogTimers = new Map<string, ReturnType<typeof setTimeout>>()

function clearChatWatchdog(kbId: string): void {
  const timer = chatWatchdogTimers.get(kbId)
  if (timer) {
    clearTimeout(timer)
    chatWatchdogTimers.delete(kbId)
  }
}

/**
 * The KB chat reads thoughts and tool calls (status line, citations), which main
 * forwards only for conversations a view declared; held from the first send
 * until the chat is cleared.
 */
const kbChatDetail = new Map<string, { conversationId: string; release: () => void }>()

function retainKbChatDetail(kbId: string, conversationId: string): void {
  const held = kbChatDetail.get(kbId)
  if (held?.conversationId === conversationId) return
  held?.release()
  kbChatDetail.set(kbId, { conversationId, release: api.retainConversationDetail(conversationId) })
}

function releaseKbChatDetail(kbId: string): void {
  kbChatDetail.get(kbId)?.release()
  kbChatDetail.delete(kbId)
}

function armChatWatchdog(kbId: string, onStall: () => void): void {
  clearChatWatchdog(kbId)
  const timer = setTimeout(() => {
    chatWatchdogTimers.delete(kbId)
    onStall()
  }, CHAT_STALL_TIMEOUT_MS)
  chatWatchdogTimers.set(kbId, timer)
}

interface TlonState {
  // ── Data ─────────────────────────────────
  kbs: KnowledgeBaseEntry[]
  selectedKBId: string | null
  /** Raw files per KB (with learned status). Keyed by kbId. */
  rawFiles: Record<string, RawFileStatus[]>
  /** Live ingest progress per KB (animation only). Keyed by kbId. */
  ingestProgress: Record<string, IngestProgressEvent>
  /** Ephemeral chat session per KB. Keyed by kbId. */
  chatSessions: Record<string, TlonChatSession>
  isLoading: boolean
  error: string | null

  // ── KB list ───────────────────────────────
  loadKBs: () => Promise<void>
  selectKB: (kbId: string | null) => void
  refreshKB: (kbId: string) => Promise<void>

  // ── KB lifecycle ──────────────────────────
  createKB: (input: CreateKBInput) => Promise<string | null>
  updateKB: (kbId: string, updates: UpdateKBInput) => Promise<boolean>
  deleteKB: (kbId: string) => Promise<boolean>
  setDefaultKB: (kbId: string | null) => Promise<void>
  /** Let guests of bound digital humans read this KB's text (owner only). */
  setGuestRead: (kbId: string, allow: boolean) => Promise<boolean>

  // ── Binding ───────────────────────────────
  bindSpace: (kbId: string, spaceId: string) => Promise<boolean>
  unbindSpace: (kbId: string, spaceId: string) => Promise<boolean>
  bindApp: (kbId: string, appId: string) => Promise<boolean>
  unbindApp: (kbId: string, appId: string) => Promise<boolean>

  // ── Linked dirs ───────────────────────────
  addLinkedDir: (kbId: string, dir: { path: string; label: string }) => Promise<boolean>
  removeLinkedDir: (kbId: string, linkId: string) => Promise<boolean>
  /** Look for an unavailable watched folder again; resumes learning it if it is back. */
  retryLinkedDir: (kbId: string, linkId: string) => Promise<boolean>

  // ── Raw files ─────────────────────────────
  loadRawFiles: (kbId: string) => Promise<void>
  addFiles: (kbId: string, filePaths: string[]) => Promise<AddRawFilesResult | null>
  removeRawFile: (kbId: string, relativePath: string) => Promise<boolean>
  /** Resolves to the paths that could not be removed (empty when all were). */
  removeRawFiles: (kbId: string, relativePaths: string[]) => Promise<{ failed: string[] }>
  pickAndAddFiles: (kbId: string) => Promise<void>
  pickAndImportFolder: (kbId: string) => Promise<void>

  // ── Ingest ────────────────────────────────
  triggerIngest: (kbId: string) => Promise<void>
  clearAndRelearn: (kbId: string) => Promise<boolean>
  loadIngestStatus: (kbId: string) => Promise<void>

  // ── KB chat (ephemeral) ───────────────────
  sendChatMessage: (kbId: string, text: string) => Promise<void>
  /** End a KB's chat: its transcript goes and its backing conversation is deleted. */
  clearChat: (kbId: string) => Promise<void>
  /** Subscribe to agent events for KB chats. Returns an unsubscribe fn. */
  subscribeChatEvents: () => () => void
  /** Pull the final assistant answer after a turn completes. */
  finalizeChatTurn: (kbId: string) => Promise<void>
  /** Append an assistant error bubble and stop the generating state. */
  pushAssistantError: (kbId: string, message: string) => void

  // ── Real-time event handlers ──────────────
  /** Called by App.tsx on tlon:ingest-progress (animation only). */
  handleIngestProgress: (event: IngestProgressEvent) => void
  /** Called by App.tsx on tlon:stats-updated. */
  handleStatsUpdated: (kbId: string) => void
}

function notifyRejected(rejected: string[]) {
  if (rejected.length === 0) return
  useNotificationStore.getState().show({
    title: i18n.t('Skipped {{count}} unsupported file(s). Supported: PDF, PPTX, DOCX, XLSX, and text files.', { count: rejected.length }),
    variant: 'warning',
    duration: 5000,
  })
}

/** Localized toast for a rejected watched folder — codes come from tlon.controller. */
function notifyLinkedDirRejection(res: { error?: string; code?: string; data?: unknown }) {
  const detail = (res.data ?? {}) as { count?: number; limit?: number }
  switch (res.code) {
    case 'TOO_MANY_FILES':
      useNotificationStore.getState().show({
        title: i18n.t('Folder has too many files ({{count}}). Watched folders are limited to {{limit}} files.', { count: detail.count ?? 0, limit: detail.limit ?? 0 }),
        variant: 'warning',
        duration: 6000,
      })
      break
    case 'FOLDER_TOO_LARGE':
      useNotificationStore.getState().show({
        title: i18n.t('This folder is too large to watch. Watched folders are meant for a small set of documents.'),
        variant: 'warning',
        duration: 6000,
      })
      break
    case 'DISK_ROOT':
      useNotificationStore.getState().show({
        title: i18n.t('A whole disk cannot be watched. Pick a documents folder instead.'),
        variant: 'warning',
        duration: 6000,
      })
      break
    case 'PATH_NOT_FOUND':
      useNotificationStore.getState().show({
        title: i18n.t('Folder does not exist.'),
        variant: 'warning',
        duration: 5000,
      })
      break
    default:
      if (res.error) console.error('[TlonStore] addLinkedDir rejected:', res.error)
      useNotificationStore.getState().show({
        title: i18n.t('Failed to add watched folder'),
        variant: 'error',
        duration: 5000,
      })
  }
}

export const useTlonStore = create<TlonState>((set, get) => ({
  kbs: [],
  selectedKBId: null,
  rawFiles: {},
  ingestProgress: {},
  chatSessions: {},
  isLoading: false,
  error: null,

  // ── KB list ───────────────────────────────

  loadKBs: async () => {
    set({ isLoading: true, error: null })
    try {
      const res = await api.tlon.list()
      if (res.success && res.data) {
        set({ kbs: res.data as KnowledgeBaseEntry[] })
      } else {
        set({ error: (res.error as string) || 'Failed to load knowledge bases' })
      }
    } catch (err) {
      set({ error: 'Failed to load knowledge bases' })
      console.error('[TlonStore] loadKBs error:', err)
    } finally {
      set({ isLoading: false })
    }
  },

  selectKB: (kbId) => {
    set({ selectedKBId: kbId })
    if (kbId) {
      void get().loadRawFiles(kbId)
      void get().loadIngestStatus(kbId)
    }
  },

  refreshKB: async (kbId) => {
    try {
      const res = await api.tlon.get(kbId)
      if (res.success && res.data) {
        const updated = res.data as KnowledgeBaseEntry
        set(state => ({ kbs: state.kbs.map(k => k.id === kbId ? updated : k) }))
      }
    } catch (err) {
      console.error('[TlonStore] refreshKB error:', err)
    }
  },

  // ── KB lifecycle ──────────────────────────

  createKB: async (input) => {
    try {
      const res = await api.tlon.create(input)
      if (res.success && (res.data as KnowledgeBaseEntry)?.id) {
        await get().loadKBs()
        return (res.data as KnowledgeBaseEntry).id
      }
      set({ error: (res.error as string) || 'Failed to create knowledge base' })
      return null
    } catch (err) {
      console.error('[TlonStore] createKB error:', err)
      return null
    }
  },

  updateKB: async (kbId, updates) => {
    try {
      const res = await api.tlon.update(kbId, updates)
      if (res.success) {
        await get().refreshKB(kbId)
        return true
      }
      return false
    } catch (err) {
      console.error('[TlonStore] updateKB error:', err)
      return false
    }
  },

  deleteKB: async (kbId) => {
    try {
      const res = await api.tlon.delete(kbId)
      if (res.success) {
        set(state => ({
          kbs: state.kbs.filter(k => k.id !== kbId),
          selectedKBId: state.selectedKBId === kbId ? null : state.selectedKBId,
        }))
        return true
      }
      return false
    } catch (err) {
      console.error('[TlonStore] deleteKB error:', err)
      return false
    }
  },

  setDefaultKB: async (kbId) => {
    // Optimistically flip the flag (only one KB is default), then persist.
    set(state => ({
      kbs: state.kbs.map(k => ({ ...k, isDefault: k.id === kbId })),
    }))
    try {
      const res = await api.tlon.setDefault(kbId)
      if (!res.success) await get().loadKBs()
    } catch (err) {
      console.error('[TlonStore] setDefaultKB error:', err)
      await get().loadKBs()
    }
  },

  setGuestRead: async (kbId, allow) => {
    try {
      const res = await api.tlon.setGuestRead(kbId, allow)
      if (!res.success) return false
      set(state => ({ kbs: state.kbs.map(k => k.id === kbId ? { ...k, allowGuestRead: allow || undefined } : k) }))
      return true
    } catch (err) {
      console.error('[TlonStore] setGuestRead error:', err)
      await get().refreshKB(kbId)
      return false
    }
  },

  // ── Binding ───────────────────────────────

  bindSpace: async (kbId, spaceId) => {
    try {
      const res = await api.tlon.bindSpace(kbId, spaceId)
      if (res.success) {
        await get().refreshKB(kbId)
        return true
      }
      return false
    } catch (err) {
      console.error('[TlonStore] bindSpace error:', err)
      return false
    }
  },

  unbindSpace: async (kbId, spaceId) => {
    try {
      const res = await api.tlon.unbindSpace(kbId, spaceId)
      if (res.success) {
        await get().refreshKB(kbId)
        return true
      }
      return false
    } catch (err) {
      console.error('[TlonStore] unbindSpace error:', err)
      return false
    }
  },

  bindApp: async (kbId, appId) => {
    try {
      const res = await api.tlon.bindApp(kbId, appId)
      if (res.success) {
        await get().refreshKB(kbId)
        return true
      }
      return false
    } catch (err) {
      console.error('[TlonStore] bindApp error:', err)
      return false
    }
  },

  unbindApp: async (kbId, appId) => {
    try {
      const res = await api.tlon.unbindApp(kbId, appId)
      if (res.success) {
        await get().refreshKB(kbId)
        return true
      }
      return false
    } catch (err) {
      console.error('[TlonStore] unbindApp error:', err)
      return false
    }
  },

  // ── Linked dirs ───────────────────────────

  addLinkedDir: async (kbId, dir) => {
    try {
      const res = await api.tlon.addLinkedDir(kbId, dir)
      if (res.success) {
        await get().refreshKB(kbId)
        return true
      }
      notifyLinkedDirRejection(res)
      return false
    } catch (err) {
      console.error('[TlonStore] addLinkedDir error:', err)
      return false
    }
  },

  removeLinkedDir: async (kbId, linkId) => {
    try {
      const res = await api.tlon.removeLinkedDir(kbId, linkId)
      if (res.success) {
        await get().refreshKB(kbId)
        return true
      }
      return false
    } catch (err) {
      console.error('[TlonStore] removeLinkedDir error:', err)
      return false
    }
  },

  retryLinkedDir: async (kbId, linkId) => {
    try {
      const res = await api.tlon.retryLinkedDir(kbId, linkId)
      await get().refreshKB(kbId)
      if (res.success) return true
      useNotificationStore.getState().show({
        title: res.code === 'PATH_NOT_FOUND'
          ? i18n.t('The folder is still unavailable. Connect the drive or network location it is on, then retry.')
          : i18n.t('Could not check the folder. Please try again.'),
        variant: 'warning',
        duration: 6000,
      })
      return false
    } catch (err) {
      console.error('[TlonStore] retryLinkedDir error:', err)
      return false
    }
  },

  // ── Raw files ─────────────────────────────

  loadRawFiles: async (kbId) => {
    try {
      const res = await api.tlon.listRaw(kbId)
      if (res.success && res.data) {
        set(state => ({ rawFiles: { ...state.rawFiles, [kbId]: res.data as RawFileStatus[] } }))
      }
    } catch (err) {
      console.error('[TlonStore] loadRawFiles error:', err)
    }
  },

  addFiles: async (kbId, filePaths) => {
    try {
      const res = await api.tlon.addFiles(kbId, filePaths)
      if (res.success && res.data) {
        const result = res.data as AddRawFilesResult
        notifyRejected(result.rejected)
        await get().loadRawFiles(kbId)
        await get().refreshKB(kbId)
        return result
      }
      return null
    } catch (err) {
      console.error('[TlonStore] addFiles error:', err)
      return null
    }
  },

  removeRawFile: async (kbId, relativePath) => {
    try {
      const res = await api.tlon.removeRaw(kbId, relativePath)
      if (res.success) {
        await get().loadRawFiles(kbId)
        await get().refreshKB(kbId)
        return true
      }
      return false
    } catch (err) {
      console.error('[TlonStore] removeRawFile error:', err)
      return false
    }
  },

  removeRawFiles: async (kbId, relativePaths) => {
    const failed: string[] = []
    for (const p of relativePaths) {
      try {
        const res = await api.tlon.removeRaw(kbId, p)
        // A file main could not delete comes back as success with data false.
        if (!res.success || res.data === false) failed.push(p)
      } catch (err) {
        console.error('[TlonStore] removeRawFiles error:', err)
        failed.push(p)
      }
    }
    // Refresh once after the whole batch instead of per file.
    if (failed.length < relativePaths.length) {
      await get().loadRawFiles(kbId)
      await get().refreshKB(kbId)
    }
    return { failed }
  },

  pickAndAddFiles: async (kbId) => {
    try {
      const res = await api.tlon.pickFiles()
      if (res.success && res.data) {
        const { filePaths, canceled } = res.data as { filePaths: string[]; canceled: boolean }
        if (canceled || !filePaths || filePaths.length === 0) return
        await get().addFiles(kbId, filePaths)
      }
    } catch (err) {
      console.error('[TlonStore] pickAndAddFiles error:', err)
    }
  },

  pickAndImportFolder: async (kbId) => {
    try {
      const res = await api.tlon.pickFolder({
        title: i18n.t('Add a folder of text files'),
        buttonLabel: i18n.t('Add'),
      })
      if (res.success && res.data) {
        const { filePaths, canceled } = res.data as { filePaths: string[]; canceled: boolean }
        if (canceled || !filePaths || filePaths.length === 0) return
        await get().addFiles(kbId, filePaths)
      }
    } catch (err) {
      console.error('[TlonStore] pickAndImportFolder error:', err)
    }
  },

  // ── Ingest ────────────────────────────────

  triggerIngest: async (kbId) => {
    try {
      // Fire-and-forget: progress arrives via the tlon:ingest-progress event.
      await api.tlon.triggerIngest(kbId)
    } catch (err) {
      console.error('[TlonStore] triggerIngest error:', err)
    }
  },

  clearAndRelearn: async (kbId) => {
    try {
      const res = await api.tlon.clearRelearn(kbId)
      if (!res.success) {
        useNotificationStore.getState().show({
          title: (res.error as string) || i18n.t('Could not start relearning.'),
          variant: 'warning',
          duration: 4000,
        })
        return false
      }
      // Text index is wiped immediately; re-ingest progress arrives via events.
      await get().loadRawFiles(kbId)
      return true
    } catch (err) {
      console.error('[TlonStore] clearAndRelearn error:', err)
      return false
    }
  },

  loadIngestStatus: async (kbId) => {
    try {
      const res = await api.tlon.getIngestStatus(kbId)
      if (res.success && res.data) {
        set(state => ({ ingestProgress: { ...state.ingestProgress, [kbId]: res.data as IngestProgressEvent } }))
      }
    } catch (err) {
      console.error('[TlonStore] loadIngestStatus error:', err)
    }
  },

  // ── KB chat (ephemeral) ───────────────────

  sendChatMessage: async (kbId, text) => {
    const content = text.trim()
    if (!content) return
    const prev = get().chatSessions[kbId]
    if (prev?.generating) return

    // Ensure a backing conversation exists (created lazily on first send).
    let conversationId = prev?.conversationId
    if (!conversationId) {
      const creating = { messages: prev?.messages ?? [], generating: true }
      set(state => ({ chatSessions: { ...state.chatSessions, [kbId]: creating } }))
      const kbName = get().kbs.find(k => k.id === kbId)?.name || 'Knowledge base'
      try {
        const res = await api.createConversation(TLON_CHAT_SPACE, i18n.t('Ask: {{name}}', { name: kbName }), undefined, { ephemeral: true })
        conversationId = (res.success && res.data) ? (res.data as Conversation).id : undefined
      } catch (err) {
        console.error('[TlonStore] sendChatMessage createConversation error:', err)
      }
      if (get().chatSessions[kbId] !== creating) {
        if (conversationId) await deleteKbChat(conversationId)
        return
      }
      if (!conversationId) {
        const errMsg: TlonChatMessage = {
          id: uuidv4(),
          role: 'assistant',
          content: i18n.t('Could not start the chat.'),
          error: true,
        }
        set(state => ({
          chatSessions: {
            ...state.chatSessions,
            [kbId]: {
              messages: [...(state.chatSessions[kbId]?.messages ?? []), errMsg],
              generating: false,
            },
          },
        }))
        return
      }
    }

    const userMsg: TlonChatMessage = { id: uuidv4(), role: 'user', content }
    retainKbChatDetail(kbId, conversationId)
    set(state => ({
      chatSessions: {
        ...state.chatSessions,
        [kbId]: {
          conversationId,
          messages: [...(state.chatSessions[kbId]?.messages ?? []), userMsg],
          generating: true,
          status: i18n.t('Thinking…'),
          readPaths: [],
        },
      },
    }))
    // Recover if the terminal event is never observed (see CHAT_STALL_TIMEOUT_MS).
    armChatWatchdog(kbId, () => void get().finalizeChatTurn(kbId))

    try {
      const res = await api.sendMessage({
        spaceId: TLON_CHAT_SPACE,
        conversationId,
        message: content,
        knowledgeBaseId: kbId,
      })
      if (!res.success && get().chatSessions[kbId]?.conversationId === conversationId) {
        get().pushAssistantError(kbId, (res.error as string) || i18n.t('Failed to reach the model.'))
      }
    } catch (err) {
      if (get().chatSessions[kbId]?.conversationId !== conversationId) return
      console.error('[TlonStore] sendChatMessage error:', err)
      get().pushAssistantError(kbId, i18n.t('Failed to reach the model.'))
    }
  },

  clearChat: async (kbId) => {
    const session = get().chatSessions[kbId]
    if (!session) return
    clearChatWatchdog(kbId)
    releaseKbChatDetail(kbId)
    const cleared = { messages: [], generating: false }
    set(state => ({ chatSessions: { ...state.chatSessions, [kbId]: cleared } }))
    if (session.conversationId && !await deleteKbChat(session.conversationId) && get().chatSessions[kbId] === cleared) {
      set(state => ({ chatSessions: { ...state.chatSessions, [kbId]: { ...session, generating: false, status: undefined } } }))
    }
  },

  subscribeChatEvents: () => {
    const matchKb = (data: unknown): string | null => {
      const convId = (data as { conversationId?: string })?.conversationId
      if (!convId) return null
      const sessions = get().chatSessions
      return Object.keys(sessions).find(kbId => sessions[kbId]?.conversationId === convId) || null
    }

    const setStatus = (kbId: string, status: string) => {
      set(state => {
        const session = state.chatSessions[kbId]
        if (!session?.generating) return {}
        // Live activity — push the stall watchdog back.
        armChatWatchdog(kbId, () => void get().finalizeChatTurn(kbId))
        return { chatSessions: { ...state.chatSessions, [kbId]: { ...session, status } } }
      })
    }

    const unsubThought = api.onAgentThought((data) => {
      const kbId = matchKb(data)
      if (!kbId) return
      const thought = (data as { thought?: Thought }).thought
      if (!thought) return
      if (thought.type === 'tool_use') setStatus(kbId, i18n.t('Searching the knowledge base…'))
      else if (thought.type === 'thinking') setStatus(kbId, i18n.t('Thinking…'))
      else if (thought.type === 'text') setStatus(kbId, i18n.t('Writing the answer…'))
    })

    // Track the source files the agent Reads this turn (for citations). The
    // tool-call event carries the tool name AND its fully-parsed input together,
    // unlike the initial tool_use thought whose input is still empty.
    const unsubToolCall = api.onAgentToolCall((data) => {
      const kbId = matchKb(data)
      if (!kbId) return
      const tc = data as { name?: string; input?: Record<string, unknown> }
      const fp = tc.name === 'Read' ? tc.input?.file_path : undefined
      if (typeof fp !== 'string') return
      set(state => {
        const session = state.chatSessions[kbId]
        if (!session?.generating) return {}
        return {
          chatSessions: {
            ...state.chatSessions,
            [kbId]: { ...session, readPaths: [...(session.readPaths ?? []), fp] },
          },
        }
      })
    })

    const unsubComplete = api.onAgentComplete((data) => {
      const kbId = matchKb(data)
      if (!kbId) return
      void get().finalizeChatTurn(kbId)
    })

    const unsubError = api.onAgentError((data) => {
      const kbId = matchKb(data)
      if (!kbId) return
      const message = (data as { error?: string }).error || i18n.t('The model returned an error.')
      get().pushAssistantError(kbId, message)
    })

    return () => {
      unsubThought()
      unsubToolCall()
      unsubComplete()
      unsubError()
    }
  },

  finalizeChatTurn: async (kbId) => {
    const session = get().chatSessions[kbId]
    // Skip if the turn already settled (e.g. agent:error fired before this
    // agent:complete) so we don't append a duplicate bubble.
    if (!session?.generating) return
    clearChatWatchdog(kbId)
    const conversationId = session.conversationId
    if (!conversationId) return
    let answer = ''
    try {
      const res = await api.getConversation(TLON_CHAT_SPACE, conversationId)
      if (res.success && res.data) {
        const messages = (res.data as Conversation).messages || []
        // Only a reply after this turn's question: a turn that produced nothing
        // has its empty reply removed, and the one before it answers the last question.
        for (let i = messages.length - 1; i >= 0; i--) {
          const m = messages[i] as Message
          if (m.role === 'user') break
          if (m.role === 'assistant') { answer = (m.content || '').trim(); break }
        }
      }
    } catch (err) {
      console.error('[TlonStore] finalizeChatTurn error:', err)
    }
    if (get().chatSessions[kbId]?.conversationId !== conversationId) return
    if (!answer) {
      get().pushAssistantError(kbId, i18n.t('No answer was produced.'))
      return
    }
    // Resolve the source documents the agent read this turn into clickable citations.
    let sources: KBSource[] = []
    const readPaths = get().chatSessions[kbId]?.readPaths
    if (readPaths?.length) {
      try {
        const res = await api.tlon.resolveSources(kbId, readPaths)
        if (res.success && Array.isArray(res.data)) sources = res.data as KBSource[]
      } catch (err) {
        console.error('[TlonStore] resolveSources error:', err)
      }
    }
    set(state => {
      const session = state.chatSessions[kbId]
      if (session?.conversationId !== conversationId) return {}
      const assistantMsg: TlonChatMessage = {
        id: uuidv4(),
        role: 'assistant',
        content: answer,
        sources: sources.length ? sources : undefined,
      }
      return {
        chatSessions: {
          ...state.chatSessions,
          [kbId]: { ...session, messages: [...session.messages, assistantMsg], generating: false, status: undefined, readPaths: undefined },
        },
      }
    })
  },

  pushAssistantError: (kbId, message) => {
    clearChatWatchdog(kbId)
    set(state => {
      const session = state.chatSessions[kbId]
      if (!session) return {}
      const errMsg: TlonChatMessage = { id: uuidv4(), role: 'assistant', content: message, error: true }
      return {
        chatSessions: {
          ...state.chatSessions,
          [kbId]: { ...session, messages: [...session.messages, errMsg], generating: false, status: undefined },
        },
      }
    })
  },

  // ── Real-time event handlers ──────────────

  handleIngestProgress: (event) => {
    set(state => ({ ingestProgress: { ...state.ingestProgress, [event.kbId]: event } }))
    // Learned status is authoritative on disk — re-pull so the per-file status
    // icons reflect reality, never the event stream (throttled per KB).
    const timer = rawFilesPullTimers.get(event.kbId)
    if (event.phase === 'done' || event.phase === 'error') {
      if (timer) {
        clearTimeout(timer)
        rawFilesPullTimers.delete(event.kbId)
      }
      void get().loadRawFiles(event.kbId)
      void get().refreshKB(event.kbId)
    } else if (!timer) {
      rawFilesPullTimers.set(event.kbId, setTimeout(() => {
        rawFilesPullTimers.delete(event.kbId)
        void get().loadRawFiles(event.kbId)
      }, RAW_FILES_PULL_INTERVAL_MS))
    }
  },

  handleStatsUpdated: (kbId) => {
    void get().refreshKB(kbId)
    void get().loadRawFiles(kbId)
  },
}))

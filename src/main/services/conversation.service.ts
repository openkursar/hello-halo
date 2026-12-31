/**
 * Conversation Service - Manages chat conversations
 *
 * Performance optimization:
 * - Uses index.json for fast listing (ConversationMeta only)
 * - getConversation loads conversation on-demand, with lazy migration
 * - Thoughts are stored separately in {id}.thoughts.json (v2 format)
 *   to reduce main file size from ~3.5MB to ~90KB
 * - Atomic writes (write .tmp then rename) for crash safety
 * - Active conversation cache: reads are served from memory after first load,
 *   writes update cache + disk (write-through). LRU eviction keeps memory bounded.
 * - Index writes are debounced: multiple mutations within a short window
 *   coalesce into a single disk write.
 */

import { join } from 'path'
import { lstat, open } from 'node:fs/promises'
import { existsSync, statSync, mkdirSync, readFileSync, writeFileSync, readdirSync, rmSync, renameSync } from 'fs'
import { isReasoningEffortLevel, type ReasoningEffortLevel } from '../../shared/constants/reasoning-effort'
import { getHaloSpace, getRegisteredSpaceLocation, getSpace, hasSpace, listSpaces, touchSpaceActivity } from './space.service'
import { getSeedKBIds } from './tlon'
import { getConfig } from '../foundation/config.service'
import { createStampedLru } from '../platform/file-cache'
import type { EngineId } from '../../shared/types/engine'
import { GROUP_MODEL_ID } from '../../shared/types/ai-sources'
import { isEngineSessionBinding, sameEngineSessionState, type EngineSessionBinding, type EngineSessionState, type EngineHandoffHistory } from '../../shared/types/engine-session'
import { v4 as uuidv4 } from 'uuid'
import { previewFromMessages, titleFromFirstMessage } from '../../shared/conversation-title'
import { DEFAULT_TOOLSETS } from '../../shared/constants/toolsets'
import { isSpaceConversationId } from '../../shared/apps/im-keys'
import type { Thought, TranscriptMessage } from '../../shared/types/transcript'
import { summarizeThoughts } from '../../shared/transcript'
import { toHaloFileUrl } from '../../shared/halo-file-url'

// Re-export for existing consumers
export type { FileChangesSummary } from '../../shared/file-changes'

// ============================================================================
// Type Definitions
// ============================================================================

/**
 * The message shape is shared with the renderer and every transcript reader
 * (shared/types/transcript.ts); `Message` stays as this module's name for it.
 */
export type Message = TranscriptMessage

export interface ConversationMeta {
  id: string
  spaceId: string
  title: string
  createdAt: string
  updatedAt: string
  messageCount: number
  preview?: string
  starred?: boolean
  /** Initial engine for versioned routing; historical records may carry only an origin badge. */
  engineId?: 'anthropic' | 'halo' | 'codex' | 'dsh' | null
  /** New records keep their initial engine identity even before a native session succeeds. */
  engineRoutingVersion?: 1
  engineBinding?: EngineSessionBinding
  engineOverride?: EngineId
  /**
   * Set when the title was chosen rather than derived: the user renamed the
   * conversation, or it was created with a title that must stay (a review).
   * Suppresses the first-message auto-title, so the title survives even if it
   * was set before the first user message. Absent on legacy data = auto-title
   * still applies. Carried in the meta so the renderer can apply the same rule
   * optimistically.
   */
  titleCustomized?: boolean
  /**
   * Backs a view that shows its own transcript (the knowledge base chat): kept
   * in the index but left out of every list and search, deleted when that view
   * lets go of it, and swept at the next start if Halo quit first.
   */
  ephemeral?: boolean
}

export interface Conversation extends ConversationMeta {
  messages: Message[]
  sessionId?: string
  version?: number  // 2 = thoughts stored separately
  /**
   * Open toolsets (on-demand MCP servers) for this conversation.
   * Written by services/agent/toolsets; restored into the session on resume.
   */
  toolsets?: string[]
  /**
   * Toolsets this conversation must never mount, even when they are
   * context-managed. Host-only: a quick review excludes team collaboration so
   * it stays one agent.
   */
  excludedToolsets?: string[]
  /**
   * Knowledge bases (Tlon) loaded into THIS conversation. Their index.md is
   * injected into the system prompt for every turn (in addition to any KBs
   * bound at the space level). Optional + read with a `?? []` fallback, so
   * legacy conversations work without migration (same pattern as engineId).
   */
  knowledgeBaseIds?: string[]
  /** Initial engine identity; the current native session is owned by engineBinding. */
  engineId?: 'anthropic' | 'halo' | 'codex' | 'dsh' | null
  /**
   * Per-conversation model pin (Cursor-style). Pins this conversation to a
   * specific AI source + model independent of the global "current" selection,
   * so switching a model in one conversation never affects the others.
   *
   * Stamped on `createConversation` from the active global selection
   * (`aiSources.currentId` + that source's `model`) so a new conversation
   * inherits the last-used model. Resolved at send time by
   * `getApiCredentialsForSelection` with a fallback to the global selection,
   * so legacy conversations (created before these fields existed) and pins
   * whose account was removed keep working without migration.
   *
   * `modelSourceId` is the `AISource.id` or the id of a load-balancing group;
   * `modelId` is the wire model id within that source (a group has one fixed
   * model). Always written together (both set or both absent).
   */
  modelSourceId?: string
  modelId?: string
  /**
   * How hard this conversation's model thinks, picked on the composer's model
   * card. Wins over the level a send carries; absent until the user picks one.
   */
  reasoningEffort?: ReasoningEffortLevel
}

// Thoughts file structure
interface ThoughtsFile {
  version: 1
  conversationId: string
  messages: Record<string, Thought[]>  // messageId -> thoughts[]
}

interface ConversationIndex {
  version: number
  updatedAt: string
  conversations: ConversationMeta[]
}

const INDEX_VERSION = 1
const CONVERSATION_FORMAT_VERSION = 2

// ============================================================================
// Active Conversation Cache (write-through, LRU eviction)
// ============================================================================

const CACHE_MAX_SIZE = 3  // Keep at most 3 conversations in memory (~1-6MB)

/**
 * LRU cache for active conversations.
 * - Key: [spaceId, conversationId]
 * - Value: { conversation, filePath, conversationsDir, spaceId }
 *
 * On read: cache hit → 0 IO. Cache miss → disk read + cache store.
 * On write: update cache + write-through to disk.
 * On delete: evict from cache.
 */
const conversationCache = new Map<string, {
  conversation: Conversation
  filePath: string
  conversationsDir: string
  spaceId: string
}>()

function cachePut(
  conversationId: string,
  conversation: Conversation,
  filePath: string,
  conversationsDir: string,
  spaceId: string
): void {
  const key = JSON.stringify([spaceId, conversationId])
  // Evict oldest if at capacity
  if (conversationCache.size >= CACHE_MAX_SIZE && !conversationCache.has(key)) {
    const oldestKey = conversationCache.keys().next().value
    if (oldestKey) {
      conversationCache.delete(oldestKey)
    }
  }
  conversationCache.set(key, { conversation, filePath, conversationsDir, spaceId })
}

type TitleListener = (spaceId: string, conversationId: string, title: string) => void
const titleListeners = new Set<TitleListener>()

/** Keeps labels owned by other modules in sync without loading a transcript. */
export function onConversationRenamed(listener: TitleListener): () => void {
  titleListeners.add(listener)
  return () => titleListeners.delete(listener)
}

export function cachedConversationTitle(spaceId: string, conversationId: string): string | undefined {
  return hasSpace(spaceId) ? conversationCache.get(JSON.stringify([spaceId, conversationId]))?.conversation.title : undefined
}

function cacheEvict(spaceId: string, conversationId: string): void {
  conversationCache.delete(JSON.stringify([spaceId, conversationId]))
}

/**
 * Get conversation from cache or disk. Returns null if not found.
 * On cache miss, reads from disk and populates cache.
 */
function cachedRead(spaceId: string, conversationId: string): { conversation: Conversation; filePath: string; conversationsDir: string } | null {
  // Reject path traversal — conversationId is used as a filename segment below.
  if (conversationId.includes('..')) return null

  if (!hasSpace(spaceId)) {
    for (const [key, cached] of conversationCache) {
      if (cached.spaceId === spaceId) conversationCache.delete(key)
    }
    console.warn(`[Conversation] Read refused for an unregistered space: space=${spaceId}, conversation=${conversationId}`)
    return null
  }

  // Cache hit
  const key = JSON.stringify([spaceId, conversationId])
  const cached = conversationCache.get(key)
  if (cached) {
    // LRU touch
    conversationCache.delete(key)
    conversationCache.set(key, cached)
    return cached
  }

  // Cache miss — read from disk
  const conversationsDir = getConversationsDir(spaceId)
  const filePath = join(conversationsDir, `${conversationId}.json`)

  if (!existsSync(filePath)) {
    return null
  }

  let conversation: Conversation
  try {
    conversation = JSON.parse(readFileSync(filePath, 'utf-8'))
  } catch (error) {
    console.error(`[Conversation] Failed to read conversation ${conversationId}:`, error)
    return null
  }

  // Lazy migration
  if (conversation.version !== CONVERSATION_FORMAT_VERSION) {
    console.log(`[Conversation] Detected v1 format for ${conversationId}, migrating...`)
    try {
      migrateConversationV1toV2(conversationsDir, conversation)
    } catch (error) {
      console.error(`[Conversation] Migration failed for ${conversationId}, falling back to original:`, error)
      try {
        conversation = JSON.parse(readFileSync(filePath, 'utf-8'))
      } catch (readError) {
        console.error(`[Conversation] Failed to re-read original for ${conversationId}:`, readError)
        return null
      }
    }
  }

  // Populate cache
  cachePut(conversationId, conversation, filePath, conversationsDir, spaceId)
  return { conversation, filePath, conversationsDir }
}

/**
 * Write conversation to cache + disk (write-through).
 */
function cachedWrite(
  conversationId: string,
  conversation: Conversation,
  filePath: string,
  conversationsDir: string,
  spaceId: string
): void {
  atomicWriteFileSync(filePath, JSON.stringify(conversation, null, 2))
  cachePut(conversationId, conversation, filePath, conversationsDir, spaceId)
}

// ============================================================================
// Index Write Debouncing
// ============================================================================

const INDEX_DEBOUNCE_MS = 500

/**
 * Per-directory pending index writes.
 * Key: conversationsDir, Value: { timer, entries (map of convId → meta|null) }
 */
const pendingIndexWrites = new Map<string, {
  timer: ReturnType<typeof setTimeout>
  spaceId: string
  entries: Map<string, ConversationMeta | null>
}>()

/**
 * Schedule a debounced index update. Multiple calls within INDEX_DEBOUNCE_MS
 * are coalesced into a single disk write.
 */
function debouncedUpdateIndexEntry(
  conversationsDir: string,
  spaceId: string,
  conversationId: string,
  meta: ConversationMeta | null
): void {
  let pending = pendingIndexWrites.get(conversationsDir)
  if (pending) {
    // Merge into existing batch
    pending.entries.set(conversationId, meta)
    // Reset timer
    clearTimeout(pending.timer)
  } else {
    pending = {
      timer: null as unknown as ReturnType<typeof setTimeout>,
      spaceId,
      entries: new Map([[conversationId, meta]])
    }
    pendingIndexWrites.set(conversationsDir, pending)
  }

  pending.timer = setTimeout(() => {
    flushIndexWrites(conversationsDir)
  }, INDEX_DEBOUNCE_MS)
}

/**
 * Flush pending index writes for a directory immediately.
 */
function flushIndexWrites(conversationsDir: string): void {
  const pending = pendingIndexWrites.get(conversationsDir)
  if (!pending) return

  clearTimeout(pending.timer)
  pendingIndexWrites.delete(conversationsDir)
  if (!pending.entries.size) return

  if (!hasSpace(pending.spaceId)) {
    console.warn(`[Conversation] Pending index writes discarded for an unregistered space: space=${pending.spaceId}, entries=${pending.entries.size}`)
    return
  }

  // Read current index once
  const index = readIndex(conversationsDir)
  if (!index) {
    rebuildIndexAsync(conversationsDir, pending.spaceId)
    return
  }

  // Apply all pending entries
  for (const [conversationId, meta] of pending.entries) {
    const existingIndex = index.conversations.findIndex(c => c.id === conversationId)

    if (meta === null) {
      if (existingIndex !== -1) {
        index.conversations.splice(existingIndex, 1)
      }
    } else if (existingIndex !== -1) {
      index.conversations[existingIndex] = meta
    } else {
      index.conversations.unshift(meta)
    }
  }

  index.conversations.sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime())
  writeIndex(conversationsDir, index.conversations)
}

/**
 * Flush all pending index writes across all directories. Call on app quit.
 */
export function flushAllPendingIndexWrites(): void {
  for (const conversationsDir of pendingIndexWrites.keys()) {
    flushIndexWrites(conversationsDir)
  }
}

// ============================================================================
// Atomic File Operations
// ============================================================================

/**
 * Write file atomically: write to .tmp first, then rename.
 * rename() on the same filesystem is atomic on POSIX and near-atomic on Windows.
 */
function atomicWriteFileSync(filePath: string, data: string): void {
  const tmpPath = filePath + '.tmp'
  writeFileSync(tmpPath, data)
  renameSync(tmpPath, filePath)
}

// ============================================================================
// Migration: v1 (inline thoughts) -> v2 (separated thoughts)
// ============================================================================

/**
 * Migrate a single conversation from v1 to v2 format.
 * - Extracts thoughts from messages into a separate .thoughts.json file
 * - Replaces inline thoughts with null and adds thoughtsSummary
 * - Sets version to 2
 *
 * Safety:
 * - Idempotent: safe to run multiple times
 * - Writes thoughts file FIRST, then updates main file
 * - If crash between the two writes, next read detects v1 and re-migrates
 */
function migrateConversationV1toV2(conversationsDir: string, conversation: Conversation): void {
  const mainPath = join(conversationsDir, `${conversation.id}.json`)
  const thoughtsPath = join(conversationsDir, `${conversation.id}.thoughts.json`)

  // Step 1: Extract thoughts from all messages
  const thoughtsData: Record<string, Thought[]> = {}
  let hasAnyThoughts = false

  for (const message of conversation.messages) {
    if (Array.isArray(message.thoughts) && message.thoughts.length > 0) {
      thoughtsData[message.id] = message.thoughts
      message.thoughtsSummary = summarizeThoughts(message.thoughts)
      message.thoughts = null
      hasAnyThoughts = true
    }
  }

  // Step 2: Write thoughts file first (if there are thoughts)
  if (hasAnyThoughts) {
    const thoughtsFile: ThoughtsFile = {
      version: 1,
      conversationId: conversation.id,
      messages: thoughtsData
    }
    atomicWriteFileSync(thoughtsPath, JSON.stringify(thoughtsFile))
    console.log(`[Conversation] Migration: wrote thoughts file for ${conversation.id} (${Object.keys(thoughtsData).length} messages)`)
  }

  // Step 3: Update main file with version marker
  conversation.version = CONVERSATION_FORMAT_VERSION
  atomicWriteFileSync(mainPath, JSON.stringify(conversation, null, 2))
  console.log(`[Conversation] Migration: updated main file for ${conversation.id} to v2`)
}

// ============================================================================
// Index Management Functions
// ============================================================================

function getIndexPath(conversationsDir: string): string {
  return join(conversationsDir, 'index.json')
}

function readIndex(conversationsDir: string): ConversationIndex | null {
  const indexPath = getIndexPath(conversationsDir)

  if (!existsSync(indexPath)) {
    return null
  }

  try {
    const content = readFileSync(indexPath, 'utf-8')
    const index: ConversationIndex = JSON.parse(content)

    if (index.version !== INDEX_VERSION || !Array.isArray(index.conversations) || index.conversations.some(meta => typeof meta?.id !== 'string')) {
      console.warn(`[Conversation] Invalid index or version (${index.version} vs ${INDEX_VERSION}), will rebuild`)
      return null
    }

    return index
  } catch (error) {
    console.error('[Conversation] Failed to read index:', error)
    return null
  }
}

function writeIndex(conversationsDir: string, conversations: ConversationMeta[]): boolean {
  const indexPath = getIndexPath(conversationsDir)

  const index: ConversationIndex = {
    version: INDEX_VERSION,
    updatedAt: new Date().toISOString(),
    conversations
  }

  try {
    atomicWriteFileSync(indexPath, JSON.stringify(index, null, 2))
    return true
  } catch (error) {
    console.error('[Conversation] Failed to write index; discarding stale projection:', error)
    try {
      rmSync(indexPath, { force: true })
    } catch (discardError) {
      console.error('[Conversation] Failed to invalidate stale index:', discardError)
    }
    return false
  }
}

function toMeta(conversation: Conversation): ConversationMeta {
  const preview = previewFromMessages(conversation.messages)

  const meta: ConversationMeta = {
    id: conversation.id,
    spaceId: conversation.spaceId,
    title: conversation.title,
    createdAt: conversation.createdAt,
    updatedAt: conversation.updatedAt,
    messageCount: conversation.messages.length,
    preview
  }

  if (conversation.starred) {
    meta.starred = true
  }

  if (conversation.engineId) {
    meta.engineId = conversation.engineId
  }
  if (conversation.engineRoutingVersion === 1) meta.engineRoutingVersion = 1
  if (conversation.engineBinding) meta.engineBinding = conversation.engineBinding
  if (conversation.engineOverride) meta.engineOverride = conversation.engineOverride

  if (conversation.titleCustomized) {
    meta.titleCustomized = true
  }

  if (conversation.ephemeral) {
    meta.ephemeral = true
  }

  return meta
}

type StarListener = (spaceId: string, conversationId: string, starred: boolean, updatedAt: string) => void
const starListeners = new Set<StarListener>()

/** Committed changes only, including those made through generic updates. */
export function onConversationStarChanged(listener: StarListener): () => void {
  starListeners.add(listener)
  return () => starListeners.delete(listener)
}

export function toggleStarConversation(
  spaceId: string,
  conversationId: string,
  starred: boolean
): ConversationMeta | null {
  const conversation = updateConversation(spaceId, conversationId, { starred })
  return conversation ? toMeta(conversation) : null
}

/**
 * Check if a filename is a conversation main file (not thoughts, not index, not tmp).
 */
function isConversationFile(filename: string): boolean {
  return filename.endsWith('.json')
    && filename !== 'index.json'
    && !filename.endsWith('.thoughts.json')
    && !filename.endsWith('.tmp')
}

function fullScanConversations(conversationsDir: string, spaceId: string): ConversationMeta[] {
  console.log(`[Conversation] Full scan started for ${conversationsDir}`)
  const metas: ConversationMeta[] = []

  if (!existsSync(conversationsDir)) {
    return metas
  }

  const files = readdirSync(conversationsDir).filter(isConversationFile)

  for (const file of files) {
    try {
      const content = readFileSync(join(conversationsDir, file), 'utf-8')
      const conversation: Conversation = JSON.parse(content)
      metas.push(toMeta(conversation))
    } catch (error) {
      console.error(`[Conversation] Failed to read conversation ${file}:`, error)
    }
  }

  metas.sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime())

  console.log(`[Conversation] Full scan completed: ${metas.length} conversations`)
  return metas
}

const scheduledRebuilds = new Set<string>()
const indexRebuiltListeners = new Set<(spaceId: string) => void>()

export function onConversationIndexRebuilt(listener: (spaceId: string) => void): () => void {
  indexRebuiltListeners.add(listener)
  return () => indexRebuiltListeners.delete(listener)
}

function saveRebuiltIndex(conversationsDir: string, spaceId: string, metas: ConversationMeta[]): boolean {
  if (!writeIndex(conversationsDir, metas)) return false
  for (const listener of indexRebuiltListeners) {
    try { listener(spaceId) }
    catch (error) { console.warn('[Conversation] Index rebuild observer failed', { spaceId, error }) }
  }
  return true
}

function rebuildIndexAsync(conversationsDir: string, spaceId: string): void {
  if (scheduledRebuilds.has(conversationsDir)) return
  scheduledRebuilds.add(conversationsDir)
  setImmediate(() => {
    scheduledRebuilds.delete(conversationsDir)
    if (!hasSpace(spaceId)) {
      console.warn(`[Conversation] Index rebuild discarded for an unregistered space: space=${spaceId}`)
      return
    }
    try {
      const metas = fullScanConversations(conversationsDir, spaceId)
      if (saveRebuiltIndex(conversationsDir, spaceId, metas)) {
        const pending = pendingIndexWrites.get(conversationsDir)
        if (pending) {
          clearTimeout(pending.timer)
          pendingIndexWrites.delete(conversationsDir)
        }
      }
    } catch (error) {
      console.error('[Conversation] Failed to rebuild index:', error)
    }
  })
}

function updateIndexEntry(
  conversationsDir: string,
  spaceId: string,
  conversationId: string,
  meta: ConversationMeta | null
): void {
  const index = readIndex(conversationsDir)

  if (!index) {
    debouncedUpdateIndexEntry(conversationsDir, spaceId, conversationId, meta)
    rebuildIndexAsync(conversationsDir, spaceId)
    return
  }

  const existingIndex = index.conversations.findIndex(c => c.id === conversationId)

  if (meta === null) {
    if (existingIndex !== -1) {
      index.conversations.splice(existingIndex, 1)
    }
  } else if (existingIndex !== -1) {
    index.conversations[existingIndex] = meta
  } else {
    index.conversations.unshift(meta)
  }

  index.conversations.sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime())

  if (writeIndex(conversationsDir, index.conversations)) {
    pendingIndexWrites.get(conversationsDir)?.entries.delete(conversationId)
  } else {
    debouncedUpdateIndexEntry(conversationsDir, spaceId, conversationId, meta)
    rebuildIndexAsync(conversationsDir, spaceId)
  }
}

// ============================================================================
// Core Functions
// ============================================================================

function getConversationsDir(spaceId: string): string {
  const space = getSpace(spaceId)

  if (!space) {
    const error = `Space not found: ${spaceId}`
    console.error(`[Conversation] ERROR: ${error}`)
    throw new Error(error)
  }

  return conversationsDirOf(space)
}

function conversationsDirOf(space: { path: string; isTemp?: boolean }): string {
  return space.isTemp
    ? join(space.path, 'conversations')
    : join(space.path, '.halo', 'conversations')
}

// The index is newest first. Never rebuild it or load a transcript just to decorate a list.
async function recentIndexEntries(dir: string): Promise<ConversationMeta[]> {
  const file = await open(getIndexPath(dir), 'r')
  try {
    const limit = 128 * 1024
    const buffer = Buffer.allocUnsafe(limit + 1)
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0)
    let text = buffer.toString('utf8', 0, bytesRead)
    if (bytesRead > limit) {
      // writeIndex uses two-space indentation. Keep only complete metadata objects.
      const separator = '\n    },'
      const end = text.lastIndexOf(separator)
      if (end < 0) return []
      text = text.slice(0, end + separator.length - 1) + ']}'
    }
    const index: ConversationIndex = JSON.parse(text)
    return index.version === INDEX_VERSION && Array.isArray(index.conversations) ? index.conversations : []
  } finally { await file.close() }
}

async function recentMessageWindow(path: string, spaceId: string, id: string) {
  const windowOf = (messages: Message[], truncated = false) => ({ messages: messages.slice(-128), truncated: truncated || messages.length > 128 })
  const cached = conversationCache.get(JSON.stringify([spaceId, id]))
  if (cached?.filePath === path) return windowOf(cached.conversation.messages)
  const file = await open(path, 'r')
  try {
    const stat = await file.stat()
    if (!stat.isFile()) return windowOf([])
    const size = Math.min(stat.size, 128 * 1024)
    const buffer = Buffer.allocUnsafe(size)
    const { bytesRead } = await file.read(buffer, 0, size, stat.size - size)
    if (bytesRead !== size) return windowOf([])
    const text = buffer.toString('utf8')
    if (stat.size === size) {
      const record: Conversation = JSON.parse(text)
      return windowOf(record.id === id && record.spaceId === spaceId && !record.ephemeral && Array.isArray(record.messages) ? record.messages : [])
    }
    // The two-space writer puts complete message objects at depth two. Never parse a cut-off message.
    const end = text.indexOf('\n  ]')
    const start = text.indexOf('\n    {')
    if (start < 0 || end < start) return windowOf([])
    return windowOf(JSON.parse(`[${text.slice(start, end)}]`), true)
  } finally { await file.close() }
}

export async function getConversationTitles(spaceId: string, ids: readonly string[]): Promise<Map<string, string>> {
  return (await getConversationLabels(spaceId, ids.map(conversationId => ({ conversationId })))).titles
}

type ConversationLabelRequest = { conversationId: string; replyId?: string; acceptedAt?: number; requirePersonalSource?: boolean }

export async function getConversationLabels(spaceId: string, requests: readonly ConversationLabelRequest[]) {
  const titles = new Map<string, string>()
  const previews = new Map<string, string>()
  const deleted = new Set<string>()
  const space = getRegisteredSpaceLocation(spaceId)
  if (!space) return { titles, previews, deleted }
  const dir = conversationsDirOf(space)
  const wanted = new Map<string, Map<string, ConversationLabelRequest>>()
  for (const request of requests) {
    const { conversationId: id, replyId } = request
    if (!/^[\w-]{1,128}$/.test(id) || id === 'index') continue
    const replies = wanted.get(id) ?? new Map<string, ConversationLabelRequest>()
    if (replyId) replies.set(replyId, request)
    wanted.set(id, replies)
  }
  const indexed = new Map<string, ConversationMeta>()
  const current = (id: string) => {
    const entries = pendingIndexWrites.get(dir)?.entries
    if (entries?.has(id)) return entries.get(id)
    return conversationCache.get(JSON.stringify([spaceId, id]))?.conversation ?? indexed.get(id)
  }
  if ([...wanted.keys()].some(id => current(id) === undefined)) {
    try {
      for (const meta of await recentIndexEntries(dir)) {
        if (wanted.has(meta?.id)) indexed.set(meta.id, meta)
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT') console.warn('[Conversation] Title index unavailable', { spaceId, code: code ?? 'INVALID_INDEX' })
    }
  }
  const missing = new Set<string>()
  await Promise.all([...wanted].map(async ([id, replies]) => {
    try {
      const path = join(dir, `${id}.json`)
      if (!(await lstat(path)).isFile()) return
      const meta = current(id)
      if (meta?.spaceId !== spaceId || meta.id !== id || meta.ephemeral || typeof meta.title !== 'string') return
      const title = meta.title.slice(0, 256).replace(/[\uD800-\uDBFF]$/, '').trim()
      if (title) titles.set(id, title)
      if (!replies.size) return
      const { messages, truncated } = await recentMessageWindow(path, spaceId, id)
      if (!current(id) || !(await lstat(path)).isFile()) { titles.delete(id); return }
      let lastReply: Message | undefined
      for (let i = 0; i < messages.length; i++) {
        const reply = messages[i]
        if (reply?.role !== 'assistant') continue
        const previousReply = lastReply
        lastReply = reply
        const request = replies.get(reply.id)
        const input = messages[i - 1]
        if (!request || input?.role !== 'user' || input.source) continue
        // Concurrent sends can both be saved before the first reply placeholder exists.
        const previous = messages[i - 2]
        if ((i === 1 && truncated) || (previous?.role === 'user' && !previous.source)) continue
        // A deferred turn may predate the preceding reply. The adjacent input then belongs to a later send.
        if (previousReply && request.acceptedAt != null && Date.parse(previousReply.timestamp) > request.acceptedAt) continue
        if (input.metadata?.fromClient === false || (request.requirePersonalSource && !input.metadata?.fromClient)) continue
        if (typeof input.content === 'string') previews.set(reply.id, input.content.slice(0, 256))
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT') { titles.delete(id); missing.add(id) }
      else console.warn('[Conversation] Could not read conversation labels', { spaceId, id, code: code ?? 'INVALID_RECORD' })
    }
  }))
  // A missing directory can mean an offline workspace, not a deleted conversation.
  if (missing.size) {
    try {
      if ((await lstat(dir)).isDirectory()) for (const id of missing) deleted.add(id)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT') console.warn('[Conversation] Could not verify conversation directory', { spaceId, code })
    }
  }
  if (!hasSpace(spaceId)) { titles.clear(); previews.clear(); deleted.clear() }
  return { titles, previews, deleted }
}

// Preserve index order for the unfiled prefix. A replaced file invalidates both projections.
const organizationIndexes = createStampedLru<{ spaceId: string; activity: Map<string, string>; pins: Set<string> }>({
  maxEntries: 4, maxWeight: 4 * 1024 * 1024
})

function isChatId(id: string): boolean {
  return typeof id === 'string' && !!id && !/[\\/\0]/.test(id) && !id.includes('..')
    && isConversationFile(`${id}.json`) && isSpaceConversationId(id)
}

function isListableChat(meta: ConversationMeta, spaceId: string): boolean {
  return meta.spaceId === spaceId && !meta.ephemeral && isChatId(meta.id)
}

/** Missing metadata is not deletion proof. Only the regular list/rebuild path scans transcripts. */
function organizationMetadata(spaceId: string) {
  const space = getSpace(spaceId)
  if (!space || space.isMissing) return undefined
  const dir = conversationsDirOf(space)
  const writes = pendingIndexWrites.get(dir)
  const pending = writes?.spaceId === spaceId ? writes.entries : undefined
  const index = organizationIndexes.get(getIndexPath(dir), () => {
    const stored = readIndex(dir)
    if (!stored) return null
    const activity = new Map<string, string>()
    const pins = new Set<string>()
    for (const meta of stored.conversations) {
      if (!isListableChat(meta, spaceId)) continue
      activity.set(meta.id, meta.updatedAt ?? '')
      if (meta.starred) pins.add(meta.id)
    }
    return { spaceId, activity, pins }
  })
  return { stored: index?.spaceId === spaceId ? index : undefined, pending }
}

/** Merge only the pending changes; the on-disk prefix stays lazy. */
export function getOrganizationChatIndex(spaceId: string) {
  const metadata = organizationMetadata(spaceId)
  if (!metadata) return undefined
  const { stored, pending } = metadata
  const pins = new Set(stored?.pins)
  let size = stored?.activity.size ?? 0
  const updates = new Map<string, string>()
  for (const [id, meta] of pending ?? []) {
    if (stored?.activity.has(id)) size--
    pins.delete(id)
    if (meta && isListableChat(meta, spaceId)) {
      size++
      updates.set(id, meta.updatedAt)
      if (meta.starred) pins.add(id)
    }
  }
  return {
    unresolved: !stored, size, pins, updates,
    activity: (id: string) => pending?.has(id) ? updates.get(id) : stored?.activity.get(id),
    *unchanged() {
      if (!stored) return
      for (const [id, updatedAt] of stored.activity) {
        if (!pending?.has(id)) yield [id, updatedAt] as const
      }
    }
  }
}

export function getOrganizationChats(spaceId: string, ids: string[]): Map<string, boolean> {
  const result = new Map<string, boolean>()
  if (!ids.length) return result
  const metadata = organizationMetadata(spaceId)
  if (!metadata) return result
  const { stored, pending } = metadata
  for (const id of ids) {
    const meta = pending?.get(id)
    if (meta !== undefined) {
      if (meta && isListableChat(meta, spaceId)) result.set(id, !!meta.starred)
    } else if (stored?.activity.has(id)) {
      result.set(id, stored.pins.has(id))
    }
  }
  return result
}

// List all conversations for a space (returns lightweight metadata)
export function listConversations(spaceId: string): ConversationMeta[] {
  const conversationsDir = getConversationsDir(spaceId)

  const index = readIndex(conversationsDir)
  if (index) {
    const pending = pendingIndexWrites.get(conversationsDir)
    if (!pending?.entries.size) return index.conversations.filter(meta => !meta.ephemeral)

    // Pending metadata is authoritative even while its disk write is coalesced.
    // Sort only changed entries, then merge with the already-ordered index.
    const positions = new Map(index.conversations.map((meta, position) => [meta.id, position]))
    const compare = (left: ConversationMeta, right: ConversationMeta) =>
      new Date(right.updatedAt).getTime() - new Date(left.updatedAt).getTime()
      || (positions.get(left.id) ?? -1) - (positions.get(right.id) ?? -1)
    const updates = [...pending.entries.values()]
      .filter((meta): meta is ConversationMeta => meta !== null && !meta.ephemeral)
      // Return-owned records must not let a caller mutate the delayed write.
      .map(meta => ({ ...meta }))
      .sort(compare)
    const result: ConversationMeta[] = []
    let next = 0
    for (const meta of index.conversations) {
      if (pending.entries.has(meta.id) || meta.ephemeral) continue
      while (next < updates.length && compare(updates[next], meta) < 0) result.push(updates[next++])
      result.push(meta)
    }
    return result.concat(updates.slice(next))
  }

  const metas = fullScanConversations(conversationsDir, spaceId)

  if (metas.length > 0) {
    saveRebuiltIndex(conversationsDir, spaceId, metas)
  }

  return metas.filter(meta => !meta.ephemeral)
}

/**
 * Delete the ephemeral conversations a previous run left behind (Halo quit
 * before the view using one let go of it). Only those created before
 * `createdBefore` go — later ones belong to this run and may be in use. Reads
 * each space's index only; a space without one is left for a later start.
 */
export function deleteEphemeralConversations(createdBefore: number): number {
  let deleted = 0
  for (const space of [getHaloSpace(), ...listSpaces()]) {
    const index = readIndex(conversationsDirOf(space))
    if (!index) continue
    for (const meta of index.conversations) {
      if (!meta.ephemeral || !(Date.parse(meta.createdAt) < createdBefore)) continue
      try {
        if (deleteConversation(space.id, meta.id)) deleted++
      } catch (error) {
        console.error(`[Conversation] Failed to delete ephemeral conversation ${meta.id}:`, error)
      }
    }
  }
  if (deleted > 0) console.log(`[Conversation] Deleted ${deleted} ephemeral conversation(s) left by an earlier run`)
  return deleted
}

/**
 * Create a new conversation (always v2 format).
 *
 * @param reasoningEffort Level it starts at (the composer passes its last-used
 *        pick). Taken at creation so the warm-up that follows spawns the
 *        session at this level; anything that is not a ladder level is dropped.
 * @param options.keepTitle The given title stays: the first message does not
 *        replace it.
 * @param options.ephemeral See `ConversationMeta.ephemeral`.
 * @param options.excludedToolsets Toolsets kept out of every session of this
 *        conversation, even context-managed ones. See `Conversation.excludedToolsets`.
 */
export function createConversation(
  spaceId: string,
  title?: string,
  reasoningEffort?: unknown,
  options?: {
    keepTitle?: boolean
    ephemeral?: boolean
    engineId?: ConversationMeta['engineId']
    excludedToolsets?: readonly string[]
  }
): Conversation {
  const id = uuidv4()
  const now = new Date().toISOString()

  const engineId = options?.engineId ?? 'halo'
  // Stamp the active global model selection so a new conversation inherits the
  // last-used source + model (Cursor-style). Left undefined when no source is
  // configured — the credential resolver falls back to the global selection.
  let modelSourceId: string | undefined
  let modelId: string | undefined
  // Stamp the global last-used toolset selection so a new conversation inherits
  // the previous window's enabled toolsets (mirrors the model pin above). Unknown
  // or unavailable ids are ignored at use time (toolsets/registry availability
  // gate), so no filtering here. Until the user toggles anything the shared
  // defaults apply; after that config.lastToolsets is authoritative — including
  // an empty set (all off).
  let toolsets: string[] = [...DEFAULT_TOOLSETS]
  // KB ids to preload: the space's bound KBs plus the global default, snapshotted
  // once at creation so the conversation owns its knowledge set (space rebinds
  // affect only later conversations; the user can add/remove per conversation).
  let knowledgeBaseIds: string[] = []
  try {
    const cfg = getConfig()
    const aiSources = cfg?.aiSources
    // The group the user chose last starts the conversation, unless the engine cannot use one.
    const group = aiSources?.version === 2 && aiSources.currentGroupId && engineId !== 'codex'
      ? aiSources.groups?.find(g => g.id === aiSources.currentGroupId)
      : undefined
    if (aiSources?.version === 2 && aiSources.currentGroupId && engineId === 'codex') {
      console.log('[Conversation] New conversation does not start on the chosen group: the Codex engine cannot use one')
    }
    if (group) {
      modelSourceId = group.id
      modelId = GROUP_MODEL_ID
    } else if (aiSources?.version === 2 && aiSources.currentId) {
      const currentSource = aiSources.sources.find(s => s.id === aiSources.currentId)
      if (currentSource) {
        modelSourceId = currentSource.id
        modelId = currentSource.model
      }
    }

    if (Array.isArray(cfg?.lastToolsets)) {
      toolsets = cfg.lastToolsets
    }
  } catch {
    // getConfig() may throw if config service hasn't initialized — fall
    // back to the documented defaults.
  }
  try {
    knowledgeBaseIds = getSeedKBIds(spaceId)
  } catch (e) {
    console.error(`[Conversation] Failed to resolve seed knowledge bases for ${spaceId}:`, e)
  }

  const conversation: Conversation = {
    id,
    spaceId,
    title: title || generateTitle(),
    createdAt: now,
    updatedAt: now,
    messageCount: 0,
    messages: [],
    version: CONVERSATION_FORMAT_VERSION,
    engineId,
    engineRoutingVersion: 1,
    // Only persist the pin when a source is configured; conditional spread keeps
    // undefined keys out of the JSON so legacy detection stays clean.
    ...(modelSourceId ? { modelSourceId, modelId } : {}),
    // Only persist toolsets when the last-used set is non-empty, so an empty
    // seed leaves the field unset (hydrates to an empty open-set).
    ...(toolsets.length > 0 ? { toolsets: [...toolsets] } : {}),
    ...(options?.excludedToolsets && options.excludedToolsets.length > 0
      ? { excludedToolsets: [...options.excludedToolsets] }
      : {}),
    // Only persist knowledge bases when the space/default seed is non-empty.
    ...(knowledgeBaseIds.length > 0 ? { knowledgeBaseIds: [...knowledgeBaseIds] } : {}),
    ...(isReasoningEffortLevel(reasoningEffort) ? { reasoningEffort } : {}),
    ...(title && options?.keepTitle ? { titleCustomized: true } : {}),
    ...(options?.ephemeral ? { ephemeral: true } : {}),
  }

  const conversationsDir = getConversationsDir(spaceId)

  if (!existsSync(conversationsDir)) {
    mkdirSync(conversationsDir, { recursive: true })
  }

  const filePath = join(conversationsDir, `${id}.json`)
  cachedWrite(id, conversation, filePath, conversationsDir, spaceId)

  updateIndexEntry(conversationsDir, spaceId, id, toMeta(conversation))

  // Update space activity timestamp for home page sorting
  if (!conversation.ephemeral) touchSpaceActivity(spaceId)

  return conversation
}

/**
 * Get a specific conversation.
 * - Served from cache if available, otherwise reads from disk and caches.
 * - Detects format version and triggers lazy migration if needed.
 * - v2 format: thoughts are NOT included (they're in the separate file).
 *   Messages with thoughts have thoughts=null and thoughtsSummary set.
 */
export function getConversation(spaceId: string, conversationId: string): Conversation | null {
  const result = cachedRead(spaceId, conversationId)
  return result ? result.conversation : null
}

/**
 * Whether a conversation is known to no longer exist: its space is gone, or
 * the space's conversation folder is there without its file. A folder that
 * cannot be seen (a space on an unmounted drive) proves nothing, so false.
 */
export function isConversationGone(spaceId: string, conversationId: string): boolean {
  if (!isSpaceConversationId(conversationId)) return false
  if (conversationId.includes('..')) return true
  const space = getSpace(spaceId)
  if (!space) return true
  const conversationsDir = conversationsDirOf(space)
  if (!existsSync(conversationsDir)) return false
  try {
    statSync(join(conversationsDir, `${conversationId}.json`))
    return false
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return existsSync(conversationsDir)
    console.warn(`[Conversation] Cannot check deletion: space=${spaceId}, conversation=${conversationId}; task state retained`, error)
    return false
  }
}

/**
 * A conversation whose messages start at `fromMessageId` (inclusive), for a
 * reader that already holds the earlier ones — a finished turn then transfers
 * its own messages, not the whole history. `messagesFrom` marks a cut list;
 * when the id is unknown the whole conversation is returned without it.
 */
export function getConversationFrom(
  spaceId: string,
  conversationId: string,
  fromMessageId: string
): (Conversation & { messagesFrom?: string }) | null {
  const conversation = getConversation(spaceId, conversationId)
  if (!conversation) return null
  const index = conversation.messages.findIndex(m => m.id === fromMessageId)
  if (index < 0) return conversation
  return { ...conversation, messages: conversation.messages.slice(index), messagesFrom: fromMessageId }
}

const IMAGE_EXTENSIONS: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
}

function imageFilesDir(conversationsDir: string, conversationId: string): string {
  return join(conversationsDir, `${conversationId}.images`)
}

/** The folder beside a conversation that holds its saved images; removed with the conversation. */
export function getConversationImagesDir(spaceId: string, conversationId: string): string {
  if (conversationId.includes('..') || /[\\/]/.test(conversationId)) throw new Error('Invalid conversation id')
  return imageFilesDir(getConversationsDir(spaceId), conversationId)
}

/**
 * The conversation as the desktop renderer receives it: each inline base64
 * image is written once beside the conversation (`<id>.images/`) and sent as a
 * `halo-file://` URL with empty `data`, so the renderer holds a URL instead of
 * megabytes of base64. The stored JSON keeps the data — remote clients (no
 * `halo-file:`) and older builds read it. An image that cannot be written is
 * sent inline as before.
 */
export function withImageFiles<T extends Pick<Conversation, 'id' | 'messages'>>(spaceId: string, conversation: T): T {
  if (!conversation.messages.some(m => m.images?.some(image => image.data))) return conversation
  const dir = getConversationImagesDir(spaceId, conversation.id)
  let failed = false
  const messages = conversation.messages.map((message, messageIndex) => {
    if (!message.images?.some(image => image.data)) return message
    const images = message.images.map((image, imageIndex) => {
      if (!image.data || failed) return image
      const stem = `${message.id || messageIndex}-${image.id || imageIndex}`.replace(/[^\w-]/g, '_')
      const name = `${stem}.${IMAGE_EXTENSIONS[image.mediaType] ?? 'bin'}`
      const filePath = join(dir, name)
      try {
        if (!existsSync(filePath)) {
          mkdirSync(dir, { recursive: true })
          writeFileSync(filePath, Buffer.from(image.data, 'base64'))
        }
        return { ...image, data: '', url: toHaloFileUrl(filePath) }
      } catch (error) {
        failed = true
        console.error(`[Conversation] Could not write image file for ${conversation.id}; sending images inline:`, error)
        return image
      }
    })
    return { ...message, images }
  })
  return { ...conversation, messages }
}

// Update a conversation
export function updateConversation(
  spaceId: string,
  conversationId: string,
  updates: Partial<Conversation>
): Conversation | null {
  if ('engineBinding' in updates || 'sessionId' in updates || 'engineRoutingVersion' in updates || 'engineId' in updates) {
    console.warn(`[Conversation] Ignored engine-identity fields in a generic update: conversation=${conversationId}`)
    const { engineBinding: _binding, sessionId: _sessionId, engineRoutingVersion: _routingVersion, engineId: _origin, ...editable } = updates
    updates = editable
  }
  if ('starred' in updates && !isChatId(conversationId)) {
    console.warn('[Conversation] Pin refused for an invalid conversation ID', { spaceId })
    return null
  }
  if ('id' in updates || 'spaceId' in updates || 'ephemeral' in updates) {
    console.warn('[Conversation] Ignored identity fields in a generic update', { spaceId, conversationId })
    const { id: _id, spaceId: _space, ephemeral: _ephemeral, ...editable } = updates
    updates = editable
  }
  const result = cachedRead(spaceId, conversationId)
  if (!result) return null

  const { conversation, filePath, conversationsDir } = result

  if ('starred' in updates) {
    if (typeof updates.starred !== 'boolean') throw new TypeError('Expected a boolean starred value')
    if (conversation.id !== conversationId || !isListableChat(conversation, spaceId)) {
      console.warn('[Conversation] Pin refused for a non-listable chat', { spaceId, conversationId })
      return null
    }
    if (updates.starred === !!conversation.starred) {
      const { starred: _unchanged, ...rest } = updates
      if (!Object.keys(rest).length) return conversation
      updates = rest
    } else {
      updates = { ...updates, starred: updates.starred || undefined }
    }
  }

  // A thinking level must be a ladder level; anything else is dropped here so
  // it can never be stored.
  if ('reasoningEffort' in updates && updates.reasoningEffort !== undefined && !isReasoningEffortLevel(updates.reasoningEffort)) {
    const { reasoningEffort: _invalid, ...rest } = updates
    updates = rest
  }
  // Adjusting how hard a conversation thinks isn't activity on it, so it
  // doesn't move the conversation up the list.
  const levelOnly = Object.keys(updates).length === 1 && 'reasoningEffort' in updates

  // A title arriving through an update is a user rename — mark it so the
  // first-message auto-title in addMessage never clobbers it afterwards.
  const titleCustomized = 'title' in updates ? true : conversation.titleCustomized

  const updated: Conversation = {
    ...conversation,
    ...updates,
    ...(titleCustomized ? { titleCustomized } : {}),
    updatedAt: levelOnly ? conversation.updatedAt : new Date().toISOString()
  }

  const meta = toMeta(updated)
  cachedWrite(conversationId, updated, filePath, conversationsDir, spaceId)
  if ('starred' in updates) {
    updateIndexEntry(conversationsDir, spaceId, conversationId, meta)
    for (const listener of starListeners) {
      try { listener(spaceId, conversationId, !!updated.starred, updated.updatedAt) }
      catch (error) { console.warn('[Conversation] Star observer failed', { spaceId, conversationId, error }) }
    }
  } else {
    debouncedUpdateIndexEntry(conversationsDir, spaceId, conversationId, meta)
  }
  if (updated.title !== conversation.title) {
    for (const listener of titleListeners) {
      try { listener(spaceId, conversationId, updated.title) }
      catch (error) { console.warn('[Conversation] Title observer failed', { spaceId, conversationId, error }) }
    }
  }

  return updated
}

/**
 * Add a message to a conversation.
 * User messages never have thoughts, so only the main file is written.
 */
export function addMessage(spaceId: string, conversationId: string, message: Omit<Message, 'id' | 'timestamp'>): Message {
  const result = cachedRead(spaceId, conversationId)
  if (!result) {
    throw new Error('Conversation not found')
  }

  const { conversation, filePath, conversationsDir } = result

  const newMessage: Message = {
    ...message,
    id: uuidv4(),
    timestamp: new Date().toISOString()
  }

  conversation.messages.push(newMessage)
  conversation.updatedAt = new Date().toISOString()
  conversation.messageCount = conversation.messages.length

  // Auto-update title from first user message, unless the user already named
  // this conversation — their name wins even if it predates the first message.
  if (
    conversation.messages.length === 1 &&
    message.role === 'user' &&
    !conversation.titleCustomized
  ) {
    conversation.title = titleFromFirstMessage(message.content, message.metadata?.references) ?? conversation.title
  }

  // Ensure version is set for new writes
  if (!conversation.version) {
    conversation.version = CONVERSATION_FORMAT_VERSION
  }

  cachedWrite(conversationId, conversation, filePath, conversationsDir, spaceId)
  debouncedUpdateIndexEntry(conversationsDir, spaceId, conversationId, toMeta(conversation))

  // Update space activity timestamp (throttled — safe to call per message)
  if (!conversation.ephemeral) touchSpaceActivity(spaceId)

  return newMessage
}

/**
 * Patch one message by id — re-reads the current cached/on-disk state before
 * touching it, and mutates only that one entry rather than replacing the
 * whole `messages` array.
 *
 * This is NOT interchangeable with "read the conversation, splice a new
 * array, write it back": that shape takes a SNAPSHOT of `messages`, and if
 * another writer (e.g. the session consumer appending its own assistant
 * placeholder via `addMessage` while a turn is running) writes in between the
 * snapshot and the write-back, the snapshot's write silently reverts that
 * other writer's entry — a real data loss, not a cosmetic race. Keying on the
 * id and mutating the array `cachedRead` hands back (the same object every
 * writer shares in-cache, per `cachedRead`'s cache-hit path) means this only
 * ever touches its own entry, however many other entries were added around it.
 */
export function updateMessageById(
  spaceId: string,
  conversationId: string,
  messageId: string,
  patch: Partial<Omit<Message, 'id'>>
): Message | null {
  const result = cachedRead(spaceId, conversationId)
  if (!result) return null

  const { conversation, filePath, conversationsDir } = result
  const index = conversation.messages.findIndex((m) => m.id === messageId)
  if (index === -1) return null

  conversation.messages[index] = { ...conversation.messages[index], ...patch }
  conversation.updatedAt = new Date().toISOString()

  cachedWrite(conversationId, conversation, filePath, conversationsDir, spaceId)
  debouncedUpdateIndexEntry(conversationsDir, spaceId, conversationId, toMeta(conversation))

  return conversation.messages[index]
}

/**
 * Update the last message (for streaming completion and saving thoughts).
 *
 * If updates include thoughts:
 * 1. Compute thoughtsSummary and store in main file
 * 2. Write thoughts to separate .thoughts.json file
 * 3. Set thoughts=null in main file
 *
 * This keeps the main file small (~90KB) while thoughts (~3.5MB) are separate.
 */
export function updateLastMessage(
  spaceId: string,
  conversationId: string,
  updates: Partial<Message>
): Message | null {
  const result = cachedRead(spaceId, conversationId)
  if (!result) return null

  const { conversation, filePath, conversationsDir } = result

  if (conversation.messages.length === 0) {
    return null
  }

  // Find the last assistant message (may not be the absolute last message
  // when mid-turn injection added a user message after it)
  let lastMessage: Message | null = null
  for (let i = conversation.messages.length - 1; i >= 0; i--) {
    if (conversation.messages[i].role === 'assistant') {
      lastMessage = conversation.messages[i]
      break
    }
  }

  if (!lastMessage) {
    return null
  }

  // Extract thoughts from updates for separate storage
  const thoughtsToStore = Array.isArray(updates.thoughts) && updates.thoughts.length > 0
    ? updates.thoughts
    : null

  // Apply updates to the message (except thoughts, handled separately)
  const { thoughts: _thoughts, ...otherUpdates } = updates
  Object.assign(lastMessage, otherUpdates)

  // Handle thoughts separation
  if (thoughtsToStore) {
    // Compute summary for the main file
    lastMessage.thoughtsSummary = summarizeThoughts(thoughtsToStore)
    lastMessage.thoughts = null  // Marker: thoughts exist but stored separately

    // Write thoughts file first (crash safety: if this succeeds but main fails,
    // next migration will re-extract from the still-inline thoughts)
    const thoughtsPath = join(conversationsDir, `${conversationId}.thoughts.json`)

    // Read existing thoughts file to merge (may have thoughts from previous messages)
    let thoughtsFile: ThoughtsFile
    try {
      if (existsSync(thoughtsPath)) {
        thoughtsFile = JSON.parse(readFileSync(thoughtsPath, 'utf-8'))
      } else {
        thoughtsFile = { version: 1, conversationId, messages: {} }
      }
    } catch {
      thoughtsFile = { version: 1, conversationId, messages: {} }
    }

    thoughtsFile.messages[lastMessage.id] = thoughtsToStore
    atomicWriteFileSync(thoughtsPath, JSON.stringify(thoughtsFile))
  }

  // Ensure version is set
  if (!conversation.version) {
    conversation.version = CONVERSATION_FORMAT_VERSION
  }

  conversation.updatedAt = new Date().toISOString()

  cachedWrite(conversationId, conversation, filePath, conversationsDir, spaceId)
  debouncedUpdateIndexEntry(conversationsDir, spaceId, conversationId, toMeta(conversation))

  return lastMessage
}

/** What `removeEmptyReplyPlaceholder` did: removed the placeholder, or why it stayed. */
export type ReplyPlaceholderOutcome =
  | 'removed'
  | 'conversation-gone'
  /** Messages came after it — typically ones injected while the turn ran, which are shown on the reply before them. */
  | 'followed-by-messages'
  | 'not-empty'

/**
 * Remove the reply placeholder of a turn that produced nothing: the
 * conversation's last message, only while it is still an empty assistant
 * message.
 */
export function removeEmptyReplyPlaceholder(spaceId: string, conversationId: string): ReplyPlaceholderOutcome {
  const result = cachedRead(spaceId, conversationId)
  if (!result) return 'conversation-gone'

  const { conversation, filePath, conversationsDir } = result
  const last = conversation.messages[conversation.messages.length - 1]
  if (!last) return 'not-empty'
  if (last.role !== 'assistant') return 'followed-by-messages'
  if (last.content || last.error || last.thoughtsSummary || last.thoughts?.length || last.images?.length) return 'not-empty'

  conversation.messages.pop()
  conversation.messageCount = conversation.messages.length

  cachedWrite(conversationId, conversation, filePath, conversationsDir, spaceId)
  debouncedUpdateIndexEntry(conversationsDir, spaceId, conversationId, toMeta(conversation))
  return 'removed'
}

/**
 * Get thoughts for a specific message (lazy loading from .thoughts.json).
 * Returns the thoughts array, or empty array if not found.
 */
export function getMessageThoughts(
  spaceId: string,
  conversationId: string,
  messageId: string
): Thought[] {
  const conversationsDir = getConversationsDir(spaceId)
  const thoughtsPath = join(conversationsDir, `${conversationId}.thoughts.json`)

  if (!existsSync(thoughtsPath)) {
    console.log(`[Conversation] No thoughts file for ${conversationId}, returning empty`)
    return []
  }

  try {
    const thoughtsFile: ThoughtsFile = JSON.parse(readFileSync(thoughtsPath, 'utf-8'))
    const thoughts = thoughtsFile.messages[messageId] || []
    console.log(`[Conversation] Loaded ${thoughts.length} thoughts for ${conversationId}/${messageId}`)
    return thoughts
  } catch (error) {
    console.error(`[Conversation] Failed to read thoughts for ${conversationId}/${messageId}:`, error)
    return []
  }
}

/**
 * Observers of conversation deletion. Registered from bootstrap (dependency
 * inversion — upper tiers own resources keyed by a conversation, e.g. the
 * team collaboration a space conversation coordinates, and must release them
 * when it goes). Notified after the files are gone; failures are logged and
 * never break the deletion.
 */
type ConversationDeletedListener = (spaceId: string, conversationId: string) => void
const conversationDeletedListeners = new Set<ConversationDeletedListener>()

export function onConversationDeleted(listener: ConversationDeletedListener): () => void {
  conversationDeletedListeners.add(listener)
  return () => conversationDeletedListeners.delete(listener)
}

/**
 * Delete a conversation and its associated thoughts file.
 */
export function deleteConversation(spaceId: string, conversationId: string): boolean {
  if (!isChatId(conversationId)) {
    console.warn('[Conversation] Delete refused for an invalid conversation ID', { spaceId })
    return false
  }

  const conversationsDir = getConversationsDir(spaceId)
  const filePath = join(conversationsDir, `${conversationId}.json`)

  if (existsSync(filePath)) {
    // Evict from cache before deleting
    cacheEvict(spaceId, conversationId)

    rmSync(filePath)

    // Also delete thoughts file if it exists
    const thoughtsPath = join(conversationsDir, `${conversationId}.thoughts.json`)
    if (existsSync(thoughtsPath)) {
      try {
        rmSync(thoughtsPath)
      } catch (error) {
        console.error(`[Conversation] Failed to delete thoughts file for ${conversationId}:`, error)
      }
    }

    // Clean up any leftover tmp files
    const tmpMain = filePath + '.tmp'
    const tmpThoughts = thoughtsPath + '.tmp'
    if (existsSync(tmpMain)) try { rmSync(tmpMain) } catch { /* ignore */ }
    if (existsSync(tmpThoughts)) try { rmSync(tmpThoughts) } catch { /* ignore */ }

    const imagesDir = imageFilesDir(conversationsDir, conversationId)
    if (existsSync(imagesDir)) {
      try {
        rmSync(imagesDir, { recursive: true, force: true })
      } catch (error) {
        console.error(`[Conversation] Failed to delete image files for ${conversationId}:`, error)
      }
    }

    updateIndexEntry(conversationsDir, spaceId, conversationId, null)

    for (const listener of conversationDeletedListeners) {
      try {
        listener(spaceId, conversationId)
      } catch (error) {
        console.error(`[Conversation] deletion listener failed for ${conversationId}:`, error)
      }
    }

    return true
  }

  return false
}

/** The binding snapshot is captured before session preparation, not immediately before commit. */
export function getConversationEngineState(spaceId: string, conversationId: string): EngineSessionState | null {
  const result = cachedRead(spaceId, conversationId)
  if (!result) return null
  return conversationEngineState(result.conversation)
}

function conversationEngineState(conversation: Conversation): EngineSessionState {
  if (conversation.engineBinding !== undefined && !isEngineSessionBinding(conversation.engineBinding)) {
    console.warn(`[Conversation] Unsupported engine binding refused: conversation=${conversation.id}`)
    throw new Error('Unsupported conversation engine binding')
  }
  return {
    ...(conversation.sessionId ? { sessionId: conversation.sessionId } : {}),
    ...(conversation.engineBinding ? { binding: { ...conversation.engineBinding } } : {}),
  }
}

/** Atomically commits one prepared native session; a stale owner cannot replace its successor. */
export function saveConversationEngineBinding(spaceId: string, conversationId: string, binding: EngineSessionBinding, expected?: EngineSessionState): boolean {
  if (!isEngineSessionBinding(binding)) throw new TypeError('Invalid engine session binding')
  const result = cachedRead(spaceId, conversationId)
  if (!result) {
    console.warn(`[Conversation] Engine binding dropped for a missing conversation: conversation=${conversationId}`)
    return false
  }
  if (expected && !sameEngineSessionState(conversationEngineState(result.conversation), expected)) {
    console.warn(`[Conversation] Stale engine binding commit refused: conversation=${conversationId} engine=${binding.engineId}`)
    return false
  }
  if (sameEngineSessionState(conversationEngineState(result.conversation), { sessionId: binding.sessionId, binding })) return true
  const updated: Conversation = { ...result.conversation, sessionId: binding.sessionId, engineBinding: { ...binding } }
  try {
    atomicWriteFileSync(result.filePath, JSON.stringify(updated, null, 2))
  } catch (error) {
    console.error(`[Conversation] Engine binding could not be saved: conversation=${conversationId} engine=${binding.engineId}`, error)
    throw error
  }
  cachePut(conversationId, updated, result.filePath, result.conversationsDir, spaceId)
  debouncedUpdateIndexEntry(result.conversationsDir, spaceId, conversationId, toMeta(updated))
  return true
}

/** The readable conversation record; thoughts remain in the separate thoughts file. */
export function resolveConversationTranscriptPath(spaceId: string, conversationId: string): string | undefined {
  if (conversationId.includes('..')) return undefined
  const space = getSpace(spaceId)
  if (!space) return undefined
  const file = join(conversationsDirOf(space), `${conversationId}.json`)
  return existsSync(file) ? file : undefined
}

/** Reads the latest neutral records up to a captured boundary, excluding a newly appended input. */
export function readConversationHandoffHistory(
  spaceId: string, conversationId: string,
  options: { throughMessageId?: string; beforeMessageId?: string; limit?: number; maxBytes?: number; excludeMessageIds?: readonly string[] } = {},
): EngineHandoffHistory {
  const result = cachedRead(spaceId, conversationId)
  if (!result) {
    console.warn(`[Conversation] Handoff history unavailable: conversation=${conversationId}`)
    throw new Error('Conversation history is unavailable for the engine change')
  }
  const { conversation, filePath, conversationsDir } = result
  let end = conversation.messages.length
  const boundaryId = options.beforeMessageId ?? options.throughMessageId
  if (boundaryId) {
    const index = conversation.messages.findIndex(message => message.id === boundaryId)
    if (index < 0) {
      console.warn(`[Conversation] Handoff boundary no longer exists: conversation=${conversationId}`)
      throw new Error('Conversation history changed while preparing the engine change')
    }
    end = index + (options.beforeMessageId ? 0 : 1)
  }
  const limit = Math.max(1, Math.min(options.limit ?? 128, 256))
  const excluded = new Set(options.excludeMessageIds ?? [])
  let start = end
  const messages: Message[] = []
  while (start > 0 && messages.length < limit) {
    const message = conversation.messages[--start]
    if (!excluded.has(message.id)) messages.unshift({ ...message })
  }
  const thoughtsPath = join(conversationsDir, `${conversationId}.thoughts.json`)
  const completeRecordPaths = [filePath]
  let truncated = start > 0
  const needsThoughts = messages.some(message => message.thoughts === null)
  if (needsThoughts) {
    const maxBytes = Math.max(2048, Math.min(options.maxBytes ?? 4 * 1024 * 1024, 8 * 1024 * 1024))
    try {
      const size = statSync(thoughtsPath).size
      completeRecordPaths.push(thoughtsPath)
      if (size > maxBytes) {
        truncated = true
      } else {
        const stored: ThoughtsFile = JSON.parse(readFileSync(thoughtsPath, 'utf8'))
        if (!stored.messages || typeof stored.messages !== 'object') throw new Error('Invalid tool-result history')
        for (const message of messages) {
          if (message.thoughts === null) message.thoughts = stored.messages[message.id] ?? []
        }
      }
    } catch (error) {
      console.warn(`[Conversation] Cannot read handoff tool results: conversation=${conversationId}, code=${(error as NodeJS.ErrnoException).code ?? 'invalid-data'}`)
      throw new Error('Conversation tool history is unavailable for the engine change')
    }
  }
  for (const message of messages) {
    if (message.thoughts) message.thoughts = message.thoughts.filter(thought => thought.type === 'tool_use' || thought.type === 'tool_result')
  }
  return { messages, truncated, transcriptPath: filePath, completeRecordPaths, latestMessageId: messages.at(-1)?.id }
}


// Save session ID for a conversation
export function saveSessionId(spaceId: string, conversationId: string, sessionId: string, engineId?: ConversationMeta['engineId']): void {
  const result = cachedRead(spaceId, conversationId)
  if (!result) return

  const { conversation, filePath, conversationsDir } = result
  if (conversation.engineBinding && conversation.engineBinding.sessionId !== sessionId) {
    console.warn(`[Conversation] Legacy session-id write refused for an engine-bound conversation: conversation=${conversationId}`)
    return
  }
  const firstExecution = !conversation.sessionId && !conversation.messages.some(message => message.role === 'assistant')
  const originChanged = firstExecution && engineId && conversation.engineId !== engineId
  if (originChanged) conversation.engineId = engineId
  conversation.sessionId = sessionId
  if (originChanged) debouncedUpdateIndexEntry(conversationsDir, spaceId, conversationId, toMeta(conversation))
  cachedWrite(conversationId, conversation, filePath, conversationsDir, spaceId)
}

// Generate a default title
function generateTitle(): string {
  const now = new Date()
  const month = now.getMonth() + 1
  const day = now.getDate()
  const hour = now.getHours()
  const minute = now.getMinutes()

  return `Chat ${month}-${day} ${hour}:${minute.toString().padStart(2, '0')}`
}

/**
 * Browser Context - Core context manager for AI Browser
 *
 * The BrowserContext is the central manager for AI Browser operations.
 * It provides:
 * - Access to the active browser page's WebContents
 * - CDP command execution with automatic timeout protection
 * - Accessibility snapshot management
 * - Network and console monitoring
 * - Element interaction operations
 * - Emulation and performance tracing
 *
 * All AI Browser tools operate through this context.
 */

import * as path from 'path'
import * as fs from 'fs'
import { nativeImage, app } from 'electron'
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { browserViewManager } from '../browser-view.service'
import { retainsBrowserDebugger } from '../browser-compatibility'
import { browserHostManager, captureBrowserPage, MainHostAttachError, withBrowserFrames } from '../browser-host'
import { BROWSER_INPUT_METHODS, BrowserInputOperation, type BrowserInputCommandSender } from '../browser-input'
import type { BrowserPageOwner, BrowserViewState, DeviceMode } from '../browser-view.service'
import {
  createAccessibilitySnapshot,
  getElementBoundingBox,
  scrollIntoView,
  focusElement,
  PageCommandRejectedError,
  type SnapshotCommandSender
} from './snapshot'
import {
  registerWebContentsForDownload,
  unregisterWebContentsForDownload
} from './download-handler'
import { abandonCredentialRequestsForConversation, abandonCredentialRequestsForView } from './credential-broker'
import { emitBrowserActiveView, emitBrowserPageOpened, emitBrowserViewGone, emitBrowserConversationReleased, emitBrowserOperating } from './events'
import { CROSS_ORIGIN_FRAME_REFUSED, FOCUS_REFUSED, READ_FILLED_VALUE, SELECT_IF_FOCUSED } from './fill-check'
import { createActivityHold } from '../../../shared/ai-operating'
import type { AIBrowserLivePage, AIBrowserStopResult } from '../../../shared/types/ai-browser'
import { sanitizeFilename, resolveUniquePath } from '../../foundation/file-naming'
import { isEngineControlFileName } from '../../../shared/engine-control-files'
import type {
  BrowserContextInterface,
  AccessibilitySnapshot,
  AccessibilityNode,
  NetworkRequest,
  ConsoleMessage,
  DialogInfo,
  DownloadInfo,
  DownloadState,
  FieldReadBack
} from './types'

/**
 * Every tab opened by an automation, across all of them.
 *
 * Ownership has to be answerable from outside the owning context: the
 * interactive context must be able to tell "a tab the user opened" from "a tab
 * some digital human opened" without holding a reference to every agent alive.
 * Membership is added on track and removed on destroy, so the set tracks live
 * automation views only.
 */
const automationOwnedViewIds = new Set<string>()

/**
 * Every context currently alive: the user's singleton, one per conversation,
 * and every automation's.
 *
 * A tab can be closed by someone other than whoever is pointing at it — the
 * user closing a canvas tab, the tray "stop" button — and more than one context
 * may hold that pointer. Reconciling only the context the closer happens to
 * know about leaves the rest pointing at a dead page, which surfaces as a
 * navigation that fails instead of opening a fresh one.
 */
const liveContexts = new Set<BrowserContext>()
// Releasing a conversation transfers its open pages, not their workspace.
const releasedPageSpaces = new Map<string, string>()

/**
 * Pages a context with a UI had to open in the hidden host because the main
 * window could not attach them. Nothing can ever display them, so no context
 * announces them, whichever holds or selects them.
 */
const backgroundOnlyViewIds = new Set<string>()

/**
 * A view is gone: reconcile EVERY context, then announce it once.
 *
 * Announcing per context would tell the renderer to drop the same live session
 * several times; announcing from inside the loop would also fire for an
 * automation's offscreen page, which the renderer has no entry for.
 */
export function notifyViewDestroyed(viewId: string, webContentsId?: number): void {
  if (webContentsId !== undefined) unregisterWebContentsForDownload(webContentsId)
  automationOwnedViewIds.delete(viewId)
  const wasReleased = releasedPageSpaces.delete(viewId)
  const reservedContexts = new Set([...liveContexts].filter(ctx => ctx.hasReservedView(viewId)))
  const wasAnnounced = !backgroundOnlyViewIds.delete(viewId) && reservedContexts.size === 0
  abandonCredentialRequestsForView(viewId)
  let announce = wasReleased
  for (const ctx of liveContexts) {
    const held = ctx.handleViewDestroyed(viewId)
    if (held && ctx.hasUi && wasAnnounced && !reservedContexts.has(ctx)) announce = true
  }
  if (announce) {
    emitBrowserViewGone({ viewId })
    console.log(`[BrowserContext] View gone: ${viewId}`)
  }
}

// Every destroy path (canvas close, tray stop, an agent closing a tab, window
// teardown, a context ending) funnels through the manager, so reconciling here
// is what keeps a long-lived context from pointing at a dead page.
browserViewManager.onViewDestroyed(notifyViewDestroyed)
browserViewManager.onViewStateChanged(viewId => {
  for (const ctx of liveContexts) ctx.handleViewStateChanged(viewId)
})
browserViewManager.onUserInput(viewId => {
  for (const ctx of liveContexts) ctx.handleUserInput(viewId)
})

const USER_INPUT_NOTICE = 'Note: the user operated this page themselves (clicked, typed or scrolled) since your previous browser action. Earlier snapshots and element UIDs may be stale; take a fresh browser_snapshot before acting on the page, and do not undo what the user did.'

/**
 * Every page held by a context that has a UI — the one it acts on and every
 * other it opened — for a client that missed the live events (renderer reload,
 * late-connecting window).
 */
export function listLivePages(): AIBrowserLivePage[] {
  const pages: AIBrowserLivePage[] = []
  for (const ctx of liveContexts) pages.push(...ctx.describeLivePages())
  for (const [viewId, spaceId] of releasedPageSpaces) {
    const state = browserViewManager.getState(viewId)
    if (state) pages.push({
      viewId, spaceId, conversationId: null, owned: false, active: false, released: true,
      url: state.url || null, title: state.title || null,
    })
  }
  return pages
}

export function isLiveConversationPage(viewId: string): boolean {
  for (const ctx of liveContexts) {
    if (ctx.conversationId && ctx.isWatchable(viewId) && (ctx.ownsView(viewId) || ctx.getActiveViewId() === viewId)) return true
  }
  return false
}

/**
 * Stop a page from the live-session tray on behalf of `conversationId`.
 *
 * The authoritative check (the renderer's is only a fast path, and can be one
 * event behind): the page must have been opened by that conversation's context,
 * and no other context may be on it right now — otherwise closing it would pull
 * it from under another conversation, or close a tab the user opened. A canvas
 * tab close does not come here; it closes whatever the user asked to close.
 */
export function stopLivePage(viewId: string, conversationId: string): AIBrowserStopResult {
  let owner: BrowserContext | null = null
  for (const ctx of liveContexts) {
    if (ctx.isWatchable(viewId) && ctx.conversationId === conversationId && ctx.ownsView(viewId)) owner = ctx
  }
  if (!owner) {
    console.warn(`[BrowserContext] Stop refused: ${viewId} is not a page ${conversationId} opened`)
    return { stopped: false, reason: 'not-owned' }
  }
  for (const ctx of liveContexts) {
    if (ctx !== owner && ctx.getActiveViewId() === viewId) {
      console.warn(`[BrowserContext] Stop refused: ${viewId} is in use by ${ctx.conversationId ?? 'another context'}`)
      return { stopped: false, reason: 'in-use' }
    }
  }
  browserViewManager.destroy(viewId)
  console.log(`[BrowserContext] Page stopped by the user: ${viewId} (conversation=${conversationId})`)
  return { stopped: true }
}

/**
 * Whether each conversation's AI is operating its browser, by conversation:
 * from the first tool call until a while after the last (shared/ai-operating.ts).
 * Only contexts someone can watch report it.
 */
const operatingConversations = createActivityHold<string>((conversationId, operating) => {
  emitBrowserOperating({ conversationId, operating })
})

/** The page a conversation's AI acts on, when someone could be shown it. */
export function conversationPage(conversationId: string): AIBrowserLivePage | null {
  for (const ctx of liveContexts) {
    if (ctx.conversationId !== conversationId) continue
    const page = ctx.describeLivePages().find(candidate => candidate.active)
    if (page) return page
  }
  return null
}

/** Pages the conversations of a space opened, so they can end with the space. */
export function listSpacePageIds(spaceId: string): string[] {
  const ids = new Set<string>()
  for (const [viewId, ownerSpaceId] of releasedPageSpaces) {
    if (ownerSpaceId === spaceId) ids.add(viewId)
  }
  for (const ctx of liveContexts) {
    if (ctx.spaceId === spaceId) ctx.collectOwnedViewIds(ids)
  }
  return [...ids]
}

/** Ends pages nobody can reach any more (their space was removed). */
export function closeBrowserPages(viewIds: readonly string[]): void {
  for (const viewId of viewIds) browserViewManager.destroy(viewId)
  if (viewIds.length > 0) console.log(`[BrowserContext] Closed ${viewIds.length} page(s) of a removed space`)
}

// Default timeout for CDP commands (ms)
const CDP_TIMEOUT = 15_000
// Timeout for the webContents.capturePage() screenshot fallback (ms)
const CAPTURE_PAGE_TIMEOUT = 10_000
// Default timeout for navigation operations (ms)
const NAVIGATION_TIMEOUT = 30_000
// Default timeout for element wait operations (ms)
const WAIT_TIMEOUT = 30_000

/**
 * Wrap a promise with a timeout. Rejects with a clear error if the promise
 * does not settle within `ms` milliseconds.
 */
function withTimeout<T>(promise: Promise<T>, ms: number, label = 'Operation'): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${ms}ms`))
    }, ms)
    promise.then(
      value => { clearTimeout(timer); resolve(value) },
      error => { clearTimeout(timer); reject(error) }
    )
  })
}

/**
 * The name a download is saved under. Never one an agent engine reads as its
 * instructions: downloads land in the workspace the engine works in.
 */
function downloadFileName(suggested: string): string {
  const name = sanitizeFilename(suggested)
  if (!isEngineControlFileName(name)) return name
  const ext = path.extname(name)
  return `${name.slice(0, name.length - ext.length)} (downloaded)${ext}`
}

function waitForPolling(delayMs: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort) }
    const onAbort = () => {
      cleanup()
      reject(signal?.reason instanceof Error ? signal.reason : new Error('Browser wait was cancelled'))
    }
    const timer = setTimeout(() => { cleanup(); resolve() }, delayMs)
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted) onAbort()
  })
}

/**
 * BrowserContext - Manages the browser state for AI operations
 */
interface PageOperation {
  viewId: string
  contents: Electron.WebContents
  snapshot: AccessibilitySnapshot | null
  version: number
  deadline: number
  signal: AbortSignal
  input?: BrowserInputOperation
}

type BrowserScreenshotOptions = Parameters<BrowserContextInterface['captureScreenshot']>[0]

export class BrowserContext implements BrowserContextInterface {
  private pageTarget = new AsyncLocalStorage<PageOperation>()
  private operationVersion = 0
  private pageOperations = 0
  private released = false
  private snapshotContents: Electron.WebContents | null = null
  /** Only a rejection by the operation's still-current page is element-level; see PageCommandRejectedError. */
  private sendSnapshotCommand: SnapshotCommandSender = async <T>(method: string, params?: Record<string, unknown>): Promise<T> => {
    const contents = this.getWebContents()
    try {
      return await this.sendCDPCommand<T>(method, params)
    } catch (error) {
      if (this.released || !contents || this.getWebContents() !== contents) throw error
      throw new PageCommandRejectedError(method, error)
    }
  }
  private operationCancellations = new Map<AbortController, PageOperation>()
  /**
   * Working directory for resolving relative paths (e.g. browser_run scripts).
   * Set by createAIBrowserMcpServer() at server creation time.
   */
  workDir: string | undefined = undefined

  private activeViewId: string | null = null
  /** Identity of the last active-view announcement, so a state change that alters nothing visible stays silent. */
  private announcedView: string | null = null
  private lastSnapshot: AccessibilitySnapshot | null = null
  private userInputPending = false

  /**
   * Fields the user typed into through the credential broker, whose values are
   * withheld from every later snapshot. Scoped to the document they were filled
   * in: a backendNodeId is meaningless once the page has navigated, and the next
   * document would reuse the number for an unrelated field.
   */
  private redactedValues: { viewId: string; url: string; nodeIds: Set<number> } | null = null

  // Network monitoring state
  private networkRequests: Map<string, NetworkRequest> = new Map()
  private networkEnabled: boolean = false
  private networkRequestCounter: number = 0

  // Console monitoring state
  private consoleMessages: ConsoleMessage[] = []
  private consoleEnabled: boolean = false
  private consoleMessageCounter: number = 0

  // Dialog handling state
  private pendingDialog: DialogInfo | null = null
  private dialogResolver: ((result: { accept: boolean; promptText?: string }) => void) | null = null
  private pageEnabled: boolean = false

  // Download tracking state (capped at MAX_DOWNLOAD_HISTORY to prevent unbounded growth)
  private static readonly MAX_DOWNLOAD_HISTORY = 500
  private downloads: Map<string, DownloadInfo> = new Map()
  private downloadCounter: number = 0
  private downloadDirCreated: boolean = false
  private pendingDownloadResolvers: Array<{
    resolve: (info: DownloadInfo) => void
    reject: (error: Error) => void
    timer: NodeJS.Timeout
  }> = []

  // Performance tracing state
  private isTracing: boolean = false
  private traceStartTime: number = 0

  // The views this context opened. Both an access boundary (see
  // `visibleViewStates`) and the cleanup list `destroy()` walks.
  private ownedViewIds: Set<string> = new Set()
  private trackedViewIds = new Set<string>()
  private reservedViewIds = new Set<string>()
  private readonly popups = new Map<string, { contents: Electron.WebContents; requestClose: () => void; onDestroyed: () => void }>()
  private readonly pageOwner: BrowserPageOwner = {
    popupOpened: (rootId, contents, opener, requestClose) => {
      const id = `popup-${contents.id}`
      const openerId = browserViewManager.getWebContents(rootId) === opener ? rootId : `popup-${opener.id}`
      const onDestroyed = () => {
        const selected = this.activeViewId === id
        this.handleViewDestroyed(id)
        this.popups.delete(id)
        if (selected && !this.released && this.ownedViewIds.has(rootId)) {
          const parent = this.pageContents(openerId) === opener && !opener.isDestroyed() ? openerId : rootId
          if (this.pageContents(parent)) this.setActiveViewId(parent)
        }
      }
      this.popups.set(id, { contents, requestClose, onDestroyed })
      contents.once('destroyed', onDestroyed)
    },
    isActive: () => !this.released,
    reserve: (viewId, background) => {
      this.ownedViewIds.add(viewId)
      this.reservedViewIds.add(viewId)
      if (this._isScoped) automationOwnedViewIds.add(viewId)
      if (background) backgroundOnlyViewIds.add(viewId)
    },
    ready: viewId => {
      if (this.released) throw new Error('Browser context was released')
      this.reservedViewIds.delete(viewId)
      this.trackView(viewId)
    },
    childOpened: (viewId, openerViewId) => {
      if (!this.conversationId || !this.spaceId || !this.isWatchable(viewId)) return false
      const state = browserViewManager.getState(viewId)
      if (!state) return false
      emitBrowserPageOpened({
        conversationId: this.conversationId,
        spaceId: this.spaceId,
        viewId,
        openerViewId,
        owned: true,
        url: state.url || null,
        title: state.title || null,
      })
      return true
    },
    release: viewId => {
      this.reservedViewIds.delete(viewId)
      this.ownedViewIds.delete(viewId)
      this.trackedViewIds.delete(viewId)
    },
  }

  // Whether this is a scoped context (used for automation isolation).
  private _isScoped: boolean = false
  // See `hasUi`. Also picks the page host: watchable pages use the permanent
  // main host, unattended ones the hidden host.
  private _hasUi: boolean = true

  /**
   * The conversation this context serves. Lets the renderer tell whose page an
   * active-view event describes; a scoped context has one only when created
   * with a live view.
   */
  readonly conversationId: string | null
  /** Space of that conversation, so a client can list pages per space. */
  readonly spaceId: string | null

  constructor(options?: { conversationId?: string; spaceId?: string }) {
    this.conversationId = options?.conversationId ?? null
    this.spaceId = options?.spaceId ?? null
    // Enrolled here rather than at each factory so a context can never be built
    // that an external tab close cannot reach (see `notifyViewDestroyed`).
    liveContexts.add(this)
  }

  /** Whether this context was released or destroyed and refuses further calls. */
  get isReleased(): boolean {
    return this.released
  }

  /** Whether this context is scoped (automation) vs the global singleton (interactive). */
  get isScoped(): boolean {
    return this._isScoped
  }

  /**
   * Whether anything in the renderer can show this context's pages: the user's
   * singleton, every interactive context and a scoped context created with a
   * live view. Any other scoped context runs unattended and stays silent.
   */
  get hasUi(): boolean {
    return this._hasUi
  }

  /** Whether the renderer may hear of this page through this context (see `openPage` for the exception). */
  isWatchable(viewId: string): boolean {
    return this._hasUi && !backgroundOnlyViewIds.has(viewId) && !this.popups.has(viewId)
  }

  /** How many tabs this context currently owns (diagnostics). */
  get ownedViewCount(): number {
    return this.ownedViewIds.size
  }

  /** Whether this context opened the view itself. */
  ownsView(viewId: string): boolean {
    return this.ownedViewIds.has(viewId)
  }

  collectOwnedViewIds(ids: Set<string>): void {
    for (const viewId of this.ownedViewIds) ids.add(viewId)
  }

  hasReservedView(viewId: string): boolean {
    return this.reservedViewIds.has(viewId)
  }

  /** Whether the user is watching one of this context's tabs on the main window right now. */
  hasRevealedView(): boolean {
    for (const viewId of this.ownedViewIds) {
      if (browserViewManager.isRevealed(viewId)) return true
    }
    return false
  }

  /** A tool call on this context's browser started or ended; see `operatingConversations`. */
  beginToolCall(): void {
    if (this._hasUi && this.conversationId) operatingConversations.begin(this.conversationId)
  }

  endToolCall(): void {
    if (this._hasUi && this.conversationId) operatingConversations.end(this.conversationId)
  }

  /** The pages this context holds (owned plus active) that a UI could reveal. */
  describeLivePages(): AIBrowserLivePage[] {
    if (!this.hasUi) return []
    const ids = new Set(this.ownedViewIds)
    if (this.activeViewId) ids.add(this.activeViewId)
    const operating = !!this.conversationId && operatingConversations.isActive(this.conversationId)
    const pages: AIBrowserLivePage[] = []
    for (const viewId of ids) {
      const state = browserViewManager.getState(viewId)
      if (!state || !this.isWatchable(viewId)) continue
      const active = viewId === this.activeViewId
      pages.push({
        conversationId: this.conversationId,
        spaceId: this.spaceId,
        viewId,
        owned: this.ownedViewIds.has(viewId),
        url: state.url || null,
        title: state.title || null,
        active,
        operating: active && operating,
      })
    }
    return pages
  }

  /**
   * The tabs this context may see and act on — NOT every tab in the app.
   *
   * Tabs live in one process-wide manager, so enumerating it directly handed
   * every agent every other agent's pages AND the user's own. That is how a
   * digital human listed a colleague's logged-in pages, and how one agent
   * navigated a tab another was working on straight out from under it (the
   * victim keeps pointing at the same view id, so its next screenshot silently
   * returns someone else's page).
   *
   * Two rules, from who the tab belongs to:
   *   - an automation sees only what it opened itself;
   *   - the interactive context (the user's own browser) sees the user's tabs
   *     and never an automation's — the human asked about the page in front of
   *     them, not about what some digital human is doing offscreen.
   */
  visibleViewStates(): Array<BrowserViewState & { id: string }> {
    const all = browserViewManager.getAllStates()
    if (this._isScoped) return all.filter((s) => this.ownedViewIds.has(s.id))
    return all.filter((s) => !automationOwnedViewIds.has(s.id))
  }

  popupPages() {
    return Array.from(this.popups, ([id, { contents, requestClose }]) => ({
      id, title: contents.getTitle(), url: contents.getURL(), requestClose,
    }))
  }

  private pageContents(viewId: string): Electron.WebContents | null {
    const popup = this.popups.get(viewId)
    if (popup) return popup.contents.isDestroyed() ? null : popup.contents
    return browserViewManager.getWebContents(viewId)
  }

  private forgetPopups(): void {
    for (const { contents, onDestroyed } of this.popups.values()) contents.off('destroyed', onDestroyed)
    this.popups.clear()
  }

  canReachView(viewId: string): boolean {
    if (viewId.startsWith('popup-')) return this.popups.has(viewId)
    if (this._isScoped) return this.ownedViewIds.has(viewId)
    return !automationOwnedViewIds.has(viewId)
  }

  /** Mark this context as scoped, watchable or not. Called by createScopedBrowserContext(). */
  markAsScoped(watchable: boolean): void {
    this._isScoped = true
    this._hasUi = watchable
  }

  /**
   * Open a new page and act on it from now on.
   *
   * A page someone could watch opens in the main window. When that window
   * cannot attach it in time, or is restarting, the page opens in the hidden
   * host instead: it works, but nothing can ever show it, so it is announced
   * nowhere (`isWatchable`). While the main window has not recovered from such
   * a timeout it is skipped outright, so the wait is paid once, not per page.
   * Resolves `fellBack` when a page that could have been watched cannot be.
   */
  async openPage(url: string, deviceMode: DeviceMode): Promise<{ viewId: string; fellBack: boolean }> {
    if (this.released) throw new Error('Browser context was released')
    const viewId = `ai-browser-${randomUUID()}`
    let fellBack = this._hasUi && browserHostManager.isMainHostStalled()
    if (fellBack) console.log('[BrowserContext] Main host stalled; opening a watchable page in the hidden host', { viewId, conversationId: this.conversationId })
    try {
      await browserViewManager.create(viewId, url, { offscreen: !this._hasUi || fellBack, deviceMode, owner: this.pageOwner })
    } catch (error) {
      if (fellBack || !this._hasUi || this.released || !(error instanceof MainHostAttachError)) throw error
      fellBack = true
      console.warn('[BrowserContext] Main host could not attach a watchable page; opening it in the hidden host', { viewId, conversationId: this.conversationId, reason: error.message })
      await browserViewManager.create(viewId, url, { offscreen: true, deviceMode, owner: this.pageOwner })
    }
    if (fellBack) backgroundOnlyViewIds.add(viewId)
    // A context released while its page was being created would never close it.
    if (this.released) {
      browserViewManager.destroy(viewId)
      throw new Error('Browser context was released')
    }
    this.trackView(viewId)
    this.setActiveViewId(viewId)
    return { viewId, fellBack }
  }

  /**
   * Get the currently active view ID
   */
  getActiveViewId(): string | null {
    return this.activeViewId
  }

  /**
   * Set the active browser view
   * Also notifies the renderer process of the new active view ID
   */
  setActiveViewId(viewId: string): void {
    // If changing views, disable monitoring on old view
    if (this.activeViewId && this.activeViewId !== viewId) {
      this.lastSnapshot = null
      this.snapshotContents = null
      this.userInputPending = false
      this.disableMonitoring()
    }

    this.activeViewId = viewId

    // Enable monitoring on new view
    this.enableMonitoring()

    // Notify renderer of active view change for BrowserTaskCard "View Live" functionality
    this.notifyActiveViewChange(viewId)
  }

  /**
   * Broadcast the active view change to the global event bus so the transport
   * layer can reach the renderer and remote clients. Contexts without a UI
   * (automation runs) stay silent, and so does a page nothing can display.
   */
  private notifyActiveViewChange(viewId: string): void {
    if (!this.isWatchable(viewId)) {
      if (this.popups.has(viewId) && this.announcedView && this.conversationId) {
        this.announcedView = null
        emitBrowserActiveView({ conversationId: this.conversationId, spaceId: this.spaceId, viewId: null, owned: false, url: null, title: null })
      }
      return
    }
    const state = browserViewManager.getState(viewId)
    const url = state?.url || null
    const title = state?.title || null
    this.announcedView = `${viewId}\n${url}\n${title}`
    emitBrowserActiveView({
      conversationId: this.conversationId,
      spaceId: this.spaceId,
      viewId,
      owned: this.ownedViewIds.has(viewId),
      url,
      title,
    })
  }

  /**
   * The page this context acts on loaded or navigated. It was announced when
   * selected, usually still titled "New Tab", so clients learn its real title
   * and address only from a fresh announcement.
   */
  handleViewStateChanged(viewId: string): void {
    if (!this.hasUi || this.activeViewId !== viewId) return
    const state = browserViewManager.getState(viewId)
    if (`${viewId}\n${state?.url || null}\n${state?.title || null}` === this.announcedView) return
    this.notifyActiveViewChange(viewId)
  }

  /** A person operated a page from outside its window; only the page this context acts on matters. */
  handleUserInput(viewId: string): void {
    if (this.activeViewId !== viewId) return
    this.userInputPending = true
    this.lastSnapshot = null
    this.snapshotContents = null
  }

  /** Tells the AI, once, that the page changed under it since it last looked. */
  takeUserInputNotice(): string | null {
    if (!this.userInputPending) return null
    this.userInputPending = false
    return USER_INPUT_NOTICE
  }

  /**
   * Reconcile this context when a view is destroyed elsewhere (user closes the
   * canvas tab, tray "stop", or an agent closes a tab). Clearing the pointer is
   * what lets the next tool call create a fresh page instead of operating a
   * dead WebContents.
   *
   * Returns whether this context held it — opened it or was pointing at it —
   * so the caller can announce the removal exactly once: a page the context had
   * moved away from may still be open in a canvas tab, and every context
   * holding it must be reconciled without telling the renderer several times.
   *
   * Route external closes through {@link notifyViewDestroyed}, never here:
   * calling one context leaves every other one holding a dead pointer.
   */
  handleViewDestroyed(viewId: string): boolean {
    for (const [controller, target] of this.operationCancellations) {
      if (target.viewId === viewId) controller.abort(new Error('Browser page was destroyed during operation'))
    }
    const owned = this.ownedViewIds.delete(viewId)
    this.reservedViewIds.delete(viewId)
    this.trackedViewIds.delete(viewId)
    if (this.activeViewId !== viewId) return owned

    this.disableMonitoring()
    this.activeViewId = null
    this.lastSnapshot = null
    this.snapshotContents = null
    if (this.pendingDownloadResolvers.length) {
      console.warn('[BrowserContext] Page lost while waiting for downloads', { viewId, waiters: this.pendingDownloadResolvers.length })
      for (const waiter of this.pendingDownloadResolvers) {
        clearTimeout(waiter.timer)
        waiter.reject(new Error('Browser page was destroyed'))
      }
      this.pendingDownloadResolvers = []
    }
    return true
  }

  /**
   * Get the WebContents of the active browser page
   */
  getWebContents(): Electron.WebContents | null {
    const target = this.pageTarget.getStore()
    if (target?.signal.aborted) throw target.signal.reason instanceof Error ? target.signal.reason : new Error('Browser operation was cancelled')
    if (target && Date.now() >= target.deadline) throw new Error('Browser operation timed out')
    if (target) return target.version === this.operationVersion && !target.contents.isDestroyed() && this.pageContents(target.viewId) === target.contents ? target.contents : null
    if (!this.activeViewId) {
      console.warn('[BrowserContext] No active view ID')
      return null
    }

    if (!this.popups.has(this.activeViewId) && !browserViewManager.getState(this.activeViewId)) {
      console.warn(`[BrowserContext] No state for view: ${this.activeViewId}`)
      return null
    }

    return this.pageContents(this.activeViewId)
  }

  /**
   * Ensure the CDP debugger is attached to the active webContents.
   * Safe to call repeatedly - silently ignores "already attached" errors.
   */
  private ensureDebuggerAttached(webContents: Electron.WebContents): void {
    if (webContents.debugger.isAttached()) return
    try {
      webContents.debugger.attach('1.3')
    } catch (error) {
      console.warn('[BrowserContext] Failed to attach page debugger', { contentsId: webContents.id }, error)
      throw error
    }
  }

  /**
   * Send a CDP command to the active browser with automatic timeout protection.
   * Every CDP call is guarded by a configurable timeout (default: 15s) to
   * prevent the tool from hanging indefinitely if the page becomes unresponsive.
   */
  async sendCDPCommand<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    timeout: number = CDP_TIMEOUT,
    sessionId?: string
  ): Promise<T> {
    if (this.released) throw new Error('Browser context was released')
    const webContents = this.getWebContents()
    if (!webContents) {
      throw new Error('No active browser view')
    }

    const started = Date.now()
    const assertOriginalPage = () => {
      if (this.released || this.getWebContents() !== webContents) throw new Error('Browser operation no longer has its original page')
    }
    this.ensureDebuggerAttached(webContents)
    let abandoned = false
    const send = () => withTimeout((async () => {
      if (BROWSER_INPUT_METHODS.has(method)) {
        await this.dispatchInput(webContents, assertOriginalPage, method, params ?? {}, sessionId)
        assertOriginalPage()
        return {} as T
      }
      const result = await webContents.debugger.sendCommand(method, params, sessionId) as T
      if (abandoned) {
        this.releaseLateResult(webContents, result, method, sessionId)
        return result
      }
      try {
        assertOriginalPage()
      } catch (error) {
        this.releaseLateResult(webContents, result, method, sessionId)
        throw error
      }
      return result
    })(),
      Math.max(1, Math.min(timeout - (Date.now() - started), (this.pageTarget.getStore()?.deadline ?? Infinity) - Date.now())),
      `CDP ${method}`
    ).catch(error => {
      abandoned = true
      throw error
    })
    return method === 'Page.captureScreenshot' && !this.pageTarget.getStore()
      ? withBrowserFrames(webContents, send, Math.min(5000, timeout)) : send()
  }

  /** Input inside a page operation shares its ledger, so cleanup can lift anything left pressed. */
  private async dispatchInput(
    webContents: Electron.WebContents,
    assertOriginalPage: () => void,
    method: string,
    params: Record<string, unknown>,
    sessionId?: string
  ): Promise<void> {
    const sender: BrowserInputCommandSender = (command, commandParams, childSession) =>
      this.sendCDPCommand(command, commandParams, CDP_TIMEOUT, childSession)
    const target = this.pageTarget.getStore()
    if (target) {
      target.input ??= new BrowserInputOperation(webContents, sender, assertOriginalPage)
      return target.input.dispatch(method, params, sessionId)
    }
    const input = new BrowserInputOperation(webContents, sender, assertOriginalPage)
    try {
      await input.dispatch(method, params, sessionId)
    } finally {
      void input.dispose()
    }
  }

  /** A reply its caller no longer reads would otherwise pin the remote object until navigation. */
  private releaseLateResult(webContents: Electron.WebContents, result: unknown, method: string, sessionId?: string): void {
    const handle = result as { result?: { objectId?: string }; object?: { objectId?: string } } | undefined
    const objectId = handle?.result?.objectId ?? handle?.object?.objectId
    if (!objectId || webContents.isDestroyed()) return
    void webContents.debugger.sendCommand('Runtime.releaseObject', { objectId }, sessionId).catch(cleanupError => {
      if (!webContents.isDestroyed()) console.warn('[BrowserContext] Failed to release late command result', { contentsId: webContents.id, method }, cleanupError)
    })
  }

  // ============================================
  // Accessibility Snapshot
  // ============================================

  /**
   * Create a new accessibility snapshot
   */
  async createSnapshot(verbose: boolean = false): Promise<AccessibilitySnapshot> {
    return this.withPageFrames(() => this.createReadySnapshot(verbose))
  }

  private async createReadySnapshot(verbose: boolean): Promise<AccessibilitySnapshot> {
    const webContents = this.getWebContents()
    if (!webContents) {
      throw new Error('No active browser view')
    }

    let navigated = false
    const onNavigation = (_event: Electron.Event, _url: string, _inPlace: boolean, isMainFrame: boolean) => { if (isMainFrame) navigated = true }
    webContents.on('did-start-navigation', onNavigation)
    try {
      const snapshot = await createAccessibilitySnapshot(webContents, this.sendSnapshotCommand, verbose, this.currentRedactions(webContents))
      if (navigated || this.released || webContents.isDestroyed()) throw new Error('Browser page changed while taking its snapshot')
      if (this.activeViewId && this.pageContents(this.activeViewId) === webContents) {
        this.lastSnapshot = snapshot
        this.snapshotContents = webContents
      }
      const target = this.pageTarget.getStore()
      if (target?.contents === webContents) target.snapshot = snapshot
      return snapshot
    } finally {
      webContents.off('did-start-navigation', onNavigation)
    }
  }

  /**
   * Get the last created snapshot
   */
  getLastSnapshot(): AccessibilitySnapshot | null {
    return this.lastSnapshot
  }

  /**
   * Get an element by its UID from the last snapshot
   */
  getElementByUid(uid: string): AccessibilityNode | null {
    const target = this.pageTarget.getStore()
    const snapshot = target ? (target.version === this.operationVersion ? target.snapshot : null) : this.snapshotContents === this.getWebContents() ? this.lastSnapshot : null
    if (!snapshot) {
      return null
    }
    return snapshot.idToNode.get(uid) || null
  }

  // ============================================
  // Network Monitoring
  // ============================================

  /**
   * Enable network monitoring
   */
  private async enableNetworkMonitoring(): Promise<void> {
    const webContents = this.getWebContents()
    if (!webContents || this.networkEnabled) return

    try {
      // Ensure debugger is attached
      try {
        webContents.debugger.attach('1.3')
      } catch (e) {
        // Already attached
      }

      // Enable network domain
      await webContents.debugger.sendCommand('Network.enable')

      // Listen for network events
      webContents.debugger.on('message', this.handleCDPMessage)

      this.networkEnabled = true
      console.log('[BrowserContext] Network monitoring enabled')
    } catch (error) {
      console.error('[BrowserContext] Failed to enable network monitoring:', error)
    }
  }

  /**
   * Handle CDP messages for network monitoring
   */
  private handleCDPMessage = (
    event: Electron.Event,
    method: string,
    params: Record<string, unknown>
  ): void => {
    switch (method) {
      case 'Network.requestWillBeSent':
        this.handleNetworkRequest(params)
        break
      case 'Network.responseReceived':
        this.handleNetworkResponse(params)
        break
      case 'Network.loadingFailed':
        this.handleNetworkError(params)
        break
      case 'Runtime.consoleAPICalled':
        this.handleConsoleMessage(params)
        break
      case 'Page.javascriptDialogOpening':
        this.handleDialogOpening(params)
        break
    }
  }

  private handleNetworkRequest(params: Record<string, unknown>): void {
    const requestId = params.requestId as string
    const request = params.request as {
      url: string
      method: string
      headers?: Record<string, string>
      postData?: string
    }
    const resourceType = params.type as string

    const id = `req_${++this.networkRequestCounter}`
    this.networkRequests.set(requestId, {
      id,
      url: request.url,
      method: request.method,
      resourceType,
      requestHeaders: request.headers,
      requestBody: request.postData,
      timing: {
        requestTime: Date.now(),
        responseTime: 0,
        duration: 0
      }
    })
  }

  private handleNetworkResponse(params: Record<string, unknown>): void {
    const requestId = params.requestId as string
    const response = params.response as {
      url: string
      status: number
      statusText: string
      headers?: Record<string, string>
      mimeType?: string
    }

    const request = this.networkRequests.get(requestId)
    if (request) {
      request.status = response.status
      request.statusText = response.statusText
      request.responseHeaders = response.headers
      request.mimeType = response.mimeType
      if (request.timing) {
        request.timing.responseTime = Date.now()
        request.timing.duration = request.timing.responseTime - request.timing.requestTime
      }
    }
  }

  private handleNetworkError(params: Record<string, unknown>): void {
    const requestId = params.requestId as string
    const errorText = params.errorText as string

    const request = this.networkRequests.get(requestId)
    if (request) {
      request.error = errorText
    }
  }

  /**
   * Get all network requests
   * @param includePreserved If true, includes preserved requests from previous navigations
   */
  getNetworkRequests(includePreserved: boolean = false): NetworkRequest[] {
    // Note: For now, we return all requests. In the future, we can track
    // navigation boundaries and filter based on includePreserved
    return Array.from(this.networkRequests.values())
  }

  /**
   * Get a specific network request by ID
   */
  getNetworkRequest(id: string): NetworkRequest | undefined {
    const requests = Array.from(this.networkRequests.values())
    return requests.find(r => r.id === id)
  }

  /**
   * Get the response body of a network request by its display ID (e.g., "req_1").
   * Uses CDP Network.getResponseBody with the original CDP requestId.
   */
  async getNetworkResponseBody(id: string): Promise<string | undefined> {
    for (const [cdpRequestId, request] of this.networkRequests.entries()) {
      if (request.id === id) {
        try {
          const result = await this.sendCDPCommand<{ body: string; base64Encoded: boolean }>(
            'Network.getResponseBody',
            { requestId: cdpRequestId }
          )
          return result.base64Encoded
            ? Buffer.from(result.body, 'base64').toString()
            : result.body
        } catch {
          return undefined
        }
      }
    }
    return undefined
  }

  /**
   * Get the currently selected network request (if DevTools integration is available)
   */
  getSelectedNetworkRequest(): NetworkRequest | undefined {
    // For now, return undefined. This can be implemented when
    // we have DevTools panel integration
    return undefined
  }

  /**
   * Clear network requests
   */
  clearNetworkRequests(): void {
    this.networkRequests.clear()
    this.networkRequestCounter = 0
  }

  // ============================================
  // Console Monitoring
  // ============================================

  /**
   * Enable console monitoring
   */
  private async enableConsoleMonitoring(): Promise<void> {
    const webContents = this.getWebContents()
    if (!webContents || this.consoleEnabled) return

    try {
      // Ensure debugger is attached
      try {
        webContents.debugger.attach('1.3')
      } catch (e) {
        // Already attached
      }

      // Enable Runtime domain for console events
      await webContents.debugger.sendCommand('Runtime.enable')

      this.consoleEnabled = true
      console.log('[BrowserContext] Console monitoring enabled')
    } catch (error) {
      console.error('[BrowserContext] Failed to enable console monitoring:', error)
    }
  }

  /**
   * Enable Page domain for dialog event capture.
   * Without Page.enable, the CDP event Page.javascriptDialogOpening is never
   * dispatched, making browser_handle_dialog unable to intercept dialogs.
   */
  private async enablePageDomain(): Promise<void> {
    const webContents = this.getWebContents()
    if (!webContents || this.pageEnabled) return

    try {
      try {
        webContents.debugger.attach('1.3')
      } catch (e) {
        // Already attached
      }

      await webContents.debugger.sendCommand('Page.enable')

      this.pageEnabled = true
      console.log('[BrowserContext] Page domain enabled (dialog interception active)')
    } catch (error) {
      console.error('[BrowserContext] Failed to enable Page domain:', error)
    }
  }

  private handleConsoleMessage(params: Record<string, unknown>): void {
    const type = params.type as string
    const args = params.args as Array<{ type: string; value?: unknown; description?: string }>
    const stackTrace = params.stackTrace as { callFrames?: Array<{ url: string; lineNumber: number }> }

    // Convert args to string representation
    const text = args
      .map(arg => {
        if (arg.value !== undefined) return String(arg.value)
        if (arg.description) return arg.description
        return '[Object]'
      })
      .join(' ')

    const id = `msg_${++this.consoleMessageCounter}`
    const message: ConsoleMessage = {
      id,
      type: type as ConsoleMessage['type'],
      text,
      timestamp: Date.now(),
      args: args.map(a => a.value)
    }

    // Add stack trace info if available
    if (stackTrace?.callFrames?.[0]) {
      const frame = stackTrace.callFrames[0]
      message.url = frame.url
      message.lineNumber = frame.lineNumber
    }

    this.consoleMessages.push(message)

    // Keep only last 1000 messages
    if (this.consoleMessages.length > 1000) {
      this.consoleMessages = this.consoleMessages.slice(-1000)
    }
  }

  /**
   * Get all console messages
   * @param includePreserved If true, includes preserved messages from previous navigations
   */
  getConsoleMessages(includePreserved: boolean = false): ConsoleMessage[] {
    // Note: For now, we return all messages. In the future, we can track
    // navigation boundaries and filter based on includePreserved
    return this.consoleMessages
  }

  /**
   * Get a specific console message by ID
   */
  getConsoleMessage(id: string): ConsoleMessage | undefined {
    return this.consoleMessages.find(m => m.id === id)
  }

  /**
   * Clear console messages
   */
  clearConsoleMessages(): void {
    this.consoleMessages = []
    this.consoleMessageCounter = 0
  }

  // ============================================
  // Dialog Handling
  // ============================================

  private handleDialogOpening(params: Record<string, unknown>): void {
    this.pendingDialog = {
      type: params.type as DialogInfo['type'],
      message: params.message as string,
      defaultPrompt: params.defaultPrompt as string | undefined
    }
  }

  /**
   * Get pending dialog
   */
  getPendingDialog(): DialogInfo | null {
    return this.pendingDialog
  }

  /**
   * Handle a dialog (accept or dismiss)
   */
  async handleDialog(accept: boolean, promptText?: string): Promise<void> {
    try {
      await this.sendCDPCommand('Page.handleJavaScriptDialog', {
        accept,
        promptText
      })
      this.pendingDialog = null
    } catch (error) {
      console.error('[BrowserContext] Failed to handle dialog:', error)
    }
  }

  // ============================================
  // Download Handling
  // ============================================

  /**
   * Get the download directory for this context.
   * Scoped contexts use {workDir}/downloads/, global singleton uses system Downloads/halo-ai/.
   */
  getDownloadDir(): string {
    const dir = this.workDir
      ? path.join(this.workDir, 'downloads')
      : path.join(app.getPath('downloads'), 'halo-ai')
    if (!this.downloadDirCreated) {
      fs.mkdirSync(dir, { recursive: true })
      this.downloadDirCreated = true
    }
    return dir
  }

  /**
   * Get all tracked downloads.
   */
  getDownloads(): DownloadInfo[] {
    return Array.from(this.downloads.values())
  }

  /**
   * Get a download by ID.
   */
  getDownload(id: string): DownloadInfo | undefined {
    return this.downloads.get(id)
  }

  /**
   * Register a new download. Called by the session-level will-download handler.
   * Sanitizes the filename, resolves a unique path, and creates a tracking entry.
   * The entry's `filename` is the name actually saved, which the model is told.
   */
  registerDownload(
    url: string,
    suggestedFilename: string,
    totalBytes: number,
    mimeType: string
  ): { id: string; resolvedPath: string } {
    this.downloadCounter++
    const id = `dl_${this.downloadCounter}`
    const downloadDir = this.getDownloadDir()
    const resolvedPath = resolveUniquePath(downloadDir, downloadFileName(suggestedFilename))

    const info: DownloadInfo = {
      id,
      url,
      filename: path.basename(resolvedPath),
      savePath: resolvedPath,
      state: 'pending',
      totalBytes,
      receivedBytes: 0,
      mimeType,
      startTime: Date.now(),
    }

    this.downloads.set(id, info)

    // Evict oldest consumed/completed entries if over capacity
    if (this.downloads.size > BrowserContext.MAX_DOWNLOAD_HISTORY) {
      for (const [oldId, oldInfo] of this.downloads) {
        if (oldInfo.consumed && (oldInfo.state === 'completed' || oldInfo.state === 'failed' || oldInfo.state === 'cancelled')) {
          this.downloads.delete(oldId)
          if (this.downloads.size <= BrowserContext.MAX_DOWNLOAD_HISTORY) break
        }
      }
    }

    return { id, resolvedPath }
  }

  /**
   * Update download progress. Resolves waitForDownload() promises on terminal states.
   */
  updateDownloadProgress(id: string, receivedBytes: number, state: DownloadState, error?: string): void {
    const info = this.downloads.get(id)
    if (!info) return

    info.receivedBytes = receivedBytes
    info.state = state
    if (error) info.error = error

    // Terminal state: set end time and resolve any pending waiters
    if (state === 'completed' || state === 'failed' || state === 'cancelled') {
      info.endTime = Date.now()

      // Resolve the oldest pending waiter (FIFO) and mark as consumed
      if (this.pendingDownloadResolvers.length > 0) {
        const waiter = this.pendingDownloadResolvers.shift()!
        clearTimeout(waiter.timer)
        info.consumed = true
        waiter.resolve(info)
      }
    }
  }

  /**
   * Wait for the next download to reach a terminal state.
   * Returns a promise that resolves with the DownloadInfo.
   *
   * If a download has already completed since the last call to waitForDownload,
   * resolves immediately.
   */
  waitForDownload(timeout: number = 60_000): Promise<DownloadInfo> {
    // Check if there's already a completed download that hasn't been consumed.
    // No time window restriction — relies solely on the `consumed` flag to prevent
    // double-consumption. This handles the common case where AI clicks a download
    // button and the file completes before the next tool call arrives (LLM latency).
    for (const [, info] of this.downloads) {
      if ((info.state === 'completed' || info.state === 'failed' || info.state === 'cancelled')
          && !info.consumed) {
        info.consumed = true
        return Promise.resolve(info)
      }
    }

    return new Promise<DownloadInfo>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.pendingDownloadResolvers.findIndex(w => w.resolve === resolve)
        if (idx !== -1) this.pendingDownloadResolvers.splice(idx, 1)
        reject(new Error(`No download completed within ${timeout}ms`))
      }, timeout)

      this.pendingDownloadResolvers.push({ resolve, reject, timer })
    })
  }

  // ============================================
  // Element Operations
  // ============================================

  private cancelPageOperations(): void {
    this.operationVersion++
    for (const controller of this.operationCancellations.keys()) controller.abort(new Error('Browser context was released during operation'))
    this.operationCancellations.clear()
    if (!this.pageOperations && this.released) this.pageTarget.disable()
  }

  private async withPageFrames<T>(operation: () => Promise<T>, timeoutMs = CDP_TIMEOUT, signal?: AbortSignal): Promise<T> {
    const contents = this.getWebContents()
    if (!contents || this.released) throw new Error('No active browser view')
    const inherited = this.pageTarget.getStore()
    const viewId = inherited?.viewId ?? this.activeViewId
    if (!viewId) throw new Error('No active browser view')
    const controller = new AbortController()
    const target: PageOperation = {
      viewId,
      contents,
      snapshot: inherited ? inherited.snapshot : this.snapshotContents === contents ? this.lastSnapshot : null,
      version: this.operationVersion,
      deadline: inherited?.deadline ?? Date.now() + timeoutMs,
      signal: controller.signal,
    }
    const cancel = () => controller.abort(signal?.reason)
    signal?.addEventListener('abort', cancel, { once: true })
    if (signal?.aborted) cancel()
    this.pageOperations++
    this.operationCancellations.set(controller, target)
    try {
      return await withBrowserFrames(contents, () => this.pageTarget.run(target, async () => {
        if (this.released || target.version !== this.operationVersion) throw new Error('Browser context was released during operation')
        return operation()
      }), Math.min(5000, timeoutMs), {
        signal: controller.signal,
        deadline: target.deadline,
        beforeRelease: () => target.input?.release() ?? Promise.resolve(),
      })
    } finally {
      signal?.removeEventListener('abort', cancel)
      controller.abort(new Error('Browser operation finished'))
      void target.input?.dispose()
      this.operationCancellations.delete(controller)
      if (!--this.pageOperations && this.released) this.pageTarget.disable()
    }
  }

  /**
   * Click an element by UID
   */
  async clickElement(uid: string, options?: { dblClick?: boolean }): Promise<void> {
    return this.withPageFrames(() => this.clickElementWithFrames(uid, options))
  }

  private async clickElementWithFrames(uid: string, options?: { dblClick?: boolean; beforeClick?: () => void }): Promise<void> {
    const element = this.getElementByUid(uid)
    if (!element) {
      throw new Error(`Element not found: ${uid}`)
    }

    const webContents = this.getWebContents()
    if (!webContents) {
      throw new Error('No active browser view')
    }

    // Scroll element into view
    await scrollIntoView(this.sendSnapshotCommand, element.backendNodeId)

    // Get element bounding box
    const box = await getElementBoundingBox(this.sendSnapshotCommand, element.backendNodeId)
    if (!box) {
      throw new Error(`Could not get bounding box for element: ${uid}`)
    }

    // Calculate center point
    const x = box.x + box.width / 2
    const y = box.y + box.height / 2

    options?.beforeClick?.()
    // Perform click using CDP
    if (options?.dblClick) {
      // Double-click requires two full click cycles.
      // First click (clickCount 1)
      await this.sendCDPCommand('Input.dispatchMouseEvent', {
        type: 'mousePressed', x, y, button: 'left', clickCount: 1
      })
      await this.sendCDPCommand('Input.dispatchMouseEvent', {
        type: 'mouseReleased', x, y, button: 'left', clickCount: 1
      })
      // Brief pause between clicks — mirrors real user behavior and gives
      // Electron's event loop time to process the first click.
      await new Promise(r => setTimeout(r, 50))
      // Second click (clickCount 2 signals the OS-level dblclick)
      await this.sendCDPCommand('Input.dispatchMouseEvent', {
        type: 'mousePressed', x, y, button: 'left', clickCount: 2
      })
      await this.sendCDPCommand('Input.dispatchMouseEvent', {
        type: 'mouseReleased', x, y, button: 'left', clickCount: 2
      })
    } else {
      await this.sendCDPCommand('Input.dispatchMouseEvent', {
        type: 'mousePressed', x, y, button: 'left', clickCount: 1
      })
      await this.sendCDPCommand('Input.dispatchMouseEvent', {
        type: 'mouseReleased', x, y, button: 'left', clickCount: 1
      })
    }
  }

  /**
   * Hover over an element by UID
   */
  async hoverElement(uid: string): Promise<void> {
    return this.withPageFrames(() => this.hoverElementWithFrames(uid))
  }

  private async hoverElementWithFrames(uid: string): Promise<void> {
    const element = this.getElementByUid(uid)
    if (!element) {
      throw new Error(`Element not found: ${uid}`)
    }

    const webContents = this.getWebContents()
    if (!webContents) {
      throw new Error('No active browser view')
    }

    // Scroll element into view
    await scrollIntoView(this.sendSnapshotCommand, element.backendNodeId)

    // Get element bounding box
    const box = await getElementBoundingBox(this.sendSnapshotCommand, element.backendNodeId)
    if (!box) {
      throw new Error(`Could not get bounding box for element: ${uid}`)
    }

    // Move mouse to element center
    const x = box.x + box.width / 2
    const y = box.y + box.height / 2

    await this.sendCDPCommand('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x,
      y
    })
  }

  /**
   * Fill an input element with text, then read back what it holds
   */
  async fillElement(uid: string, value: string): Promise<FieldReadBack> {
    return this.withPageFrames(() => this.fillElementWithFrames(uid, value))
  }

  async submitUserText(
    snapshot: AccessibilitySnapshot,
    values: ReadonlyMap<string, string>,
    submitUid: string | undefined,
    signal: AbortSignal,
    beginSubmission: () => void,
  ): Promise<boolean> {
    return this.withPageFrames(async () => {
      if (this.getLastSnapshot() !== snapshot || this.pageTarget.getStore()?.snapshot !== snapshot) {
        throw new Error('The page no longer has the original form')
      }
      for (const [uid, value] of values) {
        const element = this.getElementByUid(uid)
        if (!element) throw new Error('The credential field is no longer available')
        this.redactValue(element.backendNodeId)
        const filled = await this.fillElementWithFrames(uid, value)
        if (filled.kind === 'unreadable' || filled.value !== value) return false
      }
      if (this.getLastSnapshot() !== snapshot) return false
      const markSubmitted = () => {
        if (this.getLastSnapshot() !== snapshot) throw new Error('The original form changed before submission')
        beginSubmission()
      }
      if (submitUid) await this.clickElementWithFrames(submitUid, { beforeClick: markSubmitted })
      else {
        markSubmitted()
        await this.pressKeyWithFrames('Enter')
      }
      return true
    }, 30_000, signal)
  }

  private redactValue(backendNodeId: number): void {
    const webContents = this.getWebContents()
    if (!webContents || !this.activeViewId) return
    const url = webContents.getURL()
    if (this.redactedValues?.viewId !== this.activeViewId || this.redactedValues.url !== url) {
      this.redactedValues = { viewId: this.activeViewId, url, nodeIds: new Set() }
    }
    this.redactedValues.nodeIds.add(backendNodeId)
  }

  private currentRedactions(webContents: Electron.WebContents): ReadonlySet<number> | undefined {
    if (!this.redactedValues) return undefined
    if (this.redactedValues.viewId !== this.activeViewId || this.redactedValues.url !== webContents.getURL()) {
      this.redactedValues = null
      return undefined
    }
    return this.redactedValues.nodeIds
  }

  private async fillElementWithFrames(uid: string, value: string): Promise<FieldReadBack> {
    const element = this.getElementByUid(uid)
    if (!element) {
      throw new Error(`Element not found: ${uid}`)
    }

    const webContents = this.getWebContents()
    if (!webContents) {
      throw new Error('No active browser view')
    }

    // Focus the element
    await focusElement(this.sendSnapshotCommand, element.backendNodeId)

    const resolved = await this.sendCDPCommand<{ object?: { objectId?: string } }>('DOM.resolveNode', { backendNodeId: element.backendNodeId })
    if (!resolved.object?.objectId) throw new Error(`Input element is unavailable: ${uid}`)
    try {
      const focused = await this.sendCDPCommand<{ result?: { value?: string } }>('Runtime.callFunctionOn', {
        objectId: resolved.object.objectId,
        functionDeclaration: SELECT_IF_FOCUSED,
        returnByValue: true,
      })
      if (focused.result?.value !== 'ok') {
        throw new Error(focused.result?.value === 'cross-origin-frame' ? CROSS_ORIGIN_FRAME_REFUSED : FOCUS_REFUSED)
      }
      await this.sendCDPCommand('Input.insertText', { text: value })
      const filled = await this.sendCDPCommand<{ result?: { value?: FieldReadBack } }>('Runtime.callFunctionOn', {
        objectId: resolved.object.objectId,
        functionDeclaration: READ_FILLED_VALUE,
        awaitPromise: true,
        returnByValue: true,
      })
      return filled.result?.value ?? { kind: 'unreadable' }
    } finally {
      if (!webContents.isDestroyed()) void webContents.debugger.sendCommand('Runtime.releaseObject', { objectId: resolved.object.objectId }).catch(error => {
        console.warn('[BrowserContext] Could not release an input node handle', { viewId: this.activeViewId }, error)
      })
    }
  }

  /**
   * Select an option from a combobox/select element
   * Aligned with chrome-devtools-mcp: selectOption in input.ts
   *
   * For combobox/select elements, the value is the text content of the option.
   * We need to find the matching option and get its actual DOM value.
   */
  async selectOption(uid: string, value: string): Promise<void> {
    return this.withPageFrames(() => this.selectOptionWithFrames(uid, value))
  }

  private async selectOptionWithFrames(uid: string, value: string): Promise<void> {
    const element = this.getElementByUid(uid)
    if (!element) {
      throw new Error(`Element not found: ${uid}`)
    }

    if (element.role !== 'combobox' && element.role !== 'listbox') {
      throw new Error(`Element is not a select/combobox: ${element.role}`)
    }

    // Find the option with matching text
    let optionFound = false
    for (const child of element.children || []) {
      if (child.role === 'option' && child.name === value) {
        optionFound = true

        // Get the option's DOM value via CDP
        const webContents = this.getWebContents()
        if (!webContents) {
          throw new Error('No active browser view')
        }

        try {
          // Resolve the option node to get its value property
          const resolveResponse = await this.sendCDPCommand<{
            object?: { objectId?: string }
          }>('DOM.resolveNode', {
            backendNodeId: child.backendNodeId
          })

          if (resolveResponse?.object?.objectId) {
            // Get the option's value property
            const valueResponse = await this.sendCDPCommand<{
              result?: { value?: string }
            }>('Runtime.callFunctionOn', {
              objectId: resolveResponse.object.objectId,
              functionDeclaration: 'function() { return this.value; }',
              returnByValue: true
            })

            const optionValue = valueResponse?.result?.value || value

            // Set the select element's value
            const parentResolve = await this.sendCDPCommand<{
              object?: { objectId?: string }
            }>('DOM.resolveNode', {
              backendNodeId: element.backendNodeId
            })

            if (parentResolve?.object?.objectId) {
              await this.sendCDPCommand('Runtime.callFunctionOn', {
                objectId: parentResolve.object.objectId,
                functionDeclaration: `function(val) {
                  this.value = val;
                  this.dispatchEvent(new Event('change', { bubbles: true }));
                  this.dispatchEvent(new Event('input', { bubbles: true }));
                }`,
                arguments: [{ value: optionValue }],
                awaitPromise: true
              })
            }
          }
        } catch (error) {
          console.error('[BrowserContext] Failed to select option:', error)
          throw error
        }
        break
      }
    }

    if (!optionFound) {
      throw new Error(`Could not find option with text "${value}"`)
    }
  }

  /**
   * Drag an element to another element
   */
  async dragElement(fromUid: string, toUid: string): Promise<void> {
    return this.withPageFrames(() => this.dragElementWithFrames(fromUid, toUid))
  }

  private async dragElementWithFrames(fromUid: string, toUid: string): Promise<void> {
    const fromElement = this.getElementByUid(fromUid)
    const toElement = this.getElementByUid(toUid)

    if (!fromElement) {
      throw new Error(`Source element not found: ${fromUid}`)
    }
    if (!toElement) {
      throw new Error(`Target element not found: ${toUid}`)
    }

    const webContents = this.getWebContents()
    if (!webContents) {
      throw new Error('No active browser view')
    }

    // Get bounding boxes
    const fromBox = await getElementBoundingBox(this.sendSnapshotCommand, fromElement.backendNodeId)
    const toBox = await getElementBoundingBox(this.sendSnapshotCommand, toElement.backendNodeId)

    if (!fromBox || !toBox) {
      throw new Error('Could not get element positions')
    }

    const fromX = fromBox.x + fromBox.width / 2
    const fromY = fromBox.y + fromBox.height / 2
    const toX = toBox.x + toBox.width / 2
    const toY = toBox.y + toBox.height / 2

    // Move to source element first so the browser registers hover state.
    // Without this, Electron's CDP bridge may not correctly associate the
    // subsequent mousePressed with the source element.
    await this.sendCDPCommand('Input.dispatchMouseEvent', {
      type: 'mouseMoved', x: fromX, y: fromY
    })

    // Press on source
    await this.sendCDPCommand('Input.dispatchMouseEvent', {
      type: 'mousePressed', x: fromX, y: fromY, button: 'left', clickCount: 1
    })

    // Move in steps for smooth drag.
    // A small delay between steps prevents Electron's CDP pipeline from
    // stalling when many Input.dispatchMouseEvent calls are queued rapidly.
    const steps = 10
    const stepDelay = 16 // ~one frame at 60fps
    for (let i = 1; i <= steps; i++) {
      const x = fromX + (toX - fromX) * (i / steps)
      const y = fromY + (toY - fromY) * (i / steps)
      await this.sendCDPCommand('Input.dispatchMouseEvent', {
        type: 'mouseMoved', x, y, button: 'left'
      })
      if (i < steps) {
        await new Promise(r => setTimeout(r, stepDelay))
      }
    }

    await this.sendCDPCommand('Input.dispatchMouseEvent', {
      type: 'mouseReleased', x: toX, y: toY, button: 'left', clickCount: 1
    })
  }

  // ============================================
  // Keyboard Input
  // ============================================

  /**
   * Press a keyboard key
   */
  async pressKey(key: string): Promise<void> {
    return this.withPageFrames(() => this.pressKeyWithFrames(key))
  }

  private async pressKeyWithFrames(key: string): Promise<void> {
    const keyInfo = parseKey(key)
    const contents = this.getWebContents()
    if (!contents) throw new Error('No active browser view')
    let navigating = false
    let downCompleted = false
    const onNavigation = (_event: Electron.Event, _url: string, isInPlace: boolean, isMainFrame: boolean) => {
      if (isMainFrame && !isInPlace) navigating = true
    }
    contents.on('did-start-navigation', onNavigation)
    try {
      await this.sendCDPCommand('Input.dispatchKeyEvent', { type: 'keyDown', ...keyInfo })
      downCompleted = true
      await this.sendCDPCommand('Input.dispatchKeyEvent', { type: 'keyUp', ...keyInfo })
    } catch (error) {
      const target = this.pageTarget.getStore()
      const delivered = downCompleted || target?.input?.isKeyPressed(keyInfo.code)
      const originalPage = target && this.pageContents(target.viewId) === contents && !contents.isDestroyed()
      // A submitted page can discard its key acknowledgement together with the old document.
      if (!navigating || !delivered || !originalPage || this.released || target.signal.aborted || Date.now() >= target.deadline) throw error
    } finally {
      contents.off('did-start-navigation', onNavigation)
    }
  }

  /**
   * Type text character by character
   */
  async typeText(text: string): Promise<void> {
    return this.withPageFrames(() => this.typeTextWithFrames(text))
  }

  private async typeTextWithFrames(text: string): Promise<void> {
    await this.sendCDPCommand('Input.insertText', { text })
  }

  // ============================================
  // Screenshot
  // ============================================

  // Claude Vision recommended max dimension (aligned with renderer imageProcessor.ts)
  private static readonly SCREENSHOT_MAX_DIMENSION = 1568
  // Default JPEG quality for API transmission (balanced size vs clarity)
  private static readonly SCREENSHOT_DEFAULT_QUALITY = 80

  /**
   * Capture a screenshot with automatic compression for API transmission.
   *
   * Compression pipeline:
   *   1. CDP captures as JPEG by default (not PNG) with quality 80
   *   2. If the captured image exceeds 1568px on either axis, it is
   *      resized via Electron nativeImage to fit within that bound
   *   3. Output is always JPEG unless the caller explicitly requests PNG
   *
   * This keeps each screenshot at ~150-400KB instead of 1-3MB,
   * preventing Anthropic API 6MB request-body limit from being hit.
   */
  async captureScreenshot(options?: BrowserScreenshotOptions): Promise<{ data: string; mimeType: string }> {
    return this.withPageFrames(() => this.captureScreenshotWithFrames(options), CDP_TIMEOUT + CAPTURE_PAGE_TIMEOUT)
  }

  private async captureScreenshotWithFrames(options?: BrowserScreenshotOptions): Promise<{ data: string; mimeType: string }> {
    // Default to jpeg for much smaller payloads (was 'png')
    const format = options?.format || 'jpeg'
    // Quality only applies to jpeg and webp, not png
    const quality = format === 'png'
      ? undefined
      : (options?.quality || BrowserContext.SCREENSHOT_DEFAULT_QUALITY)

    // If uid provided, capture specific element
    if (options?.uid) {
      const element = this.getElementByUid(options.uid)
      if (!element) {
        throw new Error(`Element not found: ${options.uid}`)
      }

      const webContents = this.getWebContents()
      if (!webContents) {
        throw new Error('No active browser view')
      }

      await scrollIntoView(this.sendSnapshotCommand, element.backendNodeId)
      const box = await getElementBoundingBox(this.sendSnapshotCommand, element.backendNodeId)

      if (box) {
        try {
          const response = await this.sendCDPCommand<{ data: string }>('Page.captureScreenshot', {
            format,
            quality,
            clip: {
              x: box.x,
              y: box.y,
              width: box.width,
              height: box.height,
              scale: 1
            }
          })

          return this.compressScreenshot(response.data, format)
        } catch (cdpError) {
          return this.captureViaFallback(webContents, cdpError, box)
        }
      }
    }

    // Full page or viewport screenshot
    const webContents = this.getWebContents()
    const params: Record<string, unknown> = { format, quality }

    if (options?.fullPage) {
      // Get full page dimensions
      const metrics = await this.sendCDPCommand<{
        contentSize: { width: number; height: number }
      }>('Page.getLayoutMetrics')

      params.clip = {
        x: 0,
        y: 0,
        width: metrics.contentSize.width,
        height: metrics.contentSize.height,
        scale: 1
      }
      params.captureBeyondViewport = true
    }

    try {
      const response = await this.sendCDPCommand<{ data: string }>('Page.captureScreenshot', params)
      return this.compressScreenshot(response.data, format)
    } catch (cdpError) {
      return this.captureViaFallback(webContents, cdpError)
    }
  }

  /**
   * Fallback for when CDP Page.captureScreenshot stalls because the view's
   * compositor produces no frame (hidden / occluded / off-screen — common for
   * background AI automation, and aggravated on Windows by native occlusion
   * tracking). webContents.capturePage() issues an active surface-copy request
   * rather than waiting for a new frame, so it succeeds where CDP hangs.
   *
   * Limitations: capturePage cannot reach beyond the visible viewport, so a
   * fullPage request degrades to the viewport area. If the fallback also fails,
   * the original CDP error is rethrown so callers report the real cause.
   */
  private async captureViaFallback(
    webContents: Electron.WebContents | null,
    cdpError: unknown,
    rect?: { x: number; y: number; width: number; height: number }
  ): Promise<{ data: string; mimeType: string }> {
    if (!webContents || this.released || this.getWebContents() !== webContents) throw cdpError

    try {
      const clip = rect
        ? {
            x: Math.round(rect.x),
            y: Math.round(rect.y),
            width: Math.round(rect.width),
            height: Math.round(rect.height)
          }
        : undefined

      const target = this.pageTarget.getStore()
      const remaining = (target?.deadline ?? Infinity) - Date.now()
      const image = await captureBrowserPage(webContents, clip, Math.min(CAPTURE_PAGE_TIMEOUT, Math.max(1, remaining)), {
        signal: target?.signal,
        deadline: target?.deadline,
      })

      if (image.isEmpty()) {
        throw new Error('capturePage returned an empty image')
      }

      console.warn(
        '[AI Browser] CDP screenshot failed, used capturePage fallback:',
        (cdpError as Error)?.message
      )
      return this.finalizeImage(image)
    } catch (fallbackError) {
      console.error('[AI Browser] Screenshot fallback (capturePage) also failed:', fallbackError)
      throw cdpError
    }
  }

  /**
   * Compress a raw CDP screenshot to fit within API size constraints.
   *
   * - Resizes if either dimension exceeds SCREENSHOT_MAX_DIMENSION (1568px)
   * - Converts to JPEG for consistent, compact output
   * - Falls back to original data if nativeImage processing fails
   */
  private compressScreenshot(
    base64Data: string,
    requestedFormat: string
  ): { data: string; mimeType: string } {
    try {
      const buf = Buffer.from(base64Data, 'base64')
      const img = nativeImage.createFromBuffer(buf)

      if (img.isEmpty()) {
        // nativeImage couldn't decode — return original data as-is
        return { data: base64Data, mimeType: this.getMimeType(requestedFormat) }
      }

      // Already JPEG and within size — return original bytes to avoid re-encode
      const { width, height } = img.getSize()
      const maxDim = BrowserContext.SCREENSHOT_MAX_DIMENSION
      if (requestedFormat === 'jpeg' && width <= maxDim && height <= maxDim) {
        return { data: base64Data, mimeType: 'image/jpeg' }
      }

      return this.finalizeImage(img)
    } catch (error) {
      // Compression failed — return original to avoid breaking the tool
      console.warn('[AI Browser] Screenshot compression failed, using original:', error)
      return { data: base64Data, mimeType: this.getMimeType(requestedFormat) }
    }
  }

  /**
   * Normalize a decoded image to JPEG output within the API size bound,
   * resizing if either dimension exceeds SCREENSHOT_MAX_DIMENSION. Shared by
   * the CDP compression path and the capturePage fallback.
   */
  private finalizeImage(img: Electron.NativeImage): { data: string; mimeType: string } {
    const { width, height } = img.getSize()
    const maxDim = BrowserContext.SCREENSHOT_MAX_DIMENSION

    if (width > maxDim || height > maxDim) {
      const ratio = Math.min(maxDim / width, maxDim / height)
      img = img.resize({
        width: Math.round(width * ratio),
        height: Math.round(height * ratio),
        quality: 'better'
      })
    }

    const jpegBuf = img.toJPEG(BrowserContext.SCREENSHOT_DEFAULT_QUALITY)
    return { data: jpegBuf.toString('base64'), mimeType: 'image/jpeg' }
  }

  private getMimeType(format: string): string {
    switch (format) {
      case 'jpeg': return 'image/jpeg'
      case 'webp': return 'image/webp'
      default: return 'image/png'
    }
  }

  // ============================================
  // Script Execution
  // ============================================

  /**
   * Evaluate JavaScript in the browser context
   */
  async evaluateScript<T = unknown>(script: string, args?: unknown[], timeout?: number): Promise<T> {
    return this.withPageFrames(() => this.evaluateScriptInPage<T>(script, args, timeout), timeout ?? CDP_TIMEOUT)
  }

  private async evaluateScriptInPage<T = unknown>(script: string, args?: unknown[], timeout?: number): Promise<T> {
    // Always wrap script in a function call so arrow functions are invoked
    let expression: string
    if (args && args.length > 0) {
      const argsStr = args.map(a => JSON.stringify(a)).join(', ')
      expression = `(${script})(${argsStr})`
    } else {
      expression = `(${script})()`
    }

    const response = await this.sendCDPCommand<{
      result: { value?: T; type: string; description?: string }
      exceptionDetails?: { exception?: { description?: string } }
    }>('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true
    }, timeout ?? CDP_TIMEOUT)

    if (response.exceptionDetails) {
      throw new Error(
        response.exceptionDetails.exception?.description || 'Script execution failed'
      )
    }

    return response.result.value as T
  }

  // ============================================
  // Page State
  // ============================================

  /**
   * Get current page information
   */
  async getPageInfo(): Promise<{
    url: string
    title: string
    viewport: { width: number; height: number }
  }> {
    const webContents = this.getWebContents()
    if (!webContents) {
      throw new Error('No active browser view')
    }

    const metrics = await this.sendCDPCommand<{
      layoutViewport: { clientWidth: number; clientHeight: number }
    }>('Page.getLayoutMetrics')

    return {
      url: webContents.getURL(),
      title: webContents.getTitle(),
      viewport: {
        width: metrics.layoutViewport.clientWidth,
        height: metrics.layoutViewport.clientHeight
      }
    }
  }

  // ============================================
  // Wait Utilities
  // ============================================

  /**
   * Wait for text to appear on the page.
   * Uses polling with an overall timeout guard.
   */
  async waitForText(text: string, timeout: number = WAIT_TIMEOUT): Promise<void> {
    return this.withPageFrames(() => this.waitForTextWithFrames(text, timeout), timeout)
  }

  private async waitForTextWithFrames(text: string, timeout: number = WAIT_TIMEOUT): Promise<void> {
    const target = this.pageTarget.getStore()
    const deadline = Math.min(Date.now() + timeout, target?.deadline ?? Infinity)
    const pollInterval = 500

    while (Date.now() < deadline) {
      try {
        const snapshot = await withTimeout(
          this.createSnapshot(),
          Math.min(CDP_TIMEOUT, deadline - Date.now()),
          'waitForText snapshot'
        )
        if (snapshot.format().includes(text)) {
          return
        }
      } catch (error) {
        if (this.released || target?.signal.aborted || (target && this.getWebContents() !== target.contents)) throw error
        // Snapshot may fail if page is navigating; ignore and retry
      }

      const remaining = deadline - Date.now()
      if (remaining <= 0) break
      await waitForPolling(Math.min(pollInterval, remaining), target?.signal)
    }

    throw new Error(`Timeout waiting for text: "${text}"`)
  }

  /**
   * Wait for an element matching a selector.
   * Uses polling with an overall timeout guard.
   */
  async waitForElement(selector: string, timeout: number = WAIT_TIMEOUT): Promise<void> {
    return this.withPageFrames(() => this.waitForElementWithFrames(selector, timeout), timeout)
  }

  private async waitForElementWithFrames(selector: string, timeout: number = WAIT_TIMEOUT): Promise<void> {
    const target = this.pageTarget.getStore()
    const deadline = Math.min(Date.now() + timeout, target?.deadline ?? Infinity)
    const pollInterval = 500

    while (Date.now() < deadline) {
      try {
        const result = await withTimeout(
          this.evaluateScriptInPage<boolean>(
            `() => !!document.querySelector(${JSON.stringify(selector)})`
          ),
          Math.min(CDP_TIMEOUT, deadline - Date.now()),
          'waitForElement evaluate'
        )
        if (result) {
          return
        }
      } catch (error) {
        if (this.released || target?.signal.aborted || (target && this.getWebContents() !== target.contents)) throw error
        // Ignore and retry
      }

      const remaining = deadline - Date.now()
      if (remaining <= 0) break
      await waitForPolling(Math.min(pollInterval, remaining), target?.signal)
    }

    throw new Error(`Timeout waiting for element: "${selector}"`)
  }

  /**
   * Wait for the active page to finish loading.
   * Uses event-based waiting instead of a busy-wait polling loop.
   */
  async waitForNavigation(timeout: number = NAVIGATION_TIMEOUT): Promise<void> {
    const viewId = this.activeViewId
    if (!viewId) throw new Error('No active browser view')

    const state = browserViewManager.getState(viewId)
    if (state && !state.isLoading) return

    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup()
        // Resolve instead of reject - the page may still be usable
        resolve()
      }, timeout)

      const check = () => {
        const s = browserViewManager.getState(viewId)
        if (!s || !s.isLoading) {
          cleanup()
          resolve()
        }
      }

      const interval = setInterval(check, 200)

      const cleanup = () => {
        clearTimeout(timer)
        clearInterval(interval)
      }
    })
  }

  // ============================================
  // Emulation
  // ============================================

  /**
   * Set viewport size via CDP Emulation domain
   */
  async setViewportSize(width: number, height: number): Promise<void> {
    await this.sendCDPCommand('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
      screenWidth: width,
      screenHeight: height
    })
  }

  // ============================================
  // Performance Tracing
  // ============================================

  // Standard trace categories (aligned with chrome-devtools-mcp)
  private static readonly TRACE_CATEGORIES = [
    '-*',
    'blink.console',
    'blink.user_timing',
    'devtools.timeline',
    'disabled-by-default-devtools.screenshot',
    'disabled-by-default-devtools.timeline',
    'disabled-by-default-devtools.timeline.invalidationTracking',
    'disabled-by-default-devtools.timeline.frame',
    'disabled-by-default-devtools.timeline.stack',
    'disabled-by-default-v8.cpu_profiler',
    'disabled-by-default-v8.cpu_profiler.hires',
    'latencyInfo',
    'loading',
    'disabled-by-default-lighthouse',
    'v8.execute',
    'v8'
  ]

  /**
   * Start performance tracing on the active page
   */
  async startPerformanceTrace(): Promise<void> {
    if (this.isTracing) {
      throw new Error('A performance trace is already running. Stop it first.')
    }
    await this.sendCDPCommand('Tracing.start', {
      categories: BrowserContext.TRACE_CATEGORIES.join(',')
    })
    this.isTracing = true
    this.traceStartTime = Date.now()
  }

  /**
   * Stop performance tracing and return duration + metrics
   */
  async stopPerformanceTrace(): Promise<{ duration: number; metrics: Record<string, number> }> {
    if (!this.isTracing) {
      throw new Error('No performance trace is running.')
    }
    await this.sendCDPCommand('Tracing.end')
    this.isTracing = false
    const duration = Date.now() - this.traceStartTime
    const metrics = await this.getPerformanceMetrics()
    return { duration, metrics }
  }

  /**
   * Whether a trace is currently running
   */
  isPerformanceTracing(): boolean {
    return this.isTracing
  }

  /**
   * Get CDP Performance.getMetrics as a key-value map
   */
  async getPerformanceMetrics(): Promise<Record<string, number>> {
    try {
      const result = await this.sendCDPCommand<{
        metrics: Array<{ name: string; value: number }>
      }>('Performance.getMetrics')
      const map: Record<string, number> = {}
      for (const m of result.metrics) {
        map[m.name] = m.value
      }
      return map
    } catch {
      return {}
    }
  }

  /**
   * Get the current page URL
   */
  getPageUrl(): string {
    const webContents = this.getWebContents()
    if (!webContents) throw new Error('No active browser view')
    return webContents.getURL()
  }

  // ============================================
  // Monitoring Control
  // ============================================

  /**
   * Enable all monitoring features
   */
  private async enableMonitoring(): Promise<void> {
    await this.enableNetworkMonitoring()
    await this.enableConsoleMonitoring()
    await this.enablePageDomain()
  }

  /**
   * Disable all monitoring features and cleanup debugger resources
   */
  private disableMonitoring(): void {
    const webContents = this.getWebContents()
    if (webContents && !webContents.isDestroyed()) {
      try {
        webContents.debugger.off('message', this.handleCDPMessage)
      } catch (_e) {
        // Listener may already be removed
      }

      try {
        if (this.networkEnabled) {
          webContents.debugger.sendCommand('Network.disable').catch(() => {})
        }
        if (this.consoleEnabled) {
          webContents.debugger.sendCommand('Runtime.disable').catch(() => {})
        }
        if (this.pageEnabled && !retainsBrowserDebugger(webContents)) {
          webContents.debugger.sendCommand('Page.disable').catch(() => {})
        }
      } catch (_e) {
        // Ignore errors during domain disable
      }

      try {
        if (!retainsBrowserDebugger(webContents)) webContents.debugger.detach()
      } catch (_e) {
        // Already detached or not attached
      }
    }

    this.networkEnabled = false
    this.consoleEnabled = false
    this.pageEnabled = false
    this.isTracing = false
    this.clearNetworkRequests()
    this.clearConsoleMessages()
  }

  /**
   * Register a view as owned by this context (for scoped cleanup).
   * Only applies to scoped (automation) contexts and to pages the hidden host
   * had to take (see `openPage`) — the interactive browser is otherwise
   * excluded so that normal user browsing is unaffected.
   *
   * Such views are muted, have autoplay blocked, and report
   * visibilityState='visible' regardless of the parent window's actual
   * visibility. This prevents sites like Xiaohongshu from detecting the
   * Electron window is in the background and auto-closing UI overlays
   * (e.g. comment input popups) via visibilitychange events.
   *
   * Two-layer media suppression (per-WebContents, not session-wide):
   *   1. Document layer — Page.addScriptToEvaluateOnNewDocument runs before any page
   *                       script, locking down HTMLMediaElement.autoplay and pausing
   *                       media on DOMContentLoaded (no race condition)
   *   2. Audio layer    — setAudioMuted(true) silences any audio that slips through
   */
  trackView(viewId: string): void {
    if (this.trackedViewIds.has(viewId)) return
    this.trackedViewIds.add(viewId)
    if (!this.ownedViewIds.has(viewId)) this.ownedViewIds.add(viewId)
    // Claim it app-wide too, so the user's own browser can tell this tab is an
    // automation's and leave it alone.
    if (this._isScoped) automationOwnedViewIds.add(viewId)

    const wc = browserViewManager.getWebContents(viewId)
    if (!wc) return

    // Register webContents for download routing (both scoped and global contexts).
    // This enables the session-level will-download handler to route AI downloads
    // to the correct BrowserContext for silent saving.
    registerWebContentsForDownload(wc.id, this)

    // Media suppression is for automation (scoped) contexts, and for a page the
    // hidden host had to take, which nothing can show or stop. The interactive
    // browser otherwise keeps normal autoplay.
    if (!this._isScoped && !backgroundOnlyViewIds.has(viewId)) return

    // Layer 2: mute audio output
    wc.setAudioMuted(true)

    // Layer 1: document-level startup script (no race condition).
    // Page.addScriptToEvaluateOnNewDocument executes before any page JS on
    // every navigation, so autoplay is blocked from the very first frame.
    const startupScript = `
      (function() {
        // Visibility: report 'visible' so sites don't collapse UI overlays
        // when the Electron window is in the background.
        Object.defineProperty(document, 'visibilityState', { get: function() { return 'visible'; }, configurable: true });
        Object.defineProperty(document, 'hidden', { get: function() { return false; }, configurable: true });

        // Autoplay: intercept the property at the prototype level so that any
        // assignment of autoplay=true on any current or future media element
        // is silently dropped.
        Object.defineProperty(HTMLMediaElement.prototype, 'autoplay', {
          get: function() { return false; },
          set: function() { /* block all autoplay */ },
          configurable: true
        });

        // Pause any media that already exists or gets added to the DOM.
        function pauseAll(root) {
          root.querySelectorAll('video, audio').forEach(function(el) { el.pause(); });
        }
        document.addEventListener('DOMContentLoaded', function() { pauseAll(document); }, true);
        var obs = new MutationObserver(function(mutations) {
          mutations.forEach(function(m) {
            m.addedNodes.forEach(function(n) {
              if (n.nodeType !== 1) return;
              if (n.tagName === 'VIDEO' || n.tagName === 'AUDIO') n.pause();
              else if (n.querySelectorAll) pauseAll(n);
            });
          });
        });
        // Observer starts immediately; document.body may not exist yet in
        // very early scripts, so defer to documentElement as fallback.
        var target = document.body || document.documentElement;
        if (target) obs.observe(target, { childList: true, subtree: true });
      })();
    `

    try { wc.debugger.attach('1.3') } catch (_) { /* already attached */ }
    wc.debugger.sendCommand('Page.addScriptToEvaluateOnNewDocument', { source: startupScript }).catch(() => {})
    // Apply immediately for the page that is already loaded when trackView is called.
    wc.executeJavaScript(startupScript).catch(() => {})
  }

  /**
   * Let go of this context WITHOUT closing the tabs it opened.
   *
   * For an automation, closing its tabs on the way out is correct — nobody else
   * was ever going to use them. For a conversation driving the user's own
   * browser it is the opposite: those tabs are the user's, still on screen, and
   * ending the conversation must not sweep them away. So the two endings are
   * separate calls rather than one with a flag, because getting it wrong is
   * silent and destroys the user's work.
   */
  release(): void {
    this.released = true
    this.cancelPageOperations()
    this.disableMonitoring()

    // Hand the tabs back before forgetting them. Download routing is keyed by
    // WebContents, so a tab left registered to a released context keeps sending
    // the USER's own downloads to the AI's download folder — silently, on a tab
    // that outlives the conversation and looks like any other.
    for (const viewId of this.ownedViewIds) {
      if (this.spaceId && this.isWatchable(viewId) && !this.reservedViewIds.has(viewId) && browserViewManager.getState(viewId)) {
        releasedPageSpaces.set(viewId, this.spaceId)
      }
      browserViewManager.releaseOwner(viewId, this.pageOwner)
      const wc = browserViewManager.getWebContents(viewId)
      if (wc && !wc.isDestroyed()) {
        unregisterWebContentsForDownload(wc.id)
      }
    }
    // A page only the hidden host could open is not one the user can keep:
    // nothing can show it, so it would outlive the conversation unseen.
    const unseen = [...this.ownedViewIds].filter(viewId => backgroundOnlyViewIds.has(viewId))

    for (const waiter of this.pendingDownloadResolvers) {
      clearTimeout(waiter.timer)
      waiter.reject(new Error('Context released'))
    }
    this.pendingDownloadResolvers = []
    this.downloads.clear()
    for (const viewId of this.ownedViewIds) automationOwnedViewIds.delete(viewId)
    for (const viewId of this.reservedViewIds) automationOwnedViewIds.delete(viewId)
    this.forgetPopups()
    this.ownedViewIds.clear()
    this.reservedViewIds.clear()
    this.trackedViewIds.clear()
    this.activeViewId = null
    this.lastSnapshot = null
    this.snapshotContents = null
    this.workDir = undefined
    liveContexts.delete(this)
    for (const viewId of unseen) browserViewManager.destroy(viewId)
    this.announceReleased()
  }

  /**
   * Tell the renderer this conversation holds no page any more. Its surviving
   * pages would otherwise still be listed (and stoppable) as its own after they
   * became the user's, and its stale pointer would keep hiding another
   * conversation's page as "in use".
   */
  private announceReleased(): void {
    // Not gated on hasUi: an offscreen context's prompt reached the user too.
    abandonCredentialRequestsForConversation(this.conversationId)
    if (!this.hasUi || !this.conversationId) return
    emitBrowserConversationReleased({ conversationId: this.conversationId })
  }

  /**
   * Close every page this context opened and forget where it was, and stay
   * usable: the next page opens fresh.
   *
   * This is the end of a turn, not of the context. The tools an engine session
   * holds were built around this very object and serve every later turn of
   * that session, so the pages can go while the context cannot — a context
   * ended for good (`destroy`) under a live session leaves that session's
   * browser refusing every call until the session itself is gone.
   */
  closePages(): void {
    this.cancelPageOperations()
    this.disableMonitoring()
    this.forgetOwnedPages('Browser pages closed')
  }

  /**
   * Unregister, close and drop the pages this context opened. Download waiters
   * are rejected with `reason`.
   */
  private forgetOwnedPages(reason: string): void {
    // Unregister webContents from download routing before destroying views
    for (const viewId of this.ownedViewIds) {
      const wc = browserViewManager.getWebContents(viewId)
      if (wc && !wc.isDestroyed()) {
        unregisterWebContentsForDownload(wc.id)
      }
    }

    // Reject any pending download waiters
    for (const waiter of this.pendingDownloadResolvers) {
      clearTimeout(waiter.timer)
      waiter.reject(new Error(reason))
    }
    this.pendingDownloadResolvers = []
    this.downloads.clear()

    // Destroy owned views (scoped contexts only -- singleton has no owned views)
    for (const viewId of this.ownedViewIds) {
      automationOwnedViewIds.delete(viewId)
      try {
        browserViewManager.destroy(viewId)
      } catch (_e) {
        // View may already be destroyed
      }
    }
    for (const viewId of this.ownedViewIds) automationOwnedViewIds.delete(viewId)
    for (const viewId of this.reservedViewIds) automationOwnedViewIds.delete(viewId)
    this.forgetPopups()
    this.ownedViewIds.clear()
    this.reservedViewIds.clear()
    this.trackedViewIds.clear()

    this.activeViewId = null
    this.lastSnapshot = null
    this.snapshotContents = null
  }

  /**
   * End this context for good: close the pages it opened and refuse every
   * later call. Only for a context no engine session can still reach through
   * its tools; see `closePages` for the end of a turn.
   */
  destroy(): void {
    this.released = true
    this.cancelPageOperations()
    this.disableMonitoring()
    this.forgetOwnedPages('Context destroyed')
    this.workDir = undefined
    liveContexts.delete(this)
    this.announceReleased()
  }
}

// ============================================
// Key Parsing Utility
// ============================================

/**
 * Parse a key string into CDP key event parameters
 */
function parseKey(key: string): {
  key: string
  code: string
  modifiers?: number
  text?: string
} {
  // Handle special keys
  const specialKeys: Record<string, { key: string; code: string }> = {
    'Enter': { key: 'Enter', code: 'Enter' },
    'Tab': { key: 'Tab', code: 'Tab' },
    'Escape': { key: 'Escape', code: 'Escape' },
    'Backspace': { key: 'Backspace', code: 'Backspace' },
    'Delete': { key: 'Delete', code: 'Delete' },
    'ArrowUp': { key: 'ArrowUp', code: 'ArrowUp' },
    'ArrowDown': { key: 'ArrowDown', code: 'ArrowDown' },
    'ArrowLeft': { key: 'ArrowLeft', code: 'ArrowLeft' },
    'ArrowRight': { key: 'ArrowRight', code: 'ArrowRight' },
    'Home': { key: 'Home', code: 'Home' },
    'End': { key: 'End', code: 'End' },
    'PageUp': { key: 'PageUp', code: 'PageUp' },
    'PageDown': { key: 'PageDown', code: 'PageDown' },
    'Space': { key: ' ', code: 'Space' },
  }

  // Check for modifier+key combinations (e.g., "Control+a", "Shift+Tab")
  const parts = key.split('+')
  let modifiers = 0
  let actualKey = key

  if (parts.length > 1) {
    actualKey = parts[parts.length - 1]
    for (let i = 0; i < parts.length - 1; i++) {
      const mod = parts[i].toLowerCase()
      if (mod === 'control' || mod === 'ctrl') modifiers |= 2
      if (mod === 'shift') modifiers |= 8
      if (mod === 'alt') modifiers |= 1
      if (mod === 'meta' || mod === 'cmd' || mod === 'command') modifiers |= 4
    }
  }

  if (specialKeys[actualKey]) {
    return {
      ...specialKeys[actualKey],
      modifiers: modifiers || undefined
    }
  }

  // Regular character key
  return {
    key: actualKey,
    code: actualKey.length === 1 ? `Key${actualKey.toUpperCase()}` : actualKey,
    text: actualKey,
    modifiers: modifiers || undefined
  }
}

export interface ScopedBrowserContextOptions {
  /**
   * The chat or desktop run whose live view shows these pages, and its space.
   * Only with it do the pages open in the main window and reach the renderer;
   * without it they stay in the hidden host and nothing about them is announced.
   */
  liveView?: { conversationId: string; spaceId: string }
}

/**
 * Create a scoped BrowserContext for an automation run or a digital-human chat.
 *
 * A scoped context has its own activeViewId tracking (isolated from the global
 * singleton and other scoped contexts) but shares the same browserViewManager
 * and therefore the same Electron session (persist:browser) and cookies.
 *
 * Lifecycle: create before the run, call `destroy()` after the run.
 * `destroy()` also cleans up pages created during the scope.
 *
 * Give it a `liveView` only when someone can open the pages while they run:
 * whether anyone can watch is what decides the host, never whether the caller
 * happens to have a conversation id.
 */
export function createScopedBrowserContext(options: ScopedBrowserContextOptions = {}): BrowserContext {
  const scoped = new BrowserContext(options.liveView)
  scoped.markAsScoped(options.liveView !== undefined)
  return scoped
}

/**
 * One interactive context per conversation, all sharing the user's tabs.
 *
 * "Which tab am I on" is per conversation; the tabs themselves are the user's
 * and shared. Every conversation used to share ONE pointer, so a navigation in
 * one silently retargeted the next tool call of another — no select needed, no
 * error, just the wrong page. Splitting only the pointer fixes that without
 * walling conversations off from the browser the user actually has open.
 *
 * NOT scoped: these must keep seeing the user's tabs (answering "what is on the
 * page I have open" is the point). Only automations get their own tab set.
 */
const interactiveContexts = new Map<string, BrowserContext>()

export function getInteractiveBrowserContext(conversationId: string, spaceId?: string): BrowserContext {
  const existing = interactiveContexts.get(conversationId)
  if (existing) return existing
  const created = new BrowserContext({ conversationId, spaceId })
  interactiveContexts.set(conversationId, created)
  return created
}

/**
 * Drop a conversation's context when its agent session goes away. Releases
 * rather than destroys: the tabs belong to the user and stay open.
 */
export function releaseInteractiveBrowserContext(conversationId: string): void {
  const ctx = interactiveContexts.get(conversationId)
  if (!ctx) return
  interactiveContexts.delete(conversationId)
  ctx.release()
}

// Singleton instance (used for interactive user-facing browser)
export const browserContext = new BrowserContext()

/**		      	    				  	  	  	 		 		       	 	 	         	 	    					 
 * Halo - Main App Component
 */

import { useEffect, useRef, useState, useCallback, Suspense, lazy } from 'react'
import { useAppStore } from './stores/app.store'
import { useChatStore, initChatMemoryPressureListener } from './stores/chat.store'
import { useOnboardingStore } from './stores/onboarding.store'
import { initAIBrowserStoreListeners, useOldestCredentialRequest } from './stores/ai-browser.store'
import { initTerminalStoreListeners } from './stores/terminal.store'
import { startAIWorkTabs } from './services/ai-work-tabs'
import { startCanvasShowHandler } from './services/canvas-show-handler'
import { initGoalStoreListeners } from './stores/goal.store'
import { initPerfStoreListeners } from './stores/perf.store'
import { useSpaceStore } from './stores/space.store'
import { useSearchStore } from './stores/search.store'
import { useAppsStore } from './stores/apps.store'
import { useAppsPageStore } from './stores/apps-page.store'
import { useToolsetsStore, type ToolsetsChangedEvent, type ToolsetsRequestedEvent } from './stores/toolsets.store'
import { useTlonStore } from './stores/tlon.store'
import { SetupPage } from './pages/SetupPage'
import { GitBashSetupPage } from './pages/GitBashSetupPage'
import { ServerConnectPage } from './pages/ServerConnectPage'
import type { ServerAddedInfo } from './pages/ServerConnectPage'
import { ServerListPage } from './pages/ServerListPage'
import { useServerStore } from './stores/server.store'
import type { ServerEntry } from './stores/server.store'
import { clearPendingServerUrl, setAuthToken } from './api/transport'
import { SearchPanel } from './components/search/SearchPanel'
import { SearchHighlightBar } from './components/search/SearchHighlightBar'
import { OnboardingOverlay } from './components/onboarding'
import { UpdateNotification } from './components/updater/UpdateNotification'
import { NotificationToast } from './components/notification/NotificationToast'
import { CredentialAlertBanner } from './components/settings/CredentialAlertBanner'
import { ConfigUnreadableBanner } from './components/settings/ConfigUnreadableBanner'
import { NavRail } from './components/layout/NavRail'
import { HeaderShell, usePlatform } from './components/layout/Header'
import { macTrafficLightGeometry } from '../shared/constants/mac-traffic-lights'
import { TaskPanel } from './components/layout/TaskPanel'
import { useTaskPanelStore } from './stores/taskPanel.store'
import { useNotificationStore } from './stores/notification.store'
import { api } from './api'
import { syncStatusBarStyle } from './api/safe-area'
import { isCapacitor, isElectron, isRelayAppShell, onEvent } from './api/transport'
import { getRelaySession, getRelayManageUrl } from './api/device-directory.api'
import { mountWatermark } from './watermark'
import { useTelemetry } from './hooks/useTelemetry'
import { useWsRecovery } from './hooks/useWsRecovery'
import type { WsConnectionState } from './api/transport'
import { useTranslation } from './i18n'
import type { AgentEventBase, Thought, ToolCall, AgentErrorType, WorkDirIssue, Question, McpServerStatus, AppView } from './types'
import type { SessionInitInfo } from './types/slash-command'
import type { IngestProgressEvent } from '../shared/types/tlon'
import type { ToastPayload } from '../shared/types/notification'
import type { ApiRetryState } from '../shared/types/api-retry'
import { openWorkNotification, type WorkNavigationTarget } from './utils/people-navigation'
import { openSearchResultConversation } from './utils/conversation-navigation'
import { useTeamStore } from './stores/team.store'
import { canvasLifecycle } from './services/canvas-lifecycle'
import { mountBrowserHost } from './browser-host'
import { dismissBootSplash } from './lib/boot-splash'
import { trackNavigate } from './services/home-telemetry'
import type { TeamUpdatedEvent, TeamBlackboardEvent, TeamMessageEvent, TeamPresenceEvent, TeamOfficeStatusEvent } from '../shared/apps/team-types'

// Lazy load heavy page components for better initial load performance
// These pages contain complex components (chat, markdown, code highlighting, etc.)
const SpacePage = lazy(() => import('./pages/SpacePage').then(m => ({ default: m.SpacePage })))
const SettingsPage = lazy(() => import('./pages/SettingsPage').then(m => ({ default: m.SettingsPage })))
const AppsPage = lazy(() => import('./pages/AppsPage').then(m => ({ default: m.AppsPage })))
const TlonPage = lazy(() => import('./pages/TlonPage').then(m => ({ default: m.TlonPage })))
const StorePage = lazy(() => import('./pages/StorePage').then(m => ({ default: m.StorePage })))
const SpacesPage = lazy(() => import('./pages/SpacesPage').then(m => ({ default: m.SpacesPage })))
const BrowserCredentialPrompt = lazy(() => import('./components/tool/BrowserCredentialPrompt').then(m => ({ default: m.BrowserCredentialPrompt })))

function RemoteBrowserPrompt() {
  const request = useOldestCredentialRequest()
  return request ? <Suspense fallback={null}><BrowserCredentialPrompt request={request} /></Suspense> : null
}

// Views that render inside the persistent shell (rail visible). Pre-app
// screens (setup/server connect/...) render full-bleed without it.
const RAIL_VIEWS: AppView[] = ['space', 'settings', 'apps', 'tlon', 'store', 'spaces']

// Sits next to the current page inside its Suspense boundary, so it mounts
// once that page has rendered, never while only its loading fallback shows.
function BootSplashRelease() {
  useEffect(() => dismissBootSplash(), [])
  return null
}

// Page loading fallback - minimal spinner that matches app style
function PageLoader() {
  const { t } = useTranslation()
  return (
    <div className="h-full w-full flex items-center justify-center bg-background">
      <div className="flex flex-col items-center gap-4">
        <div className="w-8 h-8 border-2 border-primary/30 border-t-primary rounded-full animate-spin" />
        <span className="text-sm text-muted-foreground">{t('Loading...')}</span>
      </div>
    </div>
  )
}

/**
 * Resolves an HSL CSS variable (e.g. "220 14% 11%", the format every color
 * token in globals.css uses) to a hex string. Electron's titleBarOverlay
 * (Windows/Linux) needs a literal opaque color — it can't read CSS
 * variables from the main process — so this reads the same `--background`/
 * `--foreground` the header itself renders with, instead of a hand-picked
 * hex that can silently drift from the actual token values.
 */
function cssHslVarToHex(varName: string): string {
  const raw = getComputedStyle(document.documentElement).getPropertyValue(varName).trim()
  const [h, s, l] = raw.split(/\s+/).map(v => parseFloat(v))
  const a = (s / 100) * Math.min(l / 100, 1 - l / 100)
  const channel = (n: number) => {
    const k = (n + h / 30) % 12
    const v = l / 100 - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))
    return Math.round(255 * v).toString(16).padStart(2, '0')
  }
  return `#${channel(0)}${channel(8)}${channel(4)}`
}

type ThemeSetting = 'light' | 'dark' | 'system'

// Read by index.html's anti-flash script before any of this code runs.
const THEME_STORAGE_KEY = 'halo-theme'

/** The theme index.html booted the page with. */
function storedTheme(): ThemeSetting {
  try {
    const value = localStorage.getItem(THEME_STORAGE_KEY)
    if (value === 'light' || value === 'dark' || value === 'system') return value
  } catch { /* storage unavailable */ }
  return 'system'
}

// Apply theme to document and sync to localStorage (for anti-flash on reload)
function applyTheme(theme: ThemeSetting) {
  const root = document.documentElement

  // Save to localStorage for anti-flash script
  try {
    localStorage.setItem(THEME_STORAGE_KEY, theme)
  } catch (e) { /* ignore */ }

  let isDark: boolean
  if (theme === 'system') {
    isDark = window.matchMedia('(prefers-color-scheme: dark)').matches
    root.classList.toggle('light', !isDark)
  } else {
    isDark = theme === 'dark'
    root.classList.toggle('light', theme === 'light')
  }
  root.classList.toggle('theme-dark', isDark)

  // Update titleBarOverlay colors (Windows/Linux only) — read back the
  // header's own tokens now that .light was just toggled above, so the
  // overlay matches the header exactly in both themes.
  api.setTitleBarOverlay({
    color: cssHslVarToHex('--background'),
    symbolColor: cssHslVarToHex('--foreground')
  }).catch(() => {
    // Ignore errors - may not be supported on current platform
  })
}

// Draggable strip holding the macOS traffic lights on views without the rail,
// with the same margin below the lights as above them.
const macLights = macTrafficLightGeometry(globalThis.window?.platform?.systemVersion)
const MAC_WINDOW_CONTROLS_BAND_PX = macLights.bottom + macLights.position.y

export default function App() {
  const browserHostRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!window.halo?.browserHostReady || !browserHostRef.current) return
    const host = mountBrowserHost(browserHostRef.current, window.halo)
    return () => host.dispose()
  }, [])

  const { t } = useTranslation()
  const { view, config, initialize, setMcpStatus, navigate, completeDeferredGitBashCheck, completeGitBashSetup } = useAppStore()
  const isTaskPanelOpen = useTaskPanelStore(s => s.isOpen)
  const platform = usePlatform()
  const isMacElectron = isElectron() && platform.isMac
  // Per-field subscriptions, not the whole store: this is the app root, and the
  // chat store commits once per streaming token for every conversation in the
  // app (digital humans and team members included). A whole-store subscription
  // here re-rendered the entire tree at token rate.
  const handleAgentInputArrived = useChatStore(s => s.handleAgentInputArrived)
  const handleAgentInputStopped = useChatStore(s => s.handleAgentInputStopped)
  const handleAgentMessage = useChatStore(s => s.handleAgentMessage)
  const handleAgentToolCall = useChatStore(s => s.handleAgentToolCall)
  const handleAgentToolResult = useChatStore(s => s.handleAgentToolResult)
  const handleAgentError = useChatStore(s => s.handleAgentError)
  const handleAgentComplete = useChatStore(s => s.handleAgentComplete)
  const handleAgentThought = useChatStore(s => s.handleAgentThought)
  const handleAgentThoughtDelta = useChatStore(s => s.handleAgentThoughtDelta)
  const handleAgentCompact = useChatStore(s => s.handleAgentCompact)
  const handleAgentApiRetry = useChatStore(s => s.handleAgentApiRetry)
  const handleAgentSessionInfo = useChatStore(s => s.handleAgentSessionInfo)
  const handleAgentTurnStart = useChatStore(s => s.handleAgentTurnStart)
  const handleAskQuestion = useChatStore(s => s.handleAskQuestion)
  const currentSpaceId = useChatStore(s => s.currentSpaceId)
  const setChatCurrentSpace = useChatStore(s => s.setCurrentSpace)
  const { initialize: initializeOnboarding } = useOnboardingStore()
  const { isSearchOpen, closeSearch } = useSearchStore()

  // Telemetry: session lifecycle + page views (fire-and-forget)
  useTelemetry(view)

  // Apps system real-time event handlers — accessed via getState() inside
  // useEffect so the listener refs stay stable and never re-subscribe.
  const { setInitialAppId } = useAppsPageStore()

  // For search result navigation
  const { spaces, haloSpace, setCurrentSpace: setSpaceStoreCurrentSpace, refreshCurrentSpace } = useSpaceStore()

  // Expose the persistent display scale as a CSS variable so layout that must
  // clear the non-scaling native window chrome (macOS traffic lights) can
  // compensate — reserved space in real pixels then stays constant across zoom.
  useEffect(() => {
    if (!isElectron()) return
    const apply = (s: number) => document.documentElement.style.setProperty('--display-scale', String(s))
    void window.halo?.getDisplayScale?.().then((r) => {
      if (r?.success && typeof r.data === 'number') apply(r.data)
    })
    return window.halo?.onDisplayScale?.((s) => apply(s))
  }, [])

  // Initialize app on mount - wait for backend extended services to be ready
  // Uses Pull+Push pattern for reliable initialization:
  // - Pull: Query status immediately (handles HMR, error recovery - 0ms delay)
  // - Push: Listen for event (normal startup flow)
  // - Timeout: Fallback protection if something goes wrong
  useEffect(() => {
    // Capacitor mode: skip Electron bootstrap flow entirely.
    // Initialization is triggered after the user selects a server from the list.
    if (isCapacitor()) {
      // Hydrate server store first — this pushes active URL + token to transport
      useServerStore.getState().hydrate()
      const savedUrl = api.restoreServerUrl()
      const hasToken = api.isAuthenticated()
      if (savedUrl && hasToken) {
        // Has saved connection — try to initialize immediately
        console.log('[App] Capacitor: saved connection found, initializing...')
        initialize().then(() => initializeOnboarding())
      } else {
        // No saved connection — check if we have servers in the list
        const { servers } = useServerStore.getState()
        if (servers.length > 0) {
          console.log('[App] Capacitor: servers exist but no active, showing server list')
          navigate('serverList')
        } else {
          console.log('[App] Capacitor: no servers, showing ServerConnect')
          navigate('serverConnect')
        }
      }
      return
    }

    // Relay web mode: same app-shell flow as Capacitor. The relay marked this
    // document (window.__HALO_RELAY__), so offer the mobile server list /
    // connect flow instead of dropping straight into the desktop UI. Device
    // routing is relay-side (session cookie); authenticated sessions connect
    // straight through to the routed desktop.
    if (isRelayAppShell()) {
      if (api.isAuthenticated()) {
        console.log('[App] Relay: authenticated, initializing on routed device...')
        initialize().then(() => initializeOnboarding())
      } else {
        // No usable session on this device — hand the user to the
        // provider's manage page (list / switch / pair live there).
        const manage = getRelayManageUrl()
        if (manage) { location.replace(manage); return }
        navigate('serverList')
      }
      // App-side watermark: the relay provides identity via its session
      // endpoint (data only — the relay never injects markup or code into
      // tunneled pages); the app renders the overlay itself.
      getRelaySession().then((session) => {
        if (session) mountWatermark(session.watermark)
      })
      // Mark the SPA for the relay-injected floating switcher: gate pages
      // (no SPA) auto-open the fab panel instead. The fab's gear now always
      // navigates to the relay's own manage page (pairing/unbinding live
      // there), so no SPA event listener is needed.
      ;(window as any).__HALO_RELAY_SPA__ = true
    }

    let initialized = false
    const startTime = Date.now()
    console.log('[App] Mounted, initializing with Pull+Push pattern...')

    const doInit = async (trigger: 'query' | 'event' | 'timeout') => {
      if (initialized) return
      initialized = true

      const waitTime = Date.now() - startTime
      console.log(`[App] Starting initialization (trigger: ${trigger}, waited: ${waitTime}ms)`)

      await initialize()
      // Initialize onboarding after app config is loaded
      await initializeOnboarding()
    }

    // 1. Pull: Query current status immediately
    // This handles HMR reload and error recovery scenarios where event was already sent
    api.getBootstrapStatus().then(status => {
      if (status.extendedReady) {
        console.log('[App] Bootstrap status: already ready, initializing immediately')
        doInit('query')
      } else {
        console.log('[App] Bootstrap status: not ready, waiting for event...')
      }
    }).catch(err => {
      console.warn('[App] Failed to query bootstrap status:', err)
    })

    // 2. Push: Listen for extended services ready event from main process
    // This is the normal startup flow for fresh app launch
    const unsubscribe = api.onBootstrapExtendedReady((data) => {
      console.log('[App] Received bootstrap:extended-ready', data)
      if (!initialized) {
        // Normal path: extended services ready before timeout
        doInit('event')
      } else {
        // Timeout already fired and initialize() ran. Extended services are now ready,
        // so complete any deferred checks (e.g. git-bash on Windows) that failed
        // because IPC handlers weren't registered yet during the timeout-triggered init.
        console.log('[App] Extended ready after timeout, completing deferred checks...')
        completeDeferredGitBashCheck()
      }
    })

    // 3. Timeout: Fallback protection if something goes wrong
    // Reduced to 5s since we now have Pull mechanism as primary fast path
    const fallbackTimeout = setTimeout(() => {
      if (!initialized) {
        console.warn('[App] Bootstrap timeout after 5000ms, force initializing...')
        doInit('timeout')
      }
    }, 5000)

    return () => {
      unsubscribe()
      clearTimeout(fallbackTimeout)
    }
  }, [initialize, initializeOnboarding, completeDeferredGitBashCheck, navigate])

  // Theme switching. Until config has loaded, keep the theme the page booted
  // with: assuming 'system' meanwhile flipped anyone whose chosen theme differs
  // from the OS's to the other theme for the first moments of every launch.
  const configTheme = config ? (config.appearance?.theme || 'system') : null
  useEffect(() => {
    const theme = configTheme ?? storedTheme()
    applyTheme(theme)

    // Resolve effective dark/light for the status bar.
    const systemPrefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches
    const isDark = theme === 'dark' || (theme === 'system' && systemPrefersDark)

    // Sync status bar style with theme (Capacitor mobile only). No-op elsewhere.
    void syncStatusBarStyle(isDark)

    // Listen for system theme changes when using 'system' mode
    if (theme === 'system') {
      const mediaQuery = window.matchMedia('(prefers-color-scheme: dark)')
      const handleChange = () => {
        applyTheme('system')
        void syncStatusBarStyle(mediaQuery.matches)
      }
      mediaQuery.addEventListener('change', handleChange)
      return () => mediaQuery.removeEventListener('change', handleChange)
    }
  }, [configTheme])

  // WebSocket connection state for reconnection banner
  const [wsState, setWsState] = useState<WsConnectionState>('connected')

  // Connect WebSocket for remote / Capacitor mode
  useEffect(() => {
    if (api.isRemoteMode() || api.isCapacitorMode()) {
      console.log('[App] Remote/Capacitor mode detected, connecting WebSocket...')
      api.connectWebSocket()
    }
  }, [])

  // Track WebSocket connection state for reconnection banner (remote/Capacitor only)
  useEffect(() => {
    if (!api.isRemoteMode() && !api.isCapacitorMode()) return
    const unsub = api.onWsStateChange((state: WsConnectionState) => {
      setWsState(state)
    })
    return unsub
  }, [])

  // Main refreshes model lists on its own (startup, focus, wake, a picker
  // opening); every window and remote client picks up the change here. A
  // remote client re-reads after a reconnect, for changes sent while it was away.
  useEffect(() => {
    return api.onModelCatalogChanged(() => {
      void useAppStore.getState().reloadAiSources()
    })
  }, [])
  useWsRecovery(() => {
    void useAppStore.getState().reloadAiSources()
  })

  // (Capacitor auto-connect logic is merged into the main init useEffect above)

  // Capacitor/relay: listen for auth-expired DOM events (from transport.ts 401 handler)
  useEffect(() => {
    if (!isCapacitor() && !isRelayAppShell()) return

    const handleAuthExpired = () => {
      console.log('[App] Auth expired, navigating to server list')
      api.disconnectWebSocket()
      useServerStore.getState().clearActive()
      const { servers } = useServerStore.getState()
      navigate(servers.length > 0 ? 'serverList' : 'serverConnect')
    }

    window.addEventListener('halo:auth-expired', handleAuthExpired)
    return () => window.removeEventListener('halo:auth-expired', handleAuthExpired)
  }, [navigate])

  // Capacitor: notification bridge — push local notifications when app is backgrounded
  useEffect(() => {
    if (!isCapacitor()) return

    // Dynamically import Capacitor local notifications (tree-shaken in non-Capacitor builds)
    let cleanups: (() => void)[] = []

    import('@capacitor/local-notifications').then(({ LocalNotifications }) => {
      // Request notification permission
      LocalNotifications.requestPermissions().then(perm => {
        console.log('[App] Notification permission:', perm.display)
      })

      // Bridge: when WebSocket events arrive and app is hidden, fire local notification
      const notifyChannels = ['agent:complete', 'app:status_changed', 'app:escalation:new']
      for (const channel of notifyChannels) {
        const unsub = api.onEvent(channel, (data: unknown) => {
          if (!document.hidden) return // Only notify when app is backgrounded

          const event = data as Record<string, unknown>
          let title = 'Halo'
          let body = ''

          if (channel === 'agent:complete') {
            title = t('Task Complete')
            body = t('Your AI task has finished.')
          } else if (channel === 'app:status_changed') {
            const status = (event.state as Record<string, unknown>)?.status
            if (status === 'completed') {
              title = t('App Complete')
              body = t('A digital human has finished running.')
            } else {
              return // Don't notify for other status changes
            }
          } else if (channel === 'app:escalation:new') {
            title = t('Action Required')
            body = (event.question as string) || t('A digital human needs your input.')
          }

          LocalNotifications.schedule({
            notifications: [{
              id: Date.now(),
              title,
              body,
              schedule: { at: new Date() }
            }]
          }).catch(err => {
            console.warn('[App] Failed to schedule notification:', err)
          })
        })
        cleanups.push(unsub)
      }
    }).catch(err => {
      console.warn('[App] LocalNotifications not available:', err)
    })

    return () => {
      for (const fn of cleanups) fn()
    }
  }, [t])

  // Mobile/Remote: recover WebSocket + UI state when app returns to foreground
  // Handles both browser visibilitychange and Capacitor appStateChange events.
  // When the app goes to background on Android, the WebView is suspended and the
  // WebSocket connection may drop. Events (agent:complete, etc.) sent during this
  // time are lost. This effect:
  //   1. Forces immediate WebSocket reconnection (skip backoff)
  //   2. Checks each active session against the backend (getSessionState)
  //   3. If the backend says "not active" but the frontend still has isGenerating=true,
  //      triggers handleAgentComplete to unblock the UI and reload the conversation.
  useEffect(() => {
    if (isElectron()) return // Electron uses IPC, not WebSocket — no recovery needed

    const recoverOnResume = () => {
      if (document.hidden) return // Only recover when becoming visible
      console.log('[App] Visibility resumed — recovering WebSocket + session state')

      // 1. Force-reconnect WebSocket immediately (resets backoff, re-subscribes)
      api.forceReconnectWebSocket()

      // 2. Check all sessions that think they're still generating
      const chatState = useChatStore.getState()
      const sessions = chatState.sessions
      for (const [conversationId, session] of sessions) {
        if (!session.isGenerating) continue

        // Find spaceId for this conversation: the space's index for a regular
        // one, the cached conversation for a digital human. Other session keys
        // (IM, team) have no conversation to reload and match neither.
        let spaceId: string | null = chatState.conversationCache.get(conversationId)?.spaceId ?? null
        if (!spaceId) {
          for (const [sid, ss] of chatState.spaceStates) {
            if (ss.conversations.some(c => c.id === conversationId)) {
              spaceId = sid
              break
            }
          }
        }

        // Ask the backend if this session is actually still active
        api.getSessionState(conversationId).then(res => {
          if (res.success && res.data) {
            const backendState = res.data as {
              isActive: boolean
              pendingQuestion?: { id: string; questions: Question[] }
              apiRetry?: ApiRetryState
            }
            if (!backendState.isActive) {
              console.log(`[App] Session ${conversationId} completed while backgrounded — recovering`)

              if (spaceId) {
                // Space or digital-human conversation — re-read and settle
                // through handleAgentComplete
                chatState.handleAgentComplete({ spaceId, conversationId } as AgentEventBase)
              } else {
                // Other session keys (IM, team member) — no cached conversation
                // to reload. Clear session state directly to unblock the UI; the
                // owning component (ImChatView) reloads messages via its own
                // isGenerating effect.
                chatState.resetSession(conversationId)
              }
            } else if (backendState.pendingQuestion) {
              // Still active and waiting on an answer: the `agent:ask-question` event
              // was almost certainly pushed while the WebSocket was suspended. Re-hydrate
              // the question so the card reappears instead of silently deadlocking.
              const pq = backendState.pendingQuestion
              const current = chatState.getSession(conversationId).pendingQuestion
              if (current?.status !== 'active' || current.id !== pq.id) {
                console.log(`[App] Re-hydrating pending question for ${conversationId} after resume`)
                chatState.handleAskQuestion({ spaceId: spaceId ?? '', conversationId, id: pq.id, questions: pq.questions })
              }
            }
            // Retry notices pushed while suspended were lost; the backend's is current.
            if (backendState.isActive) {
              chatState.handleAgentApiRetry({ spaceId: spaceId ?? '', conversationId, retry: backendState.apiRetry ?? null })
            }
          }
        }).catch(err => {
          console.warn(`[App] Failed to check session state for ${conversationId}:`, err)
        })
      }
    }

    // Browser visibilitychange — works for both remote web and Capacitor WebView
    document.addEventListener('visibilitychange', recoverOnResume)

    // Capacitor appStateChange — fires reliably when Android app goes to/from background
    let removeCapListener: (() => void) | null = null
    if (isCapacitor()) {
      import('@capacitor/app').then(({ App: CapApp }) => {
        const listenerPromise = CapApp.addListener('appStateChange', (state) => {
          if (state.isActive) {
            console.log('[App] Capacitor appStateChange: active — triggering recovery')
            recoverOnResume()
          }
        })
        removeCapListener = () => { listenerPromise.then(l => l.remove()) }
      }).catch(() => {})
    }

    return () => {
      document.removeEventListener('visibilitychange', recoverOnResume)
      removeCapListener?.()
    }
  }, [])

  // Capacitor: handle Android back button
  useEffect(() => {
    if (!isCapacitor()) return

    // `cancelled` guards the race where cleanup fires before the dynamic
    // import resolves.  `removeListener` holds the teardown once resolved,
    // so the useEffect cleanup can call it synchronously.
    let cancelled = false
    let removeListener: (() => void) | null = null

    import('@capacitor/app').then(({ App: CapApp }) => {
      if (cancelled) return

      const listenerPromise = CapApp.addListener('backButton', () => {
        const currentView = useAppStore.getState().view
        if (currentView === 'settings' || currentView === 'apps' || currentView === 'tlon') {
          useAppStore.getState().navigateBack('space')
        } else if (currentView === 'serverConnect') {
          // Back from add-server → server list (if we have servers)
          const { servers } = useServerStore.getState()
          if (servers.length > 0) {
            useAppStore.getState().navigate('serverList')
          }
        }
        // On space/serverList: don't exit — Android will minimize the app
      })

      removeListener = () => { listenerPromise.then(l => l.remove()) }
    }).catch(() => {})

    return () => {
      cancelled = true
      removeListener?.()
    }
  }, [])

  // Handle new server added from ServerConnect (Capacitor)
  const handleServerAdded = useCallback(async (info: ServerAddedInfo) => {
    console.log(`[App] Server added: ${info.name} (${info.url})`)
    // Persist to server store
    const entry = useServerStore.getState().addServer({
      name: info.name,
      url: info.url,
      token: info.token,
    })
    // Clear the pending URL now that it's persisted
    clearPendingServerUrl()
    // Sync auth token
    setAuthToken(info.token)
    // Initialize the app
    await initialize()
    await initializeOnboarding()
  }, [initialize, initializeOnboarding])

  // Handle server selected from ServerList (Capacitor)
  const handleServerSelected = useCallback(async (server: ServerEntry) => {
    console.log(`[App] Server selected: ${server.name} (${server.url})`)
    await initialize()
    await initializeOnboarding()
  }, [initialize, initializeOnboarding])

  // Handle "Add Device" from ServerList (Capacitor)
  const handleAddServer = useCallback(() => {
    navigate('serverConnect')
  }, [navigate])

  // Handle back from ServerConnect to ServerList (Capacitor)
  const handleServerConnectBack = useCallback(() => {
    api.clearServerUrl() // Clear pending URL
    navigate('serverList')
  }, [navigate])

  // Initialize AI Browser IPC listeners for active view sync
  useEffect(() => {
    console.log('[App] Initializing AI Browser store listeners')
    initPerfStoreListeners()
    const cleanupBrowser = initAIBrowserStoreListeners()
    const cleanupTerminal = initTerminalStoreListeners()
    // The AI's terminals and pages become canvas tabs; it can bring one forward.
    const cleanupAIWork = startAIWorkTabs()
    const cleanupCanvasShow = startCanvasShowHandler()
    const cleanupGoal = initGoalStoreListeners()
    const cleanupChatMemory = initChatMemoryPressureListener()
    return () => {
      cleanupBrowser()
      cleanupTerminal()
      cleanupAIWork()
      cleanupCanvasShow()
      cleanupGoal()
      cleanupChatMemory()
    }
  }, [])

  // Register agent event listeners (global - handles events for all conversations)
  useEffect(() => {
    console.log('[App] Registering agent event listeners')

    // Primary thought listener - handles all agent reasoning events.
    // Deliberately unlogged: this is the highest-frequency channel in the app
    // (every reasoning step of every running agent), and formatting a line per
    // event was itself a measurable cost with devtools attached.
    const unsubThought = api.onAgentThought((data) => {
      handleAgentThought(data as AgentEventBase & { thought: Thought })
    })

    // Thought delta listener - handles incremental updates to streaming thoughts
    const unsubThoughtDelta = api.onAgentThoughtDelta((data) => {
      // Don't log every delta to reduce noise
      handleAgentThoughtDelta(data as AgentEventBase & {
        thoughtId: string
        delta?: string
        content?: string
        toolInput?: Record<string, unknown>
        isComplete?: boolean
        isReady?: boolean
        isToolInput?: boolean
      })
    })

    const unsubInputArrived = api.onAgentInputArrived(handleAgentInputArrived)
    const unsubInputStopped = api.onAgentInputStopped(handleAgentInputStopped)

    // Message events (with session IDs)
    const unsubMessage = api.onAgentMessage((data) => {
      handleAgentMessage(data as AgentEventBase & { content: string; isComplete: boolean })
    })

    const unsubToolCall = api.onAgentToolCall((data) => {
      const toolCall = data as AgentEventBase & ToolCall
      // The Team view never opens itself — the collaboration card and team
      // messages offer it, and the user decides (same rule as the AI browser).
      handleAgentToolCall(toolCall)
    })

    const unsubToolResult = api.onAgentToolResult((data) => {
      const toolResult = data as AgentEventBase & { toolId: string; result: string; isError: boolean }
      handleAgentToolResult(toolResult)
    })

    const unsubError = api.onAgentError((data) => {
      handleAgentError(data as AgentEventBase & { error: string; errorType?: AgentErrorType; workDirIssue?: WorkDirIssue })
    })

    const unsubComplete = api.onAgentComplete((data) => {
      handleAgentComplete(data as AgentEventBase)
    })

    const unsubCompact = api.onAgentCompact((data) => {
      handleAgentCompact(data as AgentEventBase & { trigger: 'manual' | 'auto'; preTokens: number })
    })

    // Engine is waiting to resend a failed model request (or requests flow again)
    const unsubApiRetry = api.onAgentApiRetry((data) => {
      handleAgentApiRetry(data)
    })

    // AskUserQuestion - AI needs user input to continue
    const unsubAskQuestion = api.onAgentAskQuestion((data) => {
      handleAskQuestion(data as AgentEventBase & { id: string; questions: Question[] })
    })

    // Session info from SDK system:init — slash_commands / skills / agents for autocomplete
    const unsubSessionInfo = api.onAgentSessionInfo((data) => {
      handleAgentSessionInfo(data as AgentEventBase & SessionInitInfo)
    })

    // Autonomous turn start — CC produced output without user send (e.g., Agent Team)
    const unsubTurnStart = api.onAgentTurnStart((data) => {
      handleAgentTurnStart(data as AgentEventBase & { autonomous?: boolean })
    })

    // MCP status updates (global - not per-conversation)
    const unsubMcpStatus = api.onAgentMcpStatus((data) => {
      const event = data as { servers: McpServerStatus[]; timestamp: number }
      if (event.servers) {
        setMcpStatus(event.servers, event.timestamp)
      }
    })

    // Toolset broker changes (user toggle). Keeps the input toolbar menu/pills in
    // sync with the authoritative main-process open set.
    const unsubToolsets = api.onToolsetsChanged((data) => {
      useToolsetsStore.getState().applyChangedEvent(data as ToolsetsChangedEvent)
    })

    // AI asked the user to enable a toolset — open the composer's "+" panel + highlight it.
    const unsubToolsetReq = api.onToolsetsRequested((data) => {
      useToolsetsStore.getState().applyRequestedEvent(data as ToolsetsRequestedEvent)
    })

    return () => {
      unsubThought()
      unsubThoughtDelta()
      unsubMessage()
      unsubInputArrived()
      unsubInputStopped()
      unsubToolCall()
      unsubToolResult()
      unsubError()
      unsubComplete()
      unsubCompact()
      unsubApiRetry()
      unsubAskQuestion()
      unsubSessionInfo()
      unsubTurnStart()
      unsubMcpStatus()
      unsubToolsets()
      unsubToolsetReq()
    }
  }, [
    handleAgentInputArrived,
    handleAgentInputStopped,
    handleAgentMessage,
    handleAgentToolCall,
    handleAgentToolResult,
    handleAgentError,
    handleAgentComplete,
    handleAgentThought,
    handleAgentThoughtDelta,
    handleAgentCompact,
    handleAgentApiRetry,
    handleAgentSessionInfo,
    handleAgentTurnStart,
    handleAskQuestion,
    setMcpStatus
  ])

  // Register Apps system real-time event listeners
  // These run globally so events are captured even when AppsPage is not mounted
  useEffect(() => {
    console.log('[App] Registering app event listeners')

    void useAppsStore.getState().loadAllStates()
    // Installs happen outside this window's control (an office provisioning its
    // lead, an App creating another App), so the cached list has to follow them.
    const unsubList = api.onAppListChanged(() => {
      useAppsStore.getState().handleListChanged()
    })

    const unsubStatus = api.onAppStatusChanged((data) => {
      const { appId, state } = data as { appId: string; state: unknown }
      useAppsStore.getState().handleStatusChanged(appId, state as any)
    })

    const unsubActivity = api.onAppActivityEntry((data) => {
      const { appId, entry } = data as { appId: string; entry: unknown }
      useAppsStore.getState().handleNewActivityEntry(appId, entry as any)
    })

    const unsubEscalation = api.onAppEscalation((data) => {
      const { appId, entryId, question, choices } = data as {
        appId: string; entryId: string; question: string; choices: string[]
      }
      useAppsStore.getState().handleNewEscalation(appId, entryId, question, choices)
    })

    // Deep navigation: a notification click lands on the exact piece of work it
    // announced — which may be a team's, not this digital human's own.
    const unsubNavigate = api.onAppNavigate((data) => {
      const target = data as WorkNavigationTarget
      if (!target.appId) return
      trackNavigate('apps', 'notification', 'notification')
      void openWorkNotification(target)
    })

    return () => {
      unsubList()
      unsubStatus()
      unsubActivity()
      unsubEscalation()
      unsubNavigate()
    }
  }, [setInitialAppId, navigate])

  // Digital Team real-time listeners (global, like app:* above) so team
  // list/detail/flow signals stay live even when no team surface is mounted.
  useEffect(() => {
    // Prime the team list so anything that counts waiting/running teams is
    // correct before a team surface is ever opened.
    void useTeamStore.getState().loadTeams()

    const unsubTeamUpdated = api.onTeamUpdated((data) => {
      useTeamStore.getState().applyTeamUpdated(data as TeamUpdatedEvent)
    })
    const unsubTeamBlackboard = api.onTeamBlackboard((data) => {
      useTeamStore.getState().applyTeamBlackboard(data as TeamBlackboardEvent)
    })
    const unsubTeamMessage = api.onTeamMessage((data) => {
      useTeamStore.getState().applyTeamMessage(data as TeamMessageEvent)
    })
    const unsubTeamPresence = api.onTeamPresence((data) => {
      useTeamStore.getState().applyTeamPresence(data as TeamPresenceEvent)
    })
    const unsubTeamOfficeStatus = api.onTeamOfficeStatus((data) => {
      useTeamStore.getState().applyTeamOfficeStatus(data as TeamOfficeStatusEvent)
    })

    // One-click join (halo:// deep link): stage the invite and bring the Teams
    // tab forward — TeamTabContent opens the join dialog pre-filled from it.
    const stageInvite = (link: unknown) => {
      if (typeof link !== 'string' || !link) return
      useTeamStore.getState().setPendingInviteLink(link)
      useAppsPageStore.getState().setCurrentTab('team')
      useAppStore.getState().navigate('apps')
    }
    const unsubTeamInviteLink = api.onTeamInviteLink((data) => {
      stageInvite((data as { link?: unknown } | null)?.link)
    })
    // Cold start FROM a link click: the deep link arrived before this renderer
    // existed, so pull the buffered copy once.
    void api.teamConsumePendingInvite().then((res) => {
      if (res.success) stageInvite((res.data as string | null) ?? null)
    })

    return () => {
      unsubTeamUpdated()
      unsubTeamBlackboard()
      unsubTeamMessage()
      unsubTeamPresence()
      unsubTeamOfficeStatus()
      unsubTeamInviteLink()
    }
  }, [])

  // Task panel bookkeeping: another client (remote web, or this one) kept/
  // removed/read an item, or the server's expiry sweep ran. Resync rather
  // than trust any payload, since the event carries no data (see
  // platform/task-state/service.ts's broadcast()).
  useEffect(() => {
    const unsubTaskState = api.onTaskStateChanged(() => {
      useChatStore.getState().syncPersistedTaskState()
    })
    return () => unsubTaskState()
  }, [])

  // Register Tlon (knowledge base) real-time event listeners.
  // Uses the imported onEvent() transport directly (not api.onEvent) so the
  // channel mapping in transport.ts methodMap is honored. Progress events
  // drive animation only; the store re-pulls authoritative status from disk.
  useEffect(() => {
    const unsubProgress = onEvent('tlon:ingest-progress', (data) => {
      useTlonStore.getState().handleIngestProgress(data as IngestProgressEvent)
    })
    const unsubStats = onEvent('tlon:stats-updated', (data) => {
      const { kbId } = data as { kbId: string }
      if (kbId) useTlonStore.getState().handleStatsUpdated(kbId)
    })
    // KB chat turns settle on agent:complete/error. Subscribe globally (like the
    // main chat, not per-tab) so completion is never missed when the user leaves
    // the chat tab mid-turn — otherwise the "Searching…" indicator hangs forever.
    const unsubChat = useTlonStore.getState().subscribeChatEvents()
    return () => {
      unsubProgress()
      unsubStats()
      unsubChat()
    }
  }, [])

  // Register in-app toast listener (notification:toast from main process)
  const showToast = useNotificationStore((s) => s.show)
  useEffect(() => {
    const unsub = api.onNotificationToast((data) => {
      const { id, title, body, bodyFormat, variant, duration, appId, entryId, teamId, epochId, runId, action } = data as ToastPayload

      // A declared link action wins over app deep-navigation: the sender asked
      // for a specific destination, which appId can only approximate. Routing
      // through the same resolver as the OS-notification click keeps the two
      // paths landing in the same place — the exact request, not whatever tab
      // this app was last left on.
      const resolvedAction = action
        ? { label: action.label, onClick: () => { window.open(action.url, '_blank') } }
        : appId
          ? {
            label: t('View'),
            onClick: () => {
              trackNavigate('apps', 'notification', 'notification')
              void openWorkNotification({ appId, entryId, teamId, epochId, runId })
            },
          }
          : undefined

      showToast({
        ...(id ? { id } : {}),
        title,
        body,
        bodyFormat,
        variant: variant ?? 'default',
        duration: duration ?? 6000,
        ...(resolvedAction ? { action: resolvedAction } : {}),
      })
    })
    return () => { unsub() }
  }, [showToast, t])

  // Handle search result navigation from highlight bar
  // This handles the complete navigation flow when user clicks [↑][↓] or uses arrow keys
  useEffect(() => {
    const handleNavigateToResult = async (event: Event) => {
      const customEvent = event as CustomEvent<{
        messageId: string
        spaceId: string
        conversationId: string
        query: string
        resultIndex: number
        kind?: 'chat' | 'digital-human'
        appId?: string
      }>

      const { messageId, spaceId, conversationId, query, kind, appId } = customEvent.detail

      console.log(`[App] search:navigate-to-result event - space=${spaceId}, conv=${conversationId}, msg=${messageId}`)

      try {
        // Switching spaces: update both stores
        if (spaceId !== currentSpaceId) {
          console.log(`[App] Switching to space: ${spaceId}`)

          // Find the space object
          let targetSpace = null
          if (spaceId === 'halo-temp' && haloSpace) {
            targetSpace = haloSpace
          } else {
            targetSpace = spaces.find(s => s.id === spaceId)
          }

          if (!targetSpace) {
            console.error(`[App] Space not found: ${spaceId}`)
            return
          }

          // Update spaceStore
          console.log(`[App] Updating space to: ${targetSpace.name}`)
          setSpaceStoreCurrentSpace(targetSpace)
          refreshCurrentSpace()  // Load full space data (preferences) from backend

          // Update chatStore
          setChatCurrentSpace(spaceId)

          // Give state time to update
          await new Promise(resolve => setTimeout(resolve, 50))
        }

        // Open the conversation (space conversation or digital human)
        // with the result's message loaded
        console.log(`[App] Opening conversation: ${conversationId}`)
        await openSearchResultConversation({ spaceId, conversationId, messageId, kind, appId })

        // Dispatch navigation event for ChatView to handle
        // ChatView asks MessageList to bring the message into view (mounting older
        // history if needed), then applies DOM highlighting — no need to pre-check
        // DOM existence here.
        // Small delay to let conversation data load and MessageList mount.
        setTimeout(() => {
          console.log(`[App] Dispatching navigate-to-message for: ${messageId}`)
          const navEvent = new CustomEvent('search:navigate-to-message', {
            detail: {
              messageId,
              query
            }
          })
          window.dispatchEvent(navEvent)
        }, 300)
      } catch (error) {
        console.error(`[App] Error navigating to result:`, error)
      }
    }

    window.addEventListener('search:navigate-to-result', handleNavigateToResult)
    return () => window.removeEventListener('search:navigate-to-result', handleNavigateToResult)
  }, [currentSpaceId, spaces, haloSpace, setSpaceStoreCurrentSpace, refreshCurrentSpace, setChatCurrentSpace])

  // Show reconnection banner for remote/Capacitor modes
  const showReconnectBanner = (api.isRemoteMode() || api.isCapacitorMode())
    && wsState !== 'connected'
    && view !== 'serverConnect'
    && view !== 'serverList'
    && view !== 'splash'

  const renderPage = () => {
    switch (view) {
      case 'gitBashSetup':
        return <GitBashSetupPage onComplete={completeGitBashSetup} />
      case 'setup':
        return <SetupPage />
      case 'serverConnect':
        return (
          <ServerConnectPage
            onServerAdded={handleServerAdded}
            onBack={useServerStore.getState().servers.length > 0 ? handleServerConnectBack : undefined}
          />
        )
      case 'serverList':
        return (
          <ServerListPage
            onServerSelected={handleServerSelected}
            onAddServer={handleAddServer}
          />
        )
      case 'space':
        return <SpacePage />
      case 'settings':
        return <SettingsPage />
      case 'apps':
        return <AppsPage />
      case 'tlon':
        return <TlonPage />
      case 'store':
        return <StorePage />
      case 'spaces':
        return <SpacesPage />
      default:
        return null
    }
  }

  // Heavy pages (SpacePage, SettingsPage, AppsPage, TlonPage, ...) are
  // lazy-loaded. While the view is still 'splash', index.html's boot splash
  // is the whole screen.
  const renderView = () => {
    if (view === 'splash') return null
    return (
      <Suspense fallback={<PageLoader />}>
        {renderPage()}
        <BootSplashRelease />
      </Suspense>
    )
  }

  return (
    <div className="h-full w-full overflow-hidden bg-background flex flex-col">
      <div ref={browserHostRef} className="contents" />
      {/* WebSocket reconnection banner */}
      {showReconnectBanner && (
        <div className="fixed top-0 inset-x-0 z-50 flex items-center justify-center gap-2 py-1.5 bg-halo-warning/90 text-sm font-medium animate-slide-down safe-area-top"
          style={{ paddingTop: 'max(6px, var(--sat))' }}
        >
          <div className="w-3 h-3 border-2 border-foreground/60 border-t-foreground rounded-full animate-spin" />
          <span className="text-foreground">{t('Reconnecting...')}</span>
        </div>
      )}
      <div className="flex-1 min-h-0 w-full flex overflow-hidden">
        {RAIL_VIEWS.includes(view) ? (
          <>
            <NavRail />
            {/* Docked on wide layouts (flex sibling, pushes content over);
                TaskPanel renders itself as a bottom sheet instead on narrow
                ones, where mounting position doesn't matter. */}
            {isTaskPanelOpen && <TaskPanel />}
            <div className="flex-1 min-w-0 h-full overflow-hidden flex flex-col">
              <HeaderShell>
                <div className="flex-1 min-h-0 overflow-hidden">
                  {renderView()}
                </div>
              </HeaderShell>
            </div>
          </>
        ) : (
          <div className="flex-1 min-w-0 h-full overflow-hidden flex flex-col">
            {/* No NavRail/Header here to hold the macOS traffic lights or to
                drag the window by, so this band does both. */}
            {isMacElectron && (
              <div
                className="flex-shrink-0 drag-region"
                style={{ height: `calc(${MAC_WINDOW_CONTROLS_BAND_PX}px / var(--display-scale, 1))` }}
              />
            )}
            <div className="flex-1 min-h-0 overflow-hidden">
              {renderView()}
            </div>
          </div>
        )}
      </div>
      {/* Search panel - full screen edit mode */}
      <SearchPanel isOpen={isSearchOpen} onClose={closeSearch} />
      {/* Search highlight bar - floating navigation mode */}
      <SearchHighlightBar />
      {/* Onboarding overlay - renders on top of everything */}
      <OnboardingOverlay />
      {/* Update notification listener - pushes toasts into notification store */}
      <UpdateNotification />
      {/* Unified in-app toast notifications */}
      <NotificationToast />
      {!isElectron() && <RemoteBrowserPrompt />}
      {/* At-rest credential decode failure alert (enterprise builds only).
          Offset below the reconnection bar when it is showing so they stack. */}
      <CredentialAlertBanner topOffset={showReconnectBanner ? 32 : 0} />
      {/* Config file present but unreadable: saving is paused. Rendered last so
          it stays on top in the rare case both alerts are up. */}
      <ConfigUnreadableBanner topOffset={showReconnectBanner ? 32 : 0} />
    </div>
  )
}

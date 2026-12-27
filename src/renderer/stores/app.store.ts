/**
 * App Store - Global application state
 */

import { create } from 'zustand'
import { api } from '../api'
import { isCapacitor, isRelayAppShell } from '../api/transport'
import type { HaloConfig, AppView, McpServerStatus } from '../types'
import { hasAnyAISource } from '../types'
import { useSpaceStore } from './space.store'
import { useAppsStore } from './apps.store'
import { useChatStore } from './chat.store'

// Git Bash installation progress
interface GitBashInstallProgress {
  phase: 'idle' | 'downloading' | 'extracting' | 'configuring' | 'done' | 'error'
  progress: number
  message: string
  error?: string
}

interface AppState {
  // View state — `view` is the current persistent destination; `returnTo` is
  // the destination a "back" affordance should resolve to, not a history
  // stack. Callers that need back behavior read `returnTo` and pick their
  // own fallback (e.g. `navigate(returnTo || 'space')`).
  view: AppView
  returnTo: AppView | null
  /** A place in Settings to open on its next visit; consumed there. */
  settingsFocus: 'claude-code' | 'codex' | 'proxy' | 'remote-access' | 'work-mailbox' | 'team-turn-timeout' | null
  isLoading: boolean
  error: string | null

  // Config
  config: HaloConfig | null

  // MCP Status (cached from last conversation)
  mcpStatus: McpServerStatus[]
  mcpStatusTimestamp: number | null  // When status was last updated

  // Git Bash mock mode (Windows only)
  mockBashMode: boolean
  gitBashInstallProgress: GitBashInstallProgress
  gitBashCheckPending: boolean  // True when git-bash check was deferred due to IPC not ready

  // Actions
  // The single write entry point for UI-driven navigation (rail, header,
  // deep links). Bootstrap/init flows setting the landing view are a
  // separate concern and are not required to route through these.
  navigate: (view: AppView) => void
  // For "back" affordances: resolves to returnTo (or the caller's fallback)
  // and, unlike navigate(), consumes returnTo so a later back doesn't loop
  // back to where "back" itself was pressed from.
  navigateBack: (fallback: AppView) => void
  /** Settings, opened at Claude Code's setup. */
  openClaudeCodeSettings: () => void
  openExternalRuntimeSettings: (runtimeId: 'anthropic' | 'codex') => void
  openProxySettings: () => void
  /** Settings, opened at Remote Access. */
  openRemoteAccessSettings: () => void
  openTeamTurnTimeoutSettings: () => void
  /** Settings, at the mailbox that came with the organization sign-in. */
  openWorkMailboxSettings: () => void
  clearSettingsFocus: () => void
  // Land in the main app experience: resolves which space to open via
  // space.store's own selection rule (space.store.ts:selectDefaultSpace —
  // kept there since it depends on space-domain knowledge this store has
  // no business knowing) and only then switches to the space view, so
  // there is never a frame where the view is 'space' but no space is set.
  // Cross-store call, an intentional new dependency edge (app.store ->
  // space.store, peers not layers): every "setup/onboarding just finished"
  // call site needs the same sequencing, so it lives here once rather than
  // being re-inlined at each of them.
  enterApp: () => Promise<void>
  setLoading: (loading: boolean) => void
  setError: (error: string | null) => void
  setConfig: (config: HaloConfig) => void
  /** Re-read config from main after a write that bypassed setConfig. */
  refreshConfig: () => Promise<void>
  /** Re-read only the AI sources, after main reported a changed model list. */
  reloadAiSources: () => Promise<void>
  updateConfig: (updates: Partial<HaloConfig>) => void
  setMcpStatus: (status: McpServerStatus[], timestamp: number) => void

  // Git Bash actions
  setMockBashMode: (mode: boolean) => void
  startGitBashInstall: () => Promise<void>
  refreshGitBashStatus: () => Promise<void>
  completeDeferredGitBashCheck: () => Promise<void>
  /** The Git Bash setup page finished: go on with initialization from where it stopped. */
  completeGitBashSetup: (installed: boolean) => Promise<void>

  // Initialization
  initialize: () => Promise<void>
}

let aiSourcesReload: Promise<void> | null = null
let aiSourcesReloadAgain = false

export const useAppStore = create<AppState>((set, get) => ({
  // Initial state
  view: 'splash',
  returnTo: null,
  settingsFocus: null,
  isLoading: true,
  error: null,
  config: null,
  mcpStatus: [],
  mcpStatusTimestamp: null,
  mockBashMode: false,
  gitBashInstallProgress: { phase: 'idle', progress: 0, message: '' },
  gitBashCheckPending: false,

  // Actions
  navigate: (view) => {
    const currentView = get().view
    // Navigating to where you already are leaves nothing behind. Recording it
    // anyway made the return target the current screen, so back did nothing --
    // reachable from every always-enabled nav entry (rail, narrow sheet,
    // overflow menu), which do not disable the destination you are on.
    if (currentView === view) return
    // Record the view being left as the return target, except for transient
    // screens that are never a meaningful place to come back to.
    if (currentView !== 'splash' && currentView !== 'setup' && currentView !== 'serverConnect' && currentView !== 'serverList') {
      set({ returnTo: currentView, view })
    } else {
      set({ view })
    }
  },

  navigateBack: (fallback) => {
    set({ view: get().returnTo || fallback, returnTo: null })
  },

  openClaudeCodeSettings: () => {
    set({ settingsFocus: 'claude-code' })
    get().navigate('settings')
  },

  openExternalRuntimeSettings: runtimeId => {
    set({ settingsFocus: runtimeId === 'codex' ? 'codex' : 'claude-code' })
    get().navigate('settings')
  },

  openProxySettings: () => {
    set({ settingsFocus: 'proxy' })
    get().navigate('settings')
  },

  openRemoteAccessSettings: () => {
    set({ settingsFocus: 'remote-access' })
    get().navigate('settings')
  },

  openTeamTurnTimeoutSettings: () => {
    set({ settingsFocus: 'team-turn-timeout' })
    get().navigate('settings')
  },

  openWorkMailboxSettings: () => {
    set({ settingsFocus: 'work-mailbox' })
    get().navigate('settings')
  },

  clearSettingsFocus: () => set({ settingsFocus: null }),

  enterApp: async () => {
    const spaceStore = useSpaceStore.getState()
    const target = await spaceStore.selectDefaultSpace()
    if (target) {
      spaceStore.setCurrentSpace(target)
      spaceStore.refreshCurrentSpace()  // fire-and-forget: fills in preferences once loaded
    }
    set({ view: 'space' })

    // Fire-and-forget: without this, running/waiting automation apps only
    // appear in the task panel after the user visits the Apps page, since
    // that page is what previously triggered loadApps/loadAppState.
    useAppsStore.getState().loadAutomationTaskState().catch(err => {
      console.error('[Store] loadAutomationTaskState error:', err)
    })

    // Fire-and-forget: restores completed-but-unseen conversations and
    // in-progress grace periods that were persisted before the last restart.
    useChatStore.getState().loadPersistedTaskState().catch(err => {
      console.error('[Store] loadPersistedTaskState error:', err)
    })
  },

  setLoading: (isLoading) => set({ isLoading }),
  setError: (error) => set({ error }),
  setConfig: (config) => set({ config }),

  // Config is loaded once at startup, so a write made in main (e.g. binding a
  // bot from a digital human's settings page) leaves every other config-backed
  // view stale until restart. Surfaces that write through main call this.
  refreshConfig: async () => {
    const response = await api.getConfig({ snapshot: true })
    if (response.success && response.data) set({ config: response.data as HaloConfig })
  },

  // Several sources can change in one refresh; reads that arrive while one is
  // running collapse into a single follow-up read.
  reloadAiSources: () => {
    if (aiSourcesReload) {
      aiSourcesReloadAgain = true
      return aiSourcesReload
    }
    aiSourcesReload = (async () => {
      do {
        aiSourcesReloadAgain = false
        try {
          const response = await api.getConfig()
          const aiSources = response.success ? (response.data as HaloConfig | undefined)?.aiSources : undefined
          const current = get().config
          if (aiSources && current) set({ config: { ...current, aiSources } })
          else if (!response.success) console.warn('[Store] AI sources reload failed:', response.error)
        } catch (error) {
          console.warn('[Store] AI sources reload failed:', error)
        }
      } while (aiSourcesReloadAgain)
    })().finally(() => { aiSourcesReload = null })
    return aiSourcesReload
  },

  updateConfig: (updates) => {
    const currentConfig = get().config
    if (currentConfig) {
      set({ config: { ...currentConfig, ...updates } })
    }
  },

  setMcpStatus: (status, timestamp) => {
    set({ mcpStatus: status, mcpStatusTimestamp: timestamp })
  },

  // Git Bash actions
  setMockBashMode: (mode) => set({ mockBashMode: mode }),

  startGitBashInstall: async () => {
    set({
      gitBashInstallProgress: { phase: 'downloading', progress: 0, message: 'Preparing download...' }
    })

    try {
      const result = await api.installGitBash((progressData) => {
        set({
          gitBashInstallProgress: {
            phase: progressData.phase as GitBashInstallProgress['phase'],
            progress: progressData.progress,
            message: progressData.message,
            error: progressData.error
          }
        })
      })

      if (result.success) {
        set({
          gitBashInstallProgress: { phase: 'done', progress: 100, message: 'Installation complete' }
        })
        // Refresh status after successful install
        await get().refreshGitBashStatus()
      } else {
        set({
          gitBashInstallProgress: {
            phase: 'error',
            progress: 0,
            message: 'Installation failed',
            error: result.error || 'Unknown error'
          }
        })
      }
    } catch (e) {
      set({
        gitBashInstallProgress: {
          phase: 'error',
          progress: 0,
          message: 'Installation failed',
          error: e instanceof Error ? e.message : String(e)
        }
      })
    }
  },

  refreshGitBashStatus: async () => {
    if (!window.platform?.isWindows) return

    try {
      const status = await api.getGitBashStatus()
      if (status.success && status.data) {
        const { mockMode } = status.data
        set({ mockBashMode: !!mockMode })

        // Reset install progress if no longer in mock mode
        if (!mockMode) {
          set({
            gitBashInstallProgress: { phase: 'idle', progress: 0, message: '' }
          })
        }
      }
    } catch (e) {
      console.error('[App] Failed to refresh Git Bash status:', e)
    }
  },

  // Complete a deferred Git Bash check after extended services become ready.
  // Called when bootstrap timeout fired before extended services registered IPC handlers,
  // causing the initial git-bash check to fail. Once extended-ready arrives, this
  // re-runs the check so Windows users without Git Bash still see the setup flow.
  completeDeferredGitBashCheck: async () => {
    if (!get().gitBashCheckPending) return
    if (!window.platform?.isWindows) {
      set({ gitBashCheckPending: false })
      return
    }

    console.log('[Store] Completing deferred Git Bash check...')
    try {
      const gitBashStatus = await api.getGitBashStatus()
      console.log('[Store] Deferred Git Bash status response:', gitBashStatus)
      if (gitBashStatus.success && gitBashStatus.data) {
        const { found, mockMode } = gitBashStatus.data

        if (mockMode) {
          set({ mockBashMode: true })
        }

        // Git Bash genuinely not available — redirect to setup
        if (!found && !mockMode) {
          console.log('[Store] Deferred check: Git Bash not found, showing gitBashSetup')
          set({ view: 'gitBashSetup' })
        }
      }
    } catch (e) {
      console.warn('[Store] Deferred Git Bash check failed:', e)
    } finally {
      set({ gitBashCheckPending: false })
    }
  },

  // Initialization stops at the Git Bash page before loading the settings, so
  // they are loaded here — as the settings snapshot, like initialize does, or
  // saves made later in the session would not be checked against failed reads.
  completeGitBashSetup: async (installed) => {
    console.log('[App] Git Bash setup completed, installed:', installed)
    if (!installed) {
      await api.setConfig({ gitBash: { skipped: true, installed: false, path: null } })
    }

    const response = await api.getConfig({ snapshot: true })
    if (!response.success || !response.data) {
      get().navigate('setup')
      return
    }
    const config = response.data as HaloConfig
    set({ config })
    // Show setup if first launch or no AI source configured
    // (modelConfigSkipped honors an explicit deferral from the first-run wizard)
    if (config.isFirstLaunch || (!hasAnyAISource(config.aiSources) && !config.modelConfigSkipped)) {
      get().navigate('setup')
    } else {
      await get().enterApp()
    }
  },

  // Initialize app
  initialize: async () => {
    console.log('[Store] initialize() called')
    try {
      set({ isLoading: true, error: null })

      // Windows: Check Git Bash availability first
      // Wrapped in its own try-catch because this IPC handler lives in extended services.
      // If the bootstrap timeout fires before extended services are ready, this call
      // will fail with "No handler registered". That is NOT a reason to show the setup
      // page — the user's config/API key is unrelated to git-bash availability.
      // The check will be retried when extended-ready arrives (see completeDeferredGitBashCheck).
      if (window.platform?.isWindows) {
        console.log('[Store] Windows detected, checking Git Bash status...')
        try {
          const gitBashStatus = await api.getGitBashStatus()
          console.log('[Store] Git Bash status response:', gitBashStatus)
          if (gitBashStatus.success && gitBashStatus.data) {
            const { found, source, mockMode } = gitBashStatus.data

            // Track mock mode for showing warning banner later
            if (mockMode) {
              console.log('[Store] Git Bash in mock mode, will show warning banner')
              set({ mockBashMode: true })
            }

            // If Git Bash not found and not previously configured, show setup
            if (!found && !mockMode) {
              console.log('[Store] Git Bash not found, showing setup')
              set({ view: 'gitBashSetup', isLoading: false })
              return
            }

            console.log('[Store] Git Bash found:', source, mockMode ? '(mock mode)' : '')
          }
        } catch (gitBashError) {
          // IPC handler not registered yet (extended services not ready).
          // Mark as pending so the check runs once extended-ready arrives.
          console.warn('[Store] Git Bash check deferred (IPC not ready):', gitBashError)
          set({ gitBashCheckPending: true })
        }
      }

      // Load config from main process
      // config:get handler is registered in Essential services, so this always works.
      console.log('[Store] Loading config...')
      const response = await api.getConfig({ snapshot: true })
      console.log('[Store] Config response:', response.success ? 'success' : 'failed')

      if (response.success && response.data) {
        const config = response.data as HaloConfig

        set({ config })

        // Determine initial view based on config
        // Show setup if first launch or no AI source configured (OAuth or Custom API).
        // modelConfigSkipped honors a user's explicit deferral from the first-run wizard.
        if (config.isFirstLaunch || (!hasAnyAISource(config.aiSources) && !config.modelConfigSkipped)) {
          console.log('[Store] First launch or no AI source, showing setup')
          set({ view: 'setup' })
        } else {
          console.log('[Store] Config loaded, entering app')
          await get().enterApp()
        }
      } else {
        console.error('[Store] Failed to load config:', response.error)
        // Capacitor: config load failure means server connection lost → go to server list
        if (isCapacitor()) {
          console.log('[Store] Capacitor mode: config load failed, showing server list')
          set({ view: 'serverList' })
        } else if (isRelayAppShell()) {
          // Relay shell: the desktop setup wizard is not reachable from a
          // browser — the device list (with its access-code gate) is the
          // surface that can re-establish the connection.
          console.log('[Store] Relay shell: config load failed, showing device list')
          set({ view: 'serverList' })
        } else {
          set({ error: response.error || 'Failed to load configuration' })
          set({ view: 'setup' })
        }
      }
    } catch (error) {
      console.error('[Store] Failed to initialize:', error)
      if (isCapacitor() || isRelayAppShell()) {
        console.log('[Store] Capacitor/relay mode: init error, showing server list')
        set({ view: 'serverList' })
      } else {
        set({ error: 'Failed to initialize application' })
        set({ view: 'setup' })
      }
    } finally {
      set({ isLoading: false })
      console.log('[Store] initialize() completed')
    }
  }
}))

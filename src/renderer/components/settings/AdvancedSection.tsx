/**
 * Advanced Section Component
 * Developer-level settings: SDK engine, extended capabilities, max turns, CLI integration
 */

import { useEffect, useId, useRef, useState } from 'react'
import { AlertTriangle, ChevronDown, ChevronRight, Cpu, Puzzle, Terminal } from 'lucide-react'
import { useTranslation } from '../../i18n'
import { api } from '../../api'
import type { EngineAvailabilityReport, EngineId, HaloConfig } from '../../types'
import { CLIConfigSection } from './CLIConfigSection'
import { LocalEnginePanel } from './LocalEnginePanel'
import { RuntimeSection } from './external-runtime/RuntimeSection'
import type { RuntimeId } from '../../../shared/types/external-runtime'
import { Switch, switchRowHover } from '../ui/Switch'
import { NumberInput } from '../ui/NumberInput'
import { useEngineStore } from '../../stores/engine.store'
import { useAppStore } from '../../stores/app.store'
import { DEFAULT_DISABLED_TOOLS } from '../../../shared/constants/disabled-tools'
import { DEFAULT_MAX_TURNS } from '../../../shared/constants/agent-limits'
import { hasExplicitCcSelection } from '../../../shared/types/cc-runtime'
import { ENGINE_IDS, requiresLocalInstallation, type LocalEngineInstallation } from '../../../shared/types/engine'
import {
  DEFAULT_MAX_RESIDENT_SESSIONS,
  MAX_MAX_RESIDENT_SESSIONS,
  MIN_MAX_RESIDENT_SESSIONS,
  clampMaxResidentSessions,
} from '../../../shared/constants/session-budget'
import {
  TEAM_CIRCUIT_DEFAULTS,
  TEAM_CIRCUIT_LIMIT_BOUNDS,
  TEAM_DEFAULT_TURN_TIMEOUT_MS,
  TEAM_DEFAULT_MAX_CONCURRENT_TURNS,
} from '../../../shared/apps/team-types'
import { saveTeamCircuitLimitChange } from './team-circuit-limits'

// ─── Agent SDK Engine ───────────────────────────────────────────────────────────

/**
 * Engine order shown in the selector. Labels and descriptions stay at the
 * render site as `t()` literals — i18next-parser only extracts literal keys,
 * so moving the copy into this table would drop the existing translations.
 * Derived from the shared ENGINE_IDS so a new engine cannot be forgotten here.
 */
const ENGINE_ORDER: readonly EngineId[] = ['halo', ...ENGINE_IDS.filter(id => id !== 'halo')]

// ─── Built-in MCP Extensions ────────────────────────────────────────────────────

/**
 * Capability groups shown in the Built-in MCP Extensions panel.
 *
 * Two control mechanisms:
 * - `tools`: CC SDK tool names → added to `config.agent.disabledTools` when disabled
 * - `configKey`: Dedicated boolean in `config.agent` → controls MCP server injection or env vars
 *
 * Groups may use one or both. When `configKey` is present, it determines the toggle state;
 * otherwise the toggle state is derived from `disabledTools`.
 */
interface CapabilityGroup {
  id: string
  labelKey: string
  descKey: string
  /** CC SDK tools to add/remove from disabledTools (empty for MCP-only capabilities) */
  tools: readonly string[]
  /** Optional: dedicated AgentConfig boolean flag (for MCP servers, env vars, etc.) */
  configKey?: 'enableDigitalHumans' | 'enableConversationInterop' | 'enableConversationSend'
  /** Default value when configKey is not set in config (default: false) */
  configDefault?: boolean
}

const CAPABILITY_GROUPS: readonly CapabilityGroup[] = [
  {
    id: 'planMode',
    labelKey: 'Plan Mode',
    descKey: 'Step-by-step planning workflow with approval gates.',
    tools: ['EnterPlanMode', 'ExitPlanMode'],
  },
  {
    id: 'worktree',
    labelKey: 'Git Worktree',
    descKey: 'Isolated git worktree for parallel branch work.',
    tools: ['EnterWorktree', 'ExitWorktree'],
  },
  {
    id: 'cron',
    labelKey: 'Scheduled Tasks',
    descKey: 'Built-in cron job scheduling. Halo has its own automation system.',
    tools: ['CronCreate', 'CronDelete', 'CronList'],
  },
  {
    id: 'notebook',
    labelKey: 'Notebook Editing',
    descKey: 'Jupyter notebook (.ipynb) cell editing.',
    tools: ['NotebookEdit'],
  },
  {
    id: 'digitalHumans',
    labelKey: 'Digital Humans',
    descKey: 'Create, manage and schedule automation agents.',
    tools: [],
    configKey: 'enableDigitalHumans',
    configDefault: true,
  },
  {
    id: 'conversationInterop',
    labelKey: 'Cross-Conversation Interop',
    descKey: 'Let this conversation list, read, and message other conversations in the same space.',
    tools: [],
    configKey: 'enableConversationInterop',
    configDefault: true,
  },
  {
    id: 'conversationInteropSend',
    labelKey: 'Cross-Conversation Sending',
    descKey: 'Also allow delivering messages to other conversations, not just reading them. Only applies when Cross-Conversation Interop above is on.',
    tools: [],
    configKey: 'enableConversationSend',
    configDefault: true,
  },
]

// ─── Component ──────────────────────────────────────────────────────────────────

interface AdvancedSectionProps {
  localRuntimeSetup?: boolean
  config: HaloConfig | null
  setConfig: (config: HaloConfig) => void
}

export function AdvancedSection({ config, setConfig, localRuntimeSetup = true }: AdvancedSectionProps) {
  const { t } = useTranslation()

  const configuredEngine = config?.agent?.sdkEngine === 'anthropic' && !hasExplicitCcSelection(config.agent.ccRuntime, config.aiSources)
    ? 'halo' : config?.agent?.sdkEngine ?? 'halo'
  const [maxTurns, setMaxTurnsState] = useState(config?.agent?.maxTurns ?? DEFAULT_MAX_TURNS)
  const [sdkEngine, setSdkEngineState] = useState<EngineId>(
    configuredEngine
  )
  const [disabledTools, setDisabledToolsState] = useState<string[]>(
    config?.agent?.disabledTools ?? [...DEFAULT_DISABLED_TOOLS]
  )
  // Track dedicated config flags for capabilities that use configKey
  const [configFlags, setConfigFlags] = useState<Record<string, boolean>>(() => {
    const flags: Record<string, boolean> = {}
    for (const group of CAPABILITY_GROUPS) {
      if (group.configKey) {
        flags[group.configKey] = config?.agent?.[group.configKey] ?? group.configDefault ?? false
      }
    }
    return flags
  })
  const [developerMode, setDeveloperModeState] = useState(config?.agent?.developerMode ?? false)
  const [timeoutSaveFailed, setTimeoutSaveFailed] = useState(false)
  const [teamTurnTimeoutMinutes, setTeamTurnTimeoutMinutesState] = useState(
    Math.round((config?.agent?.teamTurnTimeoutMs ?? TEAM_DEFAULT_TURN_TIMEOUT_MS) / 60000)
  )
  const [teamCircuitLimits, setTeamCircuitLimitsState] = useState({
    maxMessages: config?.agent?.teamCircuitLimits?.maxMessages ?? TEAM_CIRCUIT_DEFAULTS.maxMessages,
    maxForwardDepth:
      config?.agent?.teamCircuitLimits?.maxForwardDepth ?? TEAM_CIRCUIT_DEFAULTS.maxForwardDepth,
  })
  const [teamMaxConcurrentTurns, setTeamMaxConcurrentTurnsState] = useState(
    config?.agent?.teamMaxConcurrentTurns ?? TEAM_DEFAULT_MAX_CONCURRENT_TURNS
  )
  const [maxResidentSessions, setMaxResidentSessionsState] = useState(
    config?.agent?.maxResidentSessions ?? DEFAULT_MAX_RESIDENT_SESSIONS
  )
  const [capsPanelOpen, setCapsPanelOpen] = useState(false)
  const [engineAvailability, setEngineAvailability] = useState<EngineAvailabilityReport | null>(null)
  const [piAvailabilityState, setPiAvailabilityState] = useState<'fresh' | 'refreshing' | 'stale'>('fresh')
  const applyEngineAvailability = (report: EngineAvailabilityReport) => {
    setEngineAvailability(report)
    setPiAvailabilityState('fresh')
  }
  const [focusedRuntime] = useState<RuntimeId | null>(() => {
    const focus = useAppStore.getState().settingsFocus
    return focus === 'codex' ? 'codex' : focus === 'claude-code' ? 'anthropic' : null
  })
  const [runtimeOpen, setRuntimeOpen] = useState<EngineId | null>(() => focusedRuntime
    ?? (requiresLocalInstallation(configuredEngine) ? configuredEngine : null))
  const engineChoice = useRef(0)
  const availabilityVersion = useRef(0)
  const piRefreshVersion = useRef(0)
  const latestConfig = useRef(config)
  latestConfig.current = config
  const updateConfig = (next: HaloConfig) => {
    latestConfig.current = next
    setConfig(next)
  }
  const runtimePanelId = useId()
  const runtimeDisclosure = useRef<Partial<Record<EngineId, HTMLButtonElement | null>>>({})
  const engineCards = useRef<Partial<Record<EngineId, HTMLDivElement | null>>>({})
  const pendingReveal = useRef(focusedRuntime)

  // Waits until the card's setup is laid out. An instant scroll replaces the
  // page's smooth scroll to this section, and scroll anchoring then keeps the
  // card in place while sections above finish loading.
  const revealFocusedCard = (runtimeId: RuntimeId) => {
    if (pendingReveal.current !== runtimeId) return
    pendingReveal.current = null
    engineCards.current[runtimeId]?.scrollIntoView({ block: 'start' })
  }
  const [engineError, setEngineError] = useState<string | null>(null)

  // Engines absent from this build must not be selectable — picking one used to
  // leave the app unable to start. Until the probe answers, every option stays
  // enabled: the call is local and resolves in milliseconds, and a selection
  // made in that window still degrades safely at startup rather than failing.
  useEffect(() => {
    let cancelled = false
    const choice = engineChoice.current
    const version = ++availabilityVersion.current
    api.getEngineAvailability()
      .then(result => {
        if (cancelled || choice !== engineChoice.current || version !== availabilityVersion.current || !result?.success || !result.data) return
        applyEngineAvailability(result.data as EngineAvailabilityReport)
      })
      .catch(error => console.warn('[AdvancedSection] Engine availability unavailable:', error))
    return () => { cancelled = true }
  }, [])

  const isEngineAvailable = (engineId: EngineId) => {
    if (!engineAvailability) return true
    return engineAvailability.engines.find(e => e.engineId === engineId)?.available ?? false
  }

  const engineUnavailableReason = (engineId: EngineId) =>
    engineAvailability?.engines.find(e => e.engineId === engineId)?.reason

  // Built inside the component so every string stays a literal `t(...)` call
  // and reaches the extractor.
  const ENGINE_COPY: Record<EngineId, { title: string; description: string }> = {
    anthropic: {
      title: t('Claude Code'),
      description: t('Optional. Connect your own Claude Code installation or download a compatible version.'),
    },
    halo: {
      title: t('Halo SDK'),
      description: t('Halo’s default agent engine. Optimized for open-source models, with low memory usage and fast startup.'),
    },
    codex: {
      title: t('Codex'),
      description: t('Optional. Connect your own Codex installation or download a compatible version. Better suited for GPT-family models. Experimental.'),
    },
    dsh: {
      title: t('DeepSeek dsh'),
      description: t('Powered by the open-source DeepSeek dsh runtime, which upstream is still changing and has not stabilized. Best used with DeepSeek models. Experimental.'),
    },
    pi: {
      title: t('Pi'),
      description: t('Connect your local Pi (pi.dev) installation to use the model account, skills and tools selected in Halo. Your standalone Pi settings stay unchanged. Experimental.'),
    },
  }

  // ─── Helpers ────────────────────────────────────────────────────────────────

  const isCapabilityEnabled = (group: CapabilityGroup) => {
    // Groups with configKey: check the dedicated boolean flag
    if (group.configKey) return configFlags[group.configKey] ?? group.configDefault ?? false
    // Groups with tools only: check disabledTools
    return group.tools.every(tool => !disabledTools.includes(tool))
  }

  const saveAgentConfig = async (patch: Partial<NonNullable<HaloConfig['agent']>>) => {
    const result = await api.setConfig({ agent: patch })
    if (!result.success || !result.data) throw new Error(result.error || 'Settings could not be saved')
    const updated = result.data as HaloConfig
    updateConfig(updated)
    return updated
  }

  const handleSdkEngineChange = async (engine: EngineId) => {
    setEngineError(null)
    const external = engine === 'anthropic' || engine === 'codex'
    setRuntimeOpen(requiresLocalInstallation(engine) ? engine : null)
    const choice = ++engineChoice.current
    if (engine === 'pi') {
      let availability = piAvailabilityState === 'fresh' ? engineAvailability : null
      if (!availability) {
        const version = ++availabilityVersion.current
        try {
          const result = await api.getEngineAvailability()
          if (!result.success || !result.data) throw new Error('Engine availability could not be checked')
          if (choice !== engineChoice.current) return
          availability = result.data as EngineAvailabilityReport
          if (version === availabilityVersion.current) applyEngineAvailability(availability)
        } catch (error) {
          console.warn('[AdvancedSection] Pi availability could not be checked:', error)
          if (piAvailabilityState !== 'fresh') {
            if (version === availabilityVersion.current) {
              setPiAvailabilityState(current => current === 'refreshing' ? 'stale' : current)
            }
          } else if (choice === engineChoice.current) {
            setEngineError(t('Engine availability could not be checked. Please try again.'))
          }
          return
        }
      }
      if (!availability.engines.find(item => item.engineId === 'pi')?.available) return
    }
    if (external) {
      try {
        const result = await api.recordExternalRuntimeIntent(engine)
        if (!result.success) throw new Error('Engine intent could not be recorded')
        if (choice !== engineChoice.current) return
      } catch (error) {
        console.warn('[AdvancedSection] Engine intent could not be saved', { engine, name: error instanceof Error ? error.name : 'UnknownError' })
        if (choice === engineChoice.current) setEngineError(t('The engine selection could not be saved. Please try again.'))
        return
      }
      let availability = engineAvailability
      if (!availability) {
        const version = ++availabilityVersion.current
        try {
          const result = await api.getEngineAvailability()
          if (!result.success || !result.data) throw new Error('Engine availability could not be checked')
          if (choice !== engineChoice.current) return
          availability = result.data as EngineAvailabilityReport
          if (version === availabilityVersion.current) applyEngineAvailability(availability)
        } catch (error) {
          console.warn('[AdvancedSection] Claude Code availability could not be checked:', error)
          if (choice === engineChoice.current) setEngineError(t('Engine availability could not be checked. Please try again.'))
          return
        }
      }
      if (!availability.engines.find(item => item.engineId === engine)?.available) return
    }
    setSdkEngineState(engine)
    try {
      const result = await api.setConfig({ agent: { sdkEngine: engine } })
      if (!result.success || !result.data) throw new Error(result.error || 'Settings could not be saved')
      if (choice === engineChoice.current) updateConfig(result.data as HaloConfig)
    } catch (error) {
      console.error('[AdvancedSection] Failed to update sdkEngine:', error)
      if (choice !== engineChoice.current) return
      setSdkEngineState(configuredEngine)
      setEngineError(t('The engine selection could not be saved. Please try again.'))
      return
    }
    const version = ++availabilityVersion.current
    try {
      const availability = await api.getEngineAvailability()
      if (!availability.success || !availability.data) throw new Error('Engine availability could not be refreshed')
      if (choice === engineChoice.current && version === availabilityVersion.current) {
        applyEngineAvailability(availability.data as EngineAvailabilityReport)
      }
      await useEngineStore.getState().reload()
    } catch (error) {
      console.warn('[AdvancedSection] Saved engine availability could not be refreshed:', error)
      if (version === availabilityVersion.current) {
        setPiAvailabilityState(current => current === 'refreshing' ? 'stale' : current)
      }
      if (choice === engineChoice.current) setEngineError(t('The default engine was saved. Reopen settings to refresh its availability.'))
    }
  }

  const handleRuntimeReady = async (runtimeId: EngineId) => {
    const choice = engineChoice.current
    const version = ++availabilityVersion.current
    const availability = await api.getEngineAvailability()
    const settings = await api.getConfig({ snapshot: true })
    if (!settings.success || !settings.data) throw new Error(settings.error || 'Settings could not be read')
    const updated = settings.data as HaloConfig
    if (choice === engineChoice.current) {
      updateConfig(updated)
      setSdkEngineState(updated.agent?.sdkEngine ?? 'halo')
    }
    if (choice === engineChoice.current && version === availabilityVersion.current && availability.success && availability.data) {
      applyEngineAvailability(availability.data as EngineAvailabilityReport)
    }
    await useEngineStore.getState().reload()
    return choice === engineChoice.current && updated.agent?.sdkEngine === runtimeId
  }

  const applyPiRuntime = (piRuntime: LocalEngineInstallation) => {
    if (!latestConfig.current) return false
    updateConfig({
      ...latestConfig.current,
      agent: { maxTurns: DEFAULT_MAX_TURNS, ...latestConfig.current.agent, piRuntime },
    })
    return true
  }

  // Pi connection only updates piRuntime and refreshes availability; it never
  // advances engineChoice or overwrites the user's selected default engine.
  const handlePiConnected = async (installation?: LocalEngineInstallation): Promise<void> => {
    const refreshId = ++piRefreshVersion.current
    const version = ++availabilityVersion.current
    setPiAvailabilityState('refreshing')
    const patched = installation ? applyPiRuntime(installation) : false
    try {
      const [availability, settings] = await Promise.all([
        api.getEngineAvailability().catch(error => {
          console.warn('[AdvancedSection] Saved Pi availability could not be refreshed:', error)
          return null
        }),
        patched
          ? Promise.resolve(null)
          : api.getConfig({ snapshot: true }).catch(error => {
              console.warn('[AdvancedSection] Saved Pi settings could not be read:', error)
              return null
            }),
      ])
      if (!patched) {
        const fetched = settings?.success && settings.data ? settings.data as HaloConfig : null
        const piRuntime = installation ?? fetched?.agent?.piRuntime
        if (piRuntime) {
          if (!applyPiRuntime(piRuntime) && fetched) updateConfig(fetched)
        } else if (!fetched) {
          if (refreshId === piRefreshVersion.current) {
            setPiAvailabilityState(current => current === 'refreshing' ? 'stale' : current)
          }
          return
        }
      }
      if (!availability?.success || !availability.data) {
        if (refreshId === piRefreshVersion.current) {
          setPiAvailabilityState(current => current === 'refreshing' ? 'stale' : current)
        }
        return
      }
      if (version === availabilityVersion.current) {
        applyEngineAvailability(availability.data as EngineAvailabilityReport)
        await useEngineStore.getState().reload()
      }
    } catch (error) {
      console.warn('[AdvancedSection] Saved Pi availability could not be refreshed:', error)
      if (refreshId === piRefreshVersion.current) {
        setPiAvailabilityState(current => current === 'refreshing' ? 'stale' : current)
      }
    }
  }

  const handleMaxTurnsChange = async (value: number) => {
    const clamped = Math.max(10, Math.min(9999, value))
    setMaxTurnsState(clamped)
    try {
      await saveAgentConfig({ maxTurns: clamped })
    } catch (error) {
      console.error('[AdvancedSection] Failed to update maxTurns:', error)
      setMaxTurnsState(config?.agent?.maxTurns ?? DEFAULT_MAX_TURNS)
    }
  }

  const handleTeamTurnTimeoutChange = async (minutes: number) => {
    const clamped = Math.max(5, Math.min(1440, minutes))
    setTeamTurnTimeoutMinutesState(clamped)
    if (clamped * 60000 === (config?.agent?.teamTurnTimeoutMs ?? TEAM_DEFAULT_TURN_TIMEOUT_MS)) return
    setTimeoutSaveFailed(false)
    try {
      await saveAgentConfig({ teamTurnTimeoutMs: clamped * 60000 })
    } catch (error) {
      console.error('[AdvancedSection] Failed to update teamTurnTimeoutMs:', error)
      setTimeoutSaveFailed(true)
      setTeamTurnTimeoutMinutesState(
        Math.round((config?.agent?.teamTurnTimeoutMs ?? TEAM_DEFAULT_TURN_TIMEOUT_MS) / 60000)
      )
    }
  }

  const handleTeamCircuitLimitChange = async (patch: Partial<typeof teamCircuitLimits>) => {
    const saved = config?.agent?.teamCircuitLimits
    setTeamCircuitLimitsState((prev) => ({ ...prev, ...patch }))
    try {
      await saveTeamCircuitLimitChange(saved, patch, saveAgentConfig)
    } catch (error) {
      console.error('[AdvancedSection] Failed to update teamCircuitLimits:', error)
      setTeamCircuitLimitsState({
        maxMessages: saved?.maxMessages ?? TEAM_CIRCUIT_DEFAULTS.maxMessages,
        maxForwardDepth: saved?.maxForwardDepth ?? TEAM_CIRCUIT_DEFAULTS.maxForwardDepth,
      })
    }
  }

  const handleTeamMaxConcurrentTurnsChange = async (value: number) => {
    const clamped = Math.max(1, Math.min(100, value))
    setTeamMaxConcurrentTurnsState(clamped)
    try {
      await saveAgentConfig({ teamMaxConcurrentTurns: clamped })
    } catch (error) {
      console.error('[AdvancedSection] Failed to update teamMaxConcurrentTurns:', error)
      setTeamMaxConcurrentTurnsState(config?.agent?.teamMaxConcurrentTurns ?? TEAM_DEFAULT_MAX_CONCURRENT_TURNS)
    }
  }

  const handleMaxResidentSessionsChange = async (value: number) => {
    const clamped = clampMaxResidentSessions(value)
    setMaxResidentSessionsState(clamped)
    try {
      await saveAgentConfig({ maxResidentSessions: clamped })
    } catch (error) {
      console.error('[AdvancedSection] Failed to update maxResidentSessions:', error)
      setMaxResidentSessionsState(config?.agent?.maxResidentSessions ?? DEFAULT_MAX_RESIDENT_SESSIONS)
    }
  }

  const handleCapabilityToggle = async (group: CapabilityGroup, enabled: boolean) => {
    const currentEnabled = isCapabilityEnabled(group)
    if (currentEnabled === enabled) return

    // Update disabledTools for groups that control SDK tools
    let newDisabled: string[]
    if (enabled) {
      newDisabled = disabledTools.filter(t => !group.tools.includes(t))
    } else {
      const set = new Set(disabledTools)
      for (const tool of group.tools) set.add(tool)
      newDisabled = Array.from(set)
    }
    setDisabledToolsState(newDisabled)

    // Optimistically update dedicated config flag
    const key = group.configKey
    if (key) {
      setConfigFlags(prev => ({ ...prev, [key]: enabled }))
    }

    try {
      const extraPatch: Partial<NonNullable<HaloConfig['agent']>> = {}
      if (key) {
        extraPatch[key] = enabled
      }
      await saveAgentConfig({ disabledTools: newDisabled, ...extraPatch })
    } catch (error) {
      console.error('[AdvancedSection] Failed to update capability:', error)
      setDisabledToolsState(config?.agent?.disabledTools ?? [...DEFAULT_DISABLED_TOOLS])
      if (key) {
        setConfigFlags(prev => ({
          ...prev,
          [key]: config?.agent?.[key] ?? group.configDefault ?? false,
        }))
      }
    }
  }

  const handleDeveloperModeChange = async (enabled: boolean) => {
    setDeveloperModeState(enabled)
    try {
      await saveAgentConfig({ developerMode: enabled })
    } catch (error) {
      console.error('[AdvancedSection] Failed to update developerMode:', error)
      setDeveloperModeState(config?.agent?.developerMode ?? false)
    }
  }

  // ─── Render ─────────────────────────────────────────────────────────────────

  return (
    <section id="advanced" className="bg-card rounded-xl border border-border-faint p-4 sm:p-6">
      <h2 className="text-lg font-medium mb-4">{t('Advanced')}</h2>

      {/* Warning banner */}
      <div className="flex items-start gap-2 bg-halo-warning/10 border border-halo-warning/20 rounded-lg p-3 mb-5 text-sm text-halo-warning">
        <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
        <span>{t('Changes here affect all AI agent behavior. New settings take effect on the next conversation.')}</span>
      </div>

      <div className="space-y-4">
        {/* Agent SDK Engine */}
        <div>
          <div className="flex items-center gap-2 mb-1">
            <Cpu className="w-4 h-4 text-muted-foreground shrink-0" />
            <p className="font-medium">{t('AI Agent Engine')}</p>
          </div>
          <p className="text-sm text-muted-foreground mb-3">
            {t('Choose the underlying engine that powers the AI agent')}
          </p>
          <p className="mb-3 text-xs text-muted-foreground">
            {t('The default applies to new conversations and tasks. Existing conversations and running work keep their engine.')}
          </p>

          {engineAvailability?.degradedFrom && !(engineAvailability.degradedFrom === 'anthropic' && isEngineAvailable('anthropic')) && (
            <div className="flex items-start gap-2 bg-halo-warning/10 border border-halo-warning/20 rounded-lg p-3 mb-3 text-sm text-halo-warning">
              <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
              <span>
                {engineAvailability.degradedFrom === 'anthropic'
                  ? t('Your selected Claude Code installation is unavailable, so Halo SDK is running. Connect a compatible installation below to use Claude Code again.')
                  : t('Your selected engine is unavailable. Halo is using an available engine and has kept your preference.')}
              </span>
            </div>
          )}

          <div className="space-y-2">
            {ENGINE_ORDER.map(engineId => {
              if (!localRuntimeSetup && requiresLocalInstallation(engineId)) return null
              const copy = ENGINE_COPY[engineId]
              // The active engine stays selectable even if its runtime went
              // missing, so the user is never locked out of their own setting.
              const external = requiresLocalInstallation(engineId)
              const available = external || isEngineAvailable(engineId) || sdkEngine === engineId
              return (
                <div
                  key={engineId}
                  ref={element => { engineCards.current[engineId] = element }}
                  role="group"
                  aria-label={copy.title}
                  className={`min-w-0 scroll-mt-20 sm:scroll-mt-4 overflow-hidden rounded-lg border transition-colors ${sdkEngine === engineId || (external && runtimeOpen === engineId) ? 'border-primary bg-primary/5' : 'border-border'}`}
                >
                  <div className="flex items-start">
                    <label className={`flex min-w-0 flex-1 items-start gap-3 p-3 ${available ? 'cursor-pointer hover:bg-muted/50' : 'cursor-not-allowed opacity-60'}`}>
                      <input
                        type="radio"
                        name="sdkEngine"
                        value={engineId}
                        checked={sdkEngine === engineId}
                        disabled={!available}
                        onChange={() => void handleSdkEngineChange(engineId)}
                        onClick={() => { if (sdkEngine === engineId) void handleSdkEngineChange(engineId) }}
                        className="mt-0.5 accent-primary"
                      />
                      <div className="min-w-0 flex-1">
                        <p className="font-medium text-sm">
                          {copy.title}
                          {engineId === 'halo' && <span className="ml-2 text-xs font-normal text-primary">{t('Default')}</span>}
                          {!available && <span className="ml-2 text-xs font-normal text-muted-foreground">{t('Not included in this build')}</span>}
                        </p>
                        <p className="text-xs text-muted-foreground">{copy.description}</p>
                        {engineId === 'pi' && (
                          <p className="mt-1 text-xs text-muted-foreground">
                            {t('Digital humans cannot run on Pi. If Pi is the default, select an engine with MCP support for each digital human.')}
                          </p>
                        )}
                        {!available && engineUnavailableReason(engineId) && <p className="mt-1 text-xs text-muted-foreground">{engineUnavailableReason(engineId)}</p>}
                      </div>
                    </label>
                    {external && <button ref={element => { runtimeDisclosure.current[engineId] = element }} type="button" aria-label={engineId === 'pi' ? t('Set up Pi') : engineId === 'codex' ? t('Set up Codex') : t('Set up Claude Code')} aria-expanded={runtimeOpen === engineId} aria-controls={`${runtimePanelId}-${engineId}`} onClick={() => setRuntimeOpen(open => open === engineId ? null : engineId)} className="m-2 shrink-0 rounded p-2 text-muted-foreground hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40">
                      {runtimeOpen === engineId ? <ChevronDown aria-hidden="true" className="h-4 w-4" /> : <ChevronRight aria-hidden="true" className="h-4 w-4" />}
                    </button>}
                  </div>
                  {engineId === 'pi' && piAvailabilityState === 'stale' && (
                    <p role="status" className="px-3 pb-3 text-xs text-halo-warning">
                      {t('Pi connection was saved. Reopen settings to refresh its status.')}
                    </p>
                  )}
                  {engineId === 'pi' && runtimeOpen === engineId && <LocalEnginePanel
                    id={`${runtimePanelId}-pi`} selected={config?.agent?.piRuntime}
                    available={piAvailabilityState === 'fresh' ? engineAvailability?.engines.find(item => item.engineId === engineId)?.available : undefined}
                    onConnected={handlePiConnected}
                  />}
                  {external && engineId !== 'pi' && runtimeOpen === engineId && <RuntimeSection key={engineId} runtimeId={engineId} id={`${runtimePanelId}-${engineId}`} onUse={() => handleRuntimeReady(engineId)} onClose={() => { setRuntimeOpen(null); runtimeDisclosure.current[engineId]?.focus() }} configured={isEngineAvailable(engineId)} onReady={() => revealFocusedCard(engineId)} />}
                </div>
              )
            })}
          </div>

          {engineError && <p role="alert" className="mt-2 text-sm text-destructive">{engineError}</p>}

        </div>

        {/* Extended Capabilities */}
        <div className="pt-4 border-t border-border">
          <div className="border border-border rounded-lg overflow-hidden">
            <button
              type="button"
              onClick={() => setCapsPanelOpen(o => !o)}
              className="w-full flex items-center justify-between px-4 py-3 bg-muted/30 hover:bg-muted/50 transition-colors text-left"
            >
              <div className="flex items-center gap-2.5">
                <Puzzle className="w-4 h-4 text-muted-foreground" />
                <span className="font-medium text-sm">{t('Built-in MCP Extensions')}</span>
              </div>
              {capsPanelOpen
                ? <ChevronDown className="w-4 h-4 text-muted-foreground" />
                : <ChevronRight className="w-4 h-4 text-muted-foreground" />
              }
            </button>

            {capsPanelOpen && (
              <div className="border-t border-border">
                {/* Hint */}
                <p className="px-4 pt-3 pb-2 text-xs text-muted-foreground">
                  {t('Extra tools consume additional tokens per message. Enable only what you need. Changes apply to new sessions; running work is not interrupted.')}
                </p>

                {/* Capability toggles */}
                <div className="px-4 pb-4 space-y-0">
                  {CAPABILITY_GROUPS.map((group, idx) => {
                    const enabled = isCapabilityEnabled(group)
                    return (
                      <div key={group.id} className={`py-1.5 ${idx > 0 ? 'border-t border-border' : ''}`}>
                        <div className={`flex items-center justify-between py-1.5 ${switchRowHover}`}>
                          <div className="flex-1 min-w-0 mr-3">
                            <p className="font-medium text-sm">{t(group.labelKey)}</p>
                            <p className="text-xs text-muted-foreground">{t(group.descKey)}</p>
                          </div>
                          <Switch
                            checked={enabled}
                            onCheckedChange={(checked) => handleCapabilityToggle(group, checked)}
                            size="sm"
                          />
                        </div>
                      </div>
                    )
                  })}
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Max Turns per Message */}
        <div className="flex items-center justify-between pt-4 border-t border-border">
          <div className="flex-1">
            <div className="flex items-center gap-2">
              <p className="font-medium">{t('Max Turns per Message')}</p>
              <span
                className="inline-flex items-center justify-center w-4 h-4 text-xs rounded-full bg-muted text-muted-foreground cursor-help"
                title={t('Maximum number of tool call rounds the AI agent can execute per message')}
              >
                ?
              </span>
            </div>
            <p className="text-sm text-muted-foreground">
              {t('Maximum number of tool call rounds the AI agent can execute per message')}
            </p>
          </div>
          <NumberInput
            min={10}
            max={9999}
            value={maxTurns}
            onValueCommit={handleMaxTurnsChange}
            className="w-24 px-3 py-1.5 text-sm bg-secondary border border-transparent rounded-lg text-right focus:outline-none focus:border-primary/50"
          />
        </div>

        {/* Team Turn Timeout */}
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 pt-4 border-t border-border">
          <div className="flex-1">
            <label htmlFor="team-turn-timeout" className="font-medium">{t('Team member turn time limit')}</label>
            <p id="team-turn-timeout-description" className="text-sm text-muted-foreground">
              {t('Time limit in minutes for one team member’s turn. Changes take effect after Halo restarts.')}
            </p>
            {timeoutSaveFailed && <p role="alert" className="mt-1 text-sm text-destructive">{t('Could not save the change. Please try again.')}</p>}
          </div>
          <NumberInput
            id="team-turn-timeout"
            aria-describedby="team-turn-timeout-description"
            min={5}
            max={1440}
            value={teamTurnTimeoutMinutes}
            onValueCommit={handleTeamTurnTimeoutChange}
            className="w-24 self-end sm:self-auto px-3 py-1.5 text-sm bg-secondary border border-transparent rounded-lg text-right focus:outline-none focus:border-primary focus:ring-2 focus:ring-primary/40"
          />
        </div>

        {/* Team Circuit Breaker Limits */}
        <div className="flex flex-col gap-3 pt-4 border-t border-border">
          <div>
            <div className="flex items-center gap-2">
              <p className="font-medium">{t('Digital Team Circuit Breaker Limits')}</p>
              <span
                className="inline-flex items-center justify-center w-4 h-4 text-xs rounded-full bg-muted text-muted-foreground cursor-help"
                title={t('Safety limits that automatically stop a digital team run if it loses control')}
              >
                ?
              </span>
            </div>
            <p className="text-sm text-muted-foreground">
              {t('Safety limits that automatically stop a digital team run if it loses control')}
            </p>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label className="flex flex-col gap-1">
              <span className="text-xs text-muted-foreground">{t('Max messages per run')}</span>
              <NumberInput
                min={TEAM_CIRCUIT_LIMIT_BOUNDS.maxMessages.min}
                max={TEAM_CIRCUIT_LIMIT_BOUNDS.maxMessages.max}
                value={teamCircuitLimits.maxMessages}
                onValueCommit={(maxMessages) => handleTeamCircuitLimitChange({ maxMessages })}
                className="mt-auto w-full px-3 py-1.5 text-sm bg-secondary border border-transparent rounded-lg text-right focus:outline-none focus:border-primary/50"
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-xs text-muted-foreground">{t('Max chained replies')}</span>
              <span className="text-[11px] text-muted-foreground/70">
                {t('Digital humans replying back and forth without pause; resets when a person steps in')}
              </span>
              <NumberInput
                min={TEAM_CIRCUIT_LIMIT_BOUNDS.maxForwardDepth.min}
                max={TEAM_CIRCUIT_LIMIT_BOUNDS.maxForwardDepth.max}
                value={teamCircuitLimits.maxForwardDepth}
                onValueCommit={(maxForwardDepth) => handleTeamCircuitLimitChange({ maxForwardDepth })}
                className="mt-auto w-full px-3 py-1.5 text-sm bg-secondary border border-transparent rounded-lg text-right focus:outline-none focus:border-primary/50"
              />
            </label>
          </div>
        </div>

        {/* Team Max Concurrent Turns */}
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 pt-4 border-t border-border">
          <div className="flex-1">
            <div className="flex items-center gap-2">
              <p className="font-medium">{t('Digital Team Concurrency Limit')}</p>
              <span
                className="inline-flex items-center justify-center w-4 h-4 text-xs rounded-full bg-muted text-muted-foreground cursor-help"
                title={t('Maximum number of digital team member turns that may run at the same time on this machine')}
              >
                ?
              </span>
            </div>
            <p className="text-sm text-muted-foreground">
              {t('Maximum number of digital team member turns that may run at the same time on this machine')}
            </p>
          </div>
          <NumberInput
            min={1}
            max={100}
            value={teamMaxConcurrentTurns}
            onValueCommit={handleTeamMaxConcurrentTurnsChange}
            className="w-24 self-end sm:self-auto px-3 py-1.5 text-sm bg-secondary border border-transparent rounded-lg text-right focus:outline-none focus:border-primary/50"
          />
        </div>

        {/* Resident Session Budget */}
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 pt-4 border-t border-border">
          <div className="flex-1">
            <p className="font-medium">{t('Active Conversation Limit')}</p>
            <p className="text-sm text-muted-foreground">
              {t('Most conversations kept ready at once. Each one keeps an AI process in memory; beyond the limit the least recently used pause and resume on their next message. Halved automatically when the computer is low on memory.')}
            </p>
          </div>
          <NumberInput
            min={MIN_MAX_RESIDENT_SESSIONS}
            max={MAX_MAX_RESIDENT_SESSIONS}
            value={maxResidentSessions}
            onValueCommit={handleMaxResidentSessionsChange}
            className="w-24 self-end sm:self-auto px-3 py-1.5 text-sm bg-secondary border border-transparent rounded-lg text-right focus:outline-none focus:border-primary/50"
          />
        </div>

        {/* Developer Mode */}
        <div className="pt-4 border-t border-border">
          <div className={`flex items-start justify-between py-1.5 ${switchRowHover}`}>
            <div className="flex-1 min-w-0">
              <div className="flex items-center gap-2 mb-1">
                <Terminal className="w-4 h-4 text-muted-foreground shrink-0" />
                <p className="font-medium">{t('Developer Mode')}</p>
                <span className="inline-flex items-center px-1.5 py-0.5 rounded text-xs font-medium bg-amber-500/10 text-halo-warning border border-amber-500/20 shrink-0">
                  {t('Dev')}
                </span>
              </div>
              <p className="text-sm text-muted-foreground">
                {t('Enable verbose logging for troubleshooting: HTTP request payloads, session lifecycle, stream events, and scheduler diagnostics.')}
              </p>
              <p className="text-xs text-halo-warning mt-1">
                {t('Generates large log files and may affect performance. Disable after troubleshooting.')}
              </p>
            </div>
            <Switch
              checked={developerMode}
              onCheckedChange={handleDeveloperModeChange}
              size="sm"
              className="ml-4 mt-0.5"
            />
          </div>
        </div>

        <CLIConfigSection />
      </div>

    </section>
  )
}

/**
 * AppConfigPanel
 *
 * Right-panel detail view for editing an automation App's configuration.
 *
 * Two tabs:
 *   - Settings: editable spec fields (name, description, system_prompt),
 *     dynamic config form (config_schema), and frequency selector.
 *   - YAML: full CodeMirror editor for the complete spec — editing power
 *     matches the MCP update_automation_app tool.
 *
 * Design: consistent with McpStatusCard/SkillInfoCard — section headers,
 * bg-secondary inputs, same spacing/typography scale.
 */

import { useState, useEffect, useCallback, lazy, Suspense } from 'react'
import { Save, RotateCcw, Unplug, Loader2, FileCode, Settings, Code, AlertTriangle, Globe, Bell, Download, ExternalLink, FolderOpen, Send, Trash2, HelpCircle, RefreshCw, X, Activity } from 'lucide-react'
import { stringify as stringifyYaml, parse as parseYaml } from 'yaml'
import { useAppsStore } from '../../stores/apps.store'
import { useConfirmDialog } from '../../hooks/useConfirmDialog'
import { useAppsPageStore } from '../../stores/apps-page.store'
import { useTranslation, getCurrentLanguage } from '../../i18n'
import { usesWorkdayCalendar, type InputDef, type SubscriptionDef, type AppSpec } from '../../../shared/apps/spec-types'
import type { InstalledApp } from '../../../shared/apps/app-types'
import { resolvePermission } from '../../../shared/apps/app-types'
import { findMissingRequiredConfig } from '../../../shared/apps/config-validation'
import { resolveSpecI18n } from '../../utils/spec-i18n'
import { api } from '../../api'
import { useSpaceStore } from '../../stores/space.store'
import { useAppStore } from '../../stores/app.store'
import { resolveModelSelection } from '../../types'
import { engineSourceOf, getEngineSourceCompatibility } from '../../../shared/engine-source'
import { useEngineId } from '../../stores/engine.store'
import { AppModelSelector } from './AppModelSelector'
import { groupTitle } from '../ai-groups/group-text'
import { AppEngineSelector } from './AppEngineSelector'
import { AppNotifyChannelsSection } from './AppNotifyChannelsSection'
import { AppCapabilitiesSection } from './AppCapabilitiesSection'
import { AppMcpDepsSection } from './AppMcpDepsSection'
import { AppSkillsSection } from './AppSkillsSection'
import { AppSettingsNav, type SettingsNavItem } from './AppSettingsNav'
import { AppBotBindingSection } from './AppBotBindingSection'
import { AppExternalChannelsCard } from './AppExternalChannelsCard'
import { AppKnowledgeSection } from './AppKnowledgeSection'
import { appTypeLabel } from './appTypeUtils'
import { sanitizeCommandName } from './skill-import-utils'
import { SystemPromptEditor } from './SystemPromptEditor'
import { Disclosure } from '../ui/Disclosure'
import { Switch } from '../ui/Switch'
import { MemorySettingsPanel } from '../memory/MemorySettingsPanel'
import { resolveMemorySettings, type MemoryStatus } from '../../../shared/types/memory'
import { HttpTriggerCard } from '../common/HttpTriggerCard'
import { SchedulePicker } from './SchedulePicker'
import { AppRemindersSection } from './AppRemindersSection'
import { AppClearChatsAction } from './AppClearChatsAction'
import {
  extractScheduleValue,
  applyScheduleValue,
  applyWorkdayCalendar,
  offersWorkdayCalendar,
  type ScheduleValue,
} from './schedule-utils'

/** Mirrors the identifier rule enforced when a skill is installed. */
const COMMAND_NAME_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/

/** The editable "name": for a skill that is `display_name`, since its `name`
 * field holds the command identifier. */
function displayNameOf(spec: AppSpec): string {
  return spec.display_name ?? spec.name
}

// Lazy-load CodeMirrorEditor to keep initial bundle small
const CodeMirrorEditor = lazy(() =>
  import('../canvas/viewers/CodeMirrorEditor').then(m => ({ default: m.CodeMirrorEditor }))
)

// ============================================
// Types
// ============================================

type ConfigTab = 'settings' | 'yaml'

// ============================================
// Helpers
// ============================================

/** Serialize an AppSpec to clean YAML, stripping undefined/null fields */
function specToYaml(spec: AppSpec): string {
  // Create a clean copy without undefined values for nice YAML output
  const clean = JSON.parse(JSON.stringify(spec))
  return stringifyYaml(clean, { lineWidth: 0 })
}

// ============================================
// Config Field Renderer
// ============================================

interface ConfigFieldProps {
  def: InputDef
  value: unknown
  onChange: (key: string, value: unknown) => void
  t: (s: string, opts?: Record<string, unknown>) => string
}

function ConfigField({ def, value, onChange, t }: ConfigFieldProps) {
  const id = `config-${def.key}`

  // Resolve current value (user-provided > default > empty)
  const currentValue = value ?? def.default ?? ''

  switch (def.type) {
    case 'boolean':
      return (
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <label htmlFor={id} className="text-sm text-foreground">{def.label}</label>
            {def.description && (
              <p className="text-xs text-muted-foreground mt-0.5">{def.description}</p>
            )}
          </div>
          <Switch
            checked={!!currentValue}
            onCheckedChange={checked => onChange(def.key, checked)}
            size="sm"
          />
        </div>
      )

    case 'select':
      return (
        <div className="space-y-1.5">
          <label htmlFor={id} className="text-sm text-foreground">{def.label}</label>
          {def.description && (
            <p className="text-xs text-muted-foreground">{def.description}</p>
          )}
          <select
            id={id}
            value={String(currentValue)}
            onChange={e => onChange(def.key, e.target.value)}
            className="w-full px-3 py-2 text-sm bg-secondary border border-border rounded-lg focus:outline-none focus:ring-1 focus:ring-primary text-foreground"
          >
            <option value="">{t('Select...')}</option>
            {(def.options ?? []).map(opt => (
              <option key={String(opt.value)} value={String(opt.value)}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>
      )

    case 'number':
      return (
        <div className="space-y-1.5">
          <label htmlFor={id} className="text-sm text-foreground">{def.label}</label>
          {def.description && (
            <p className="text-xs text-muted-foreground">{def.description}</p>
          )}
          <input
            id={id}
            type="number"
            value={currentValue === '' ? '' : Number(currentValue)}
            placeholder={def.placeholder}
            onChange={e => onChange(def.key, e.target.value === '' ? undefined : Number(e.target.value))}
            className="w-full px-3 py-2 text-sm bg-secondary border border-border rounded-lg focus:outline-none focus:ring-1 focus:ring-primary text-foreground placeholder:text-muted-foreground/50"
          />
        </div>
      )

    case 'text':
      return (
        <div className="space-y-1.5">
          <label htmlFor={id} className="text-sm text-foreground">{def.label}</label>
          {def.description && (
            <p className="text-xs text-muted-foreground">{def.description}</p>
          )}
          <textarea
            id={id}
            value={String(currentValue)}
            placeholder={def.placeholder}
            rows={3}
            onChange={e => onChange(def.key, e.target.value)}
            className="w-full px-3 py-2 text-sm bg-secondary border border-border rounded-lg resize-none focus:outline-none focus:ring-1 focus:ring-primary text-foreground placeholder:text-muted-foreground/50"
          />
        </div>
      )

    // url, string, email — all text inputs with different types
    default:
      return (
        <div className="space-y-1.5">
          <label htmlFor={id} className="text-sm text-foreground">{def.label}</label>
          {def.description && (
            <p className="text-xs text-muted-foreground">{def.description}</p>
          )}
          <input
            id={id}
            type={def.type === 'email' ? 'email' : def.type === 'url' ? 'url' : 'text'}
            value={String(currentValue)}
            placeholder={def.placeholder}
            onChange={e => onChange(def.key, e.target.value)}
            className="w-full px-3 py-2 text-sm bg-secondary border border-border rounded-lg focus:outline-none focus:ring-1 focus:ring-primary text-foreground placeholder:text-muted-foreground/50"
          />
        </div>
      )
  }
}

// ============================================
// InfoTip — small hover tooltip for label explanations
// ============================================

function InfoTip({ text }: { text: string }) {
  const [show, setShow] = useState(false)
  return (
    <span
      className="relative inline-flex items-center"
      onMouseEnter={() => setShow(true)}
      onMouseLeave={() => setShow(false)}
    >
      <HelpCircle className="w-3 h-3 text-muted-foreground/50 hover:text-muted-foreground cursor-default transition-colors" />
      {show && (
        <span className="absolute left-4 top-1/2 -translate-y-1/2 z-50 w-52 px-2.5 py-1.5 rounded-md bg-popover border border-border text-[11px] text-muted-foreground shadow-md leading-relaxed whitespace-normal">
          {text}
        </span>
      )}
    </span>
  )
}

// ============================================
// Upgrade Section
//
// Upgrade strategy dropdown + on-demand upgrade check. Publish/export live
// in ShareCurrentAppDialog behind the detail-page Share icon.
// ============================================

interface UpgradeSectionProps {
  app: InstalledApp
  appId: string
  t: (s: string, opts?: Record<string, unknown>) => string
}

function UpgradeSection({ app, appId, t }: UpgradeSectionProps) {
  type Strategy = 'auto' | 'notify' | 'manual'
  const currentStrategy = (app.upgradeStrategy ?? 'auto') as Strategy
  const [strategy, setStrategy] = useState<Strategy>(currentStrategy)
  const [savingStrategy, setSavingStrategy] = useState(false)
  const [checking, setChecking] = useState(false)
  const [feedback, setFeedback] = useState<{ kind: 'success' | 'error'; text: string } | null>(null)

  useEffect(() => {
    setStrategy(currentStrategy)
  }, [currentStrategy])

  async function handleStrategyChange(next: Strategy) {
    setStrategy(next)
    setSavingStrategy(true)
    try {
      const res = await api.appSetUpgradeStrategy(appId, next)
      if (!res.success) {
        setFeedback({ kind: 'error', text: t('Failed to update upgrade strategy: {{error}}', { error: res.error ?? '' }) })
      } else {
        // Refresh the app in the store so the new strategy is visible
        await useAppsStore.getState().loadApps()
      }
    } catch (err) {
      setFeedback({ kind: 'error', text: t('Failed to update upgrade strategy: {{error}}', { error: (err as Error).message }) })
    } finally {
      setSavingStrategy(false)
    }
  }

  async function handleCheckUpgrades() {
    setChecking(true)
    setFeedback(null)
    try {
      const res = await api.storeCheckUpdatesNow()
      if (res.success) {
        setFeedback({ kind: 'success', text: t('Upgrade check complete.') })
      } else {
        setFeedback({ kind: 'error', text: res.error ?? t('Check failed.') })
      }
    } catch (err) {
      setFeedback({ kind: 'error', text: (err as Error).message })
    } finally {
      setChecking(false)
    }
  }

  return (
    <div className="space-y-2">
      <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground flex items-center gap-1.5">
        <RefreshCw className="w-3.5 h-3.5" />
        {t('Upgrades')}
      </h3>
      <div className="bg-secondary rounded-lg p-3 space-y-3">
        <div className="flex flex-col sm:flex-row sm:items-center gap-2">
          <label htmlFor="upgrade-strategy" className="text-sm text-foreground sm:w-40 flex-shrink-0">
            {t('Upgrade strategy')}
          </label>
          <div className="flex items-center gap-2 w-full sm:w-auto">
            <select
              id="upgrade-strategy"
              value={strategy}
              disabled={savingStrategy}
              onChange={(e) => handleStrategyChange(e.target.value as Strategy)}
              className="w-full sm:w-auto px-2 py-1.5 text-sm bg-background text-foreground border border-border rounded-md focus:outline-none focus:ring-1 focus:ring-primary"
            >
              <option value="auto">{t('Auto (silent patch/minor)')}</option>
              <option value="notify">{t('Notify only')}</option>
              <option value="manual">{t('Manual')}</option>
            </select>
            {savingStrategy && <Loader2 className="w-3.5 h-3.5 animate-spin text-muted-foreground" />}
          </div>
        </div>
        <p className="text-xs text-muted-foreground">
          {strategy === 'auto'
            ? t('Patch and minor versions install automatically. Major upgrades will ask first.')
            : strategy === 'notify'
              ? t('You will be notified for every available upgrade — nothing installs silently.')
              : t('No automatic upgrade checks. Use Check for upgrades to update on demand.')}
        </p>

        <div className="flex flex-col sm:flex-row gap-2 pt-1 border-t border-border">
          <button
            type="button"
            onClick={handleCheckUpgrades}
            disabled={checking}
            className="flex items-center justify-center gap-1.5 w-full sm:w-auto px-3 py-1.5 text-sm text-muted-foreground hover:text-foreground border border-border rounded-lg transition-colors disabled:opacity-40"
            title={t('Run an immediate upgrade check')}
          >
            {checking ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
            {t('Check for upgrades')}
          </button>
        </div>

        {feedback && (
          <p className={`text-xs ${feedback.kind === 'success' ? 'text-green-500' : 'text-red-400'}`}>
            {feedback.text}
          </p>
        )}
      </div>
    </div>
  )
}

// ============================================
// Settings Groups: a group is "what the user is trying to do"; the blocks
// inside it are the existing labelled sections, unchanged.
// ============================================

function SettingsGroup({ id, title, description, summary, dirty, children }: {
  id: string
  title: string
  description?: string
  /** Current state of the group, so scanning the panel reads as a status
   * report and only a wrong-looking summary needs opening. */
  summary?: React.ReactNode
  dirty?: boolean
  children: React.ReactNode
}) {
  return (
    <div
      id={id}
      className={`scroll-mt-4 bg-card border rounded-xl px-4 py-4 sm:px-5 transition-colors ${
        dirty ? 'border-halo-warning/50' : 'border-border-soft'
      }`}
    >
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 pb-3 border-b border-border-faint">
        <h2 className="text-sm font-semibold text-foreground flex-shrink-0">{title}</h2>
        {summary && (
          <span className="ml-auto text-[11px] text-muted-foreground text-right">{summary}</span>
        )}
      </div>
      {description && <p className="text-xs text-muted-foreground mt-3">{description}</p>}
      <div className="space-y-5 mt-4">{children}</div>
    </div>
  )
}

/** Persisted app-wide (not per-app): once the user has ever expanded Advanced,
 * it defaults open from then on — a one-way ratchet, not a remembered
 * open/closed toggle. */
const ADVANCED_EXPANDED_KEY = 'halo-app-settings-advanced-expanded'

// ============================================
// Settings Tab Content
// ============================================

interface SettingsTabProps {
  app: InstalledApp
  appId: string
  showWorkdayCalendar: boolean
  spaceName?: string
  t: (s: string, opts?: Record<string, unknown>) => string
  /**
   * Invoked after a session-affecting save. The change already auto-applies in
   * the background; this raises the visible manual-restart fallback banner.
   */
  onRequireRestart: () => void
  /** Runtime restart is owned by the panel (its fallback banner shares it). */
  onRestartAgent: () => void
  restarting: boolean
  restartedAt: number | null
}

function SettingsTab({ app, appId, showWorkdayCalendar, spaceName, t, onRequireRestart, onRestartAgent, restarting, restartedAt }: SettingsTabProps) {
  const { updateAppConfig, updateAppSpec, updateAppOverrides, uninstallApp } = useAppsStore()
  const { showConfirm, DialogComponent } = useConfirmDialog()
  const [showUninstallConfirm, setShowUninstallConfirm] = useState(false)
  const [showClearMemoryConfirm, setShowClearMemoryConfirm] = useState(false)
  const [clearingMemory, setClearingMemory] = useState(false)
  const [modelSaving, setModelSaving] = useState(false)
  const [modelError, setModelError] = useState<string | null>(null)

  // Type-narrowed helpers for automation-specific fields
  const isAutomation = app.spec.type === 'automation'

  const [savingMemory, setSavingMemory] = useState(false)
  const [memoryError, setMemoryError] = useState<string | null>(null)

  const loadMemoryStatus = useCallback(async (): Promise<MemoryStatus | null> => {
    const res = await api.appGetMemoryStatus(appId)
    return res.success ? res.data ?? null : null
  }, [appId])

  const consolidateMemoryNow = useCallback(async () => {
    const res = await api.appConsolidateMemory(appId)
    return res.success ? res.data ?? null : null
  }, [appId])

  const specSystemPromptValue = app.spec.type === 'automation' ? app.spec.system_prompt : ''
  const specSubscriptions = app.spec.type === 'automation' ? (app.spec.subscriptions ?? []) : []
  const specRecommendedModel = app.spec.type === 'automation' ? app.spec.recommended_model : undefined
  // ── Spec fields (name, description, system_prompt) ──
  // A skill's spec.name is its command identifier, so the editable "name" is the
  // display name and the identifier gets its own field.
  const isSkill = app.spec.type === 'skill'
  const [specName, setSpecName] = useState(displayNameOf(app.spec))
  const [specCommandName, setSpecCommandName] = useState(app.spec.name)
  const [specDescription, setSpecDescription] = useState(app.spec.description)
  const [specSystemPrompt, setSpecSystemPrompt] = useState(specSystemPromptValue)
  const [specSaving, setSpecSaving] = useState(false)
  const [specSaveSuccess, setSpecSaveSuccess] = useState(false)
  const [specError, setSpecError] = useState<string | null>(null)

  // ── Data path (for developer section) ──
  const [dataPath, setDataPath] = useState<string | null>(null)

  useEffect(() => {
    api.appGetDataPath(appId).then(res => {
      if (res.success && res.data) {
        setDataPath((res.data as { path: string }).path)
      }
    })
  }, [appId])

  // ── User config form ──
  const [formValues, setFormValues] = useState<Record<string, unknown>>({})
  const [configSaving, setConfigSaving] = useState(false)
  const [configSaveSuccess, setConfigSaveSuccess] = useState(false)

  // Sync from app data
  useEffect(() => {
    setSpecName(displayNameOf(app.spec))
    setSpecCommandName(app.spec.name)
    setSpecDescription(app.spec.description)
    setSpecSystemPrompt(specSystemPromptValue)
    setSpecSaveSuccess(false)
    setSpecError(null)
    setFormValues({ ...app.userConfig })
    setConfigSaveSuccess(false)
  }, [app.id, app.spec.name, app.spec.display_name, app.spec.description, specSystemPromptValue, app.userConfig])

  const handleFieldChange = useCallback((key: string, value: unknown) => {
    setFormValues(prev => ({ ...prev, [key]: value }))
    setConfigSaveSuccess(false)
  }, [])

  const resolvedSpec = resolveSpecI18n(app.spec, getCurrentLanguage())
  const configSchema = resolvedSpec.config_schema ?? []
  const browserLoginEntries = resolvedSpec.browser_login ?? []
  const subscriptions = specSubscriptions
  const hasConfig = configSchema.length > 0

  // Spec fields change detection
  const specHasChanges =
    specName !== displayNameOf(app.spec) ||
    specCommandName !== app.spec.name ||
    specDescription !== app.spec.description ||
    specSystemPrompt !== specSystemPromptValue

  // Config form change detection
  const configHasChanges = hasConfig && JSON.stringify(formValues) !== JSON.stringify(app.userConfig)

  async function handleSpecSave() {
    setSpecError(null)
    if (!specName.trim()) {
      setSpecError(t('App name is required'))
      return
    }
    if (isSkill && !COMMAND_NAME_RE.test(specCommandName.trim())) {
      setSpecError(t('Command name must be lowercase letters, digits and hyphens'))
      return
    }
    if (!specDescription.trim()) {
      setSpecError(t('Description is required'))
      return
    }

    setSpecSaving(true)
    const patch: Record<string, unknown> = {}
    if (specName !== displayNameOf(app.spec)) {
      // Once the display name matches the identifier there is nothing left to
      // override; null drops the field so the spec stays minimal.
      if (isSkill) patch.display_name = specName.trim() === specCommandName.trim() ? null : specName.trim()
      else patch.name = specName.trim()
    }
    if (isSkill && specCommandName !== app.spec.name) patch.name = specCommandName.trim()
    if (specDescription !== app.spec.description) patch.description = specDescription.trim()
    const promptChanged = specSystemPrompt !== specSystemPromptValue
    if (promptChanged) {
      patch.system_prompt = specSystemPrompt.trim() || null
    }

    const ok = await updateAppSpec(appId, patch)
    setSpecSaving(false)
    if (ok) {
      setSpecSaveSuccess(true)
      setTimeout(() => setSpecSaveSuccess(false), 2000)
      // system_prompt is loaded at session creation; the backend auto-restarts
      // the chat session so it applies next message. Surface the manual
      // fallback banner too, in case that background apply ever fails.
      if (promptChanged) onRequireRestart()
    } else {
      setSpecError(t('Failed to save spec changes'))
    }
  }

  function handleSpecReset() {
    setSpecName(displayNameOf(app.spec))
    setSpecCommandName(app.spec.name)
    setSpecDescription(app.spec.description)
    setSpecSystemPrompt(specSystemPromptValue)
    setSpecSaveSuccess(false)
    setSpecError(null)
  }

  async function handleConfigSave() {
    setConfigSaving(true)
    const ok = await updateAppConfig(appId, formValues)
    setConfigSaving(false)
    if (ok) {
      setConfigSaveSuccess(true)
      setTimeout(() => setConfigSaveSuccess(false), 2000)
      // config values are baked into the system prompt at session creation; the
      // backend auto-restarts the chat session so the change applies next
      // message. Surface the manual fallback banner too.
      onRequireRestart()
    }
  }

  function handleConfigReset() {
    setFormValues({ ...app.userConfig })
    setConfigSaveSuccess(false)
  }

  // Determine whether the app currently has a schedule subscription
  const scheduleSubscription = subscriptions.find(s => s.source.type === 'schedule')
  const hasSchedule = !!scheduleSubscription

  // Current schedule value for SchedulePicker
  const currentScheduleValue: ScheduleValue | null = scheduleSubscription
    ? extractScheduleValue(scheduleSubscription)
    : null

  async function handleScheduleToggle(enabled: boolean) {
    if (enabled) {
      // Add default schedule subscription
      const newSubs = [
        ...subscriptions,
        { source: { type: 'schedule' as const, config: { every: '1h' } } },
      ]
      await updateAppSpec(appId, { subscriptions: newSubs })
    } else {
      // Remove all schedule subscriptions, preserve non-schedule ones
      const nonScheduleSubs = subscriptions.filter(s => s.source.type !== 'schedule')
      await updateAppSpec(appId, {
        subscriptions: nonScheduleSubs.length > 0 ? nonScheduleSubs : [],
      })
    }
  }

  async function handleScheduleValueChange(value: ScheduleValue) {
    if (!scheduleSubscription) return
    const updated = applyScheduleValue(scheduleSubscription, value)
    const newSubs = subscriptions.map(s =>
      s === scheduleSubscription ? updated : s
    )
    await updateAppSpec(appId, { subscriptions: newSubs })
  }

  async function handleWorkdayCalendarToggle(enabled: boolean) {
    if (!scheduleSubscription) return
    const updated = applyWorkdayCalendar(scheduleSubscription, enabled)
    await updateAppSpec(appId, { subscriptions: subscriptions.map(s => s === scheduleSubscription ? updated : s) })
  }

  async function handleOpenDataFolder() {
    const res = await api.appOpenDataFolder(appId)
    if (!res.success) {
      console.error('[AppConfigPanel] appOpenDataFolder failed:', res.error)
    }
  }

  // ── Group quick-jump: a status board as much as a menu ──
  const [activeGroupId, setActiveGroupId] = useState<string | null>(null)

  const aiSources = useAppStore(state => state.config?.aiSources)
  const defaultEngine = useEngineId() ?? 'halo'
  const modelSelection = aiSources?.version === 2 ? resolveModelSelection(aiSources, app.userOverrides) : undefined
  const sourceCompatibility = getEngineSourceCompatibility(app.userOverrides.engineId ?? defaultEngine, modelSelection && engineSourceOf(modelSelection))
  useEffect(() => { setModelError(null) }, [appId, app.userOverrides.engineId, modelSelection?.source?.id ?? modelSelection?.group?.id, modelSelection?.modelId])
  const saveEngineModelOverrides = async (patch: Record<string, unknown>): Promise<boolean> => {
    const result = await api.appUpdateOverrides(appId, patch)
    if (!result.success) throw new Error(result.error ?? 'The engine selection could not be saved. Please try again.')
    await useAppsStore.getState().refreshApp(appId)
    return true
  }
  // An override naming a removed account follows the global selection; one naming a group reads as the group.
  const ownModel = modelSelection?.group
    ? groupTitle(modelSelection.group.name, t)
    : modelSelection?.own
      ? app.userOverrides.modelId
      : undefined
  const consumedCapabilities = ['ai-browser', 'ai-terminal', 'email', 'im-push'].filter(p => resolvePermission(app, p)).length
  const modelSummary = ownModel ?? specRecommendedModel ?? t('Default')
  const missingRequiredConfig = findMissingRequiredConfig(configSchema, app.userConfig)
  const scheduleBadge = currentScheduleValue
    ? (currentScheduleValue.type === 'every' ? currentScheduleValue.every : currentScheduleValue.cron)
    : undefined

  const navItems: SettingsNavItem[] = [
    { id: 'settings-group-identity', label: t('Identity & Instructions'), dirty: specHasChanges },
    ...(isAutomation
      ? [{ id: 'settings-group-trigger', label: t('Trigger'), badge: hasSchedule ? scheduleBadge : undefined }]
      : []),
    ...(hasConfig
      ? [{
        id: 'settings-group-configuration',
        label: t('Runtime Parameters'),
        badge: String(configSchema.length),
        alert: missingRequiredConfig.length > 0,
        dirty: configHasChanges,
      }]
      : []),
    { id: 'settings-group-model-capabilities', label: t('Model & Capabilities') },
    ...(isAutomation || browserLoginEntries.length > 0
      ? [{ id: 'settings-group-tools', label: t('Tools & Resources') }]
      : []),
    { id: 'settings-group-notifications', label: t('Messages & Notifications') },
    { id: 'settings-group-advanced', label: t('Advanced') },
  ]

  const scrollToGroup = useCallback((id: string) => {
    const el = document.getElementById(id)
    if (!el) return
    setActiveGroupId(id)
    el.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }, [])

  // Keeps the menu in sync while the user scrolls the panel by hand. The deps
  // are exactly the inputs that decide which groups exist.
  useEffect(() => {
    const observer = new IntersectionObserver(
      entries => {
        const visible = entries.find(e => e.isIntersecting)
        if (visible) setActiveGroupId(visible.target.id)
      },
      { rootMargin: '0px 0px -75% 0px', threshold: 0 }
    )
    navItems.forEach(item => {
      const el = document.getElementById(item.id)
      if (el) observer.observe(el)
    })
    return () => observer.disconnect()
  }, [app.id, hasConfig, isAutomation])

  // Deep link from a surface that summarizes one group (openAppConfigAt):
  // scroll to it and highlight it briefly. Consumed once.
  const consumePendingConfigScrollId = useAppsPageStore(s => s.consumePendingConfigScrollId)
  useEffect(() => {
    const pendingId = useAppsPageStore.getState().pendingConfigScrollId
    if (!pendingId) return
    const el = document.getElementById(pendingId)
    if (!el) return
    consumePendingConfigScrollId()
    el.scrollIntoView({ behavior: 'smooth', block: 'start' })
    el.classList.add('ring-2', 'ring-primary')
    const timer = setTimeout(() => el.classList.remove('ring-2', 'ring-primary'), 2000)
    return () => clearTimeout(timer)
  }, [consumePendingConfigScrollId])

  return (
    <div className="flex flex-col sm:flex-row items-start gap-4 sm:gap-6">
      <AppSettingsNav
        items={navItems}
        activeId={activeGroupId}
        onSelect={scrollToGroup}
      />

      <div className="flex-1 min-w-0 w-full space-y-3">
      {/* ── Group 1: Identity & Instructions ── */}
      <SettingsGroup
        id="settings-group-identity"
        title={t('Identity & Instructions')}
        description={t('What this digital human is called and what it does.')}
        summary={specSystemPrompt ? t('{{count}} chars of instructions', { count: specSystemPrompt.length }) : t('No instructions yet')}
        dirty={specHasChanges}
      >
        <div className="space-y-4">
          {/* Name */}
          <div className="space-y-1.5">
            <label className="text-sm text-foreground">{t('Name')}</label>
            <input
              type="text"
              value={specName}
              onChange={e => { setSpecName(e.target.value); setSpecSaveSuccess(false); setSpecError(null) }}
              className="w-full px-3 py-2 text-sm bg-secondary border border-border rounded-lg focus:outline-none focus:ring-1 focus:ring-primary text-foreground"
            />
          </div>

          {/* Command name — a skill's identifier: directory, frontmatter, slash command */}
          {isSkill && (
            <div className="space-y-1.5">
              <label className="text-sm text-foreground">{t('Command Name')}</label>
              <div className="flex items-center gap-1.5">
                <span className="text-sm text-muted-foreground font-mono">/</span>
                <input
                  type="text"
                  value={specCommandName}
                  onChange={e => { setSpecCommandName(sanitizeCommandName(e.target.value)); setSpecSaveSuccess(false); setSpecError(null) }}
                  className="flex-1 px-3 py-2 text-sm font-mono bg-secondary border border-border rounded-lg focus:outline-none focus:ring-1 focus:ring-primary text-foreground"
                />
              </div>
              <p className="text-xs text-muted-foreground">
                {t('Renaming this moves the skill folder and changes how it is invoked.')}
              </p>
            </div>
          )}

          {/* Description */}
          <div className="space-y-1.5">
            <label className="text-sm text-foreground">{t('Description')}</label>
            <input
              type="text"
              value={specDescription}
              onChange={e => { setSpecDescription(e.target.value); setSpecSaveSuccess(false); setSpecError(null) }}
              className="w-full px-3 py-2 text-sm bg-secondary border border-border rounded-lg focus:outline-none focus:ring-1 focus:ring-primary text-foreground"
            />
          </div>

          {/* System Prompt */}
          <div className="space-y-1.5">
            <label className="text-sm text-foreground">{t('System Prompt')}</label>
            <SystemPromptEditor
              value={specSystemPrompt}
              onChange={v => { setSpecSystemPrompt(v); setSpecSaveSuccess(false); setSpecError(null) }}
              onDone={() => { if (specHasChanges) void handleSpecSave() }}
              fontMono
            />
          </div>

          {/* Spec Save / Reset */}
          {specError && (
            <p className="text-xs text-red-400">{specError}</p>
          )}
          <div className="flex items-center gap-2 pt-1">
            <button
              onClick={handleSpecSave}
              disabled={!specHasChanges || specSaving}
              className="flex items-center gap-1.5 px-3 py-1.5 text-sm bg-primary text-primary-foreground rounded-lg hover:bg-primary/90 transition-colors disabled:opacity-40"
            >
              {specSaving
                ? <Loader2 className="w-3.5 h-3.5 animate-spin" />
                : <Save className="w-3.5 h-3.5" />}
              {t('Save')}
            </button>
            {specHasChanges && (
              <button
                onClick={handleSpecReset}
                className="flex items-center gap-1.5 px-3 py-1.5 text-sm text-muted-foreground hover:text-foreground border border-border rounded-lg transition-colors"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                {t('Reset')}
              </button>
            )}
            {specSaveSuccess && (
              <span className="text-xs text-green-500">{t('Saved')}</span>
            )}
          </div>
        </div>
      </SettingsGroup>

      {/* ── Group 2: Trigger ── */}
      {isAutomation && (
        <SettingsGroup
          id="settings-group-trigger"
          title={t('Trigger')}
          summary={hasSchedule ? scheduleBadge : t('Manual / IM trigger')}
        >
        <div className="space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground flex items-center gap-1">
              {t('Scheduled Execution')}
              <InfoTip text={t('Automatically wake this digital human to run on a fixed interval. When off, it can still be triggered manually or by an incoming IM message.')} />
            </h3>
            <Switch
              checked={hasSchedule}
              onCheckedChange={handleScheduleToggle}
              size="sm"
            />
          </div>
          {hasSchedule && currentScheduleValue ? (
            <>
              <SchedulePicker
                value={currentScheduleValue}
                onChange={handleScheduleValueChange}
              />
              {showWorkdayCalendar && (
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="text-sm text-foreground">{t('Only on mainland China working days')}</div>
                    <p className="text-xs text-muted-foreground mt-0.5">
                      {t('Skips public holidays and runs on make-up working days. Set the schedule to run every day; the holiday calendar decides which days count.')}
                    </p>
                  </div>
                  <Switch
                    checked={usesWorkdayCalendar(scheduleSubscription)}
                    onCheckedChange={handleWorkdayCalendarToggle}
                    size="sm"
                  />
                </div>
              )}
            </>
          ) : !hasSchedule && (
            <p className="text-xs text-muted-foreground">
              {t('No scheduled trigger. This app can be triggered manually or via IM bot.')}
            </p>
          )}
        </div>
        {/* External systems triggering this digital human over HTTP is a
            trigger like any other, so it lives in this group. */}
        <HttpTriggerCard kind="app" id={appId} />
        {/* So are the reminders it set in its conversations. */}
        <AppRemindersSection appId={appId} />
        </SettingsGroup>
      )}

      {/* ── Group 3: Runtime Parameters ── */}
      {hasConfig && (
        <SettingsGroup
          id="settings-group-configuration"
          title={t('Runtime Parameters')}
          description={t('Values this digital human reads on every run. Empty required ones do not stop it — they just make it work blind.')}
          summary={missingRequiredConfig.length > 0
            ? <span className="text-halo-warning">{t('{{count}} required settings are empty', { count: missingRequiredConfig.length })}</span>
            : t('{{count}} values set', { count: configSchema.length })}
          dirty={configHasChanges}
        >
          <div className="space-y-4">
            {configSchema.map(def => (
              <ConfigField
                key={def.key}
                def={def}
                value={formValues[def.key]}
                onChange={handleFieldChange}
                t={t}
              />
            ))}
          </div>

          {/* Config Save / Reset */}
          <div className="flex items-center gap-2 pt-1">
            <button
              onClick={handleConfigSave}
              disabled={!configHasChanges || configSaving}
              className="flex items-center gap-1.5 px-3 py-1.5 text-sm bg-primary text-primary-foreground rounded-lg hover:bg-primary/90 transition-colors disabled:opacity-40"
            >
              {configSaving
                ? <Loader2 className="w-3.5 h-3.5 animate-spin" />
                : <Save className="w-3.5 h-3.5" />}
              {t('Save')}
            </button>
            {configHasChanges && (
              <button
                onClick={handleConfigReset}
                className="flex items-center gap-1.5 px-3 py-1.5 text-sm text-muted-foreground hover:text-foreground border border-border rounded-lg transition-colors"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                {t('Reset')}
              </button>
            )}
            {configSaveSuccess && (
              <span className="text-xs text-green-500">{t('Saved')}</span>
            )}
          </div>
        </SettingsGroup>
      )}

      {/* ── Group 4: Model & Capabilities ── */}
      <SettingsGroup
        id="settings-group-model-capabilities"
        title={t('Model & Capabilities')}
        summary={`${modelSummary} · ${t('{{count}} capabilities on', { count: consumedCapabilities })}`}
      >
        <div className="space-y-3">
          <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            {t('Model')}
          </h3>
          <AppModelSelector
            disabled={modelSaving}
            modelSourceId={app.userOverrides.modelSourceId}
            modelId={app.userOverrides.modelId}
            recommendedModel={specRecommendedModel}
            engineId={app.userOverrides.engineId ?? defaultEngine}
            onChange={async (sourceId, modelId) => {
              setModelError(null)
              setModelSaving(true)
              try {
                await saveEngineModelOverrides({ modelSourceId: sourceId, modelId })
              } catch (error) {
                setModelError(error instanceof Error ? t(error.message) : t('Failed to save. Please try again.'))
              } finally { setModelSaving(false) }
            }}
          />
          {modelSaving && <p role="status" className="text-xs text-muted-foreground">{t('Saving…')}</p>}
          {modelError && <p role="alert" className="text-xs text-destructive">{modelError}</p>}
          {!sourceCompatibility.compatible && (
            <p role="alert" className="text-xs text-destructive">{sourceCompatibility.code === 'codex-unsupported-group' ? t('Codex cannot use a load-balancing group. Choose a single model account or another engine.') : t(sourceCompatibility.message)}</p>
          )}
        </div>

        {/* Built-in capabilities the runtime grants (automation only) */}
        {isAutomation && (
          <AppCapabilitiesSection app={app} appId={appId} onRequireRestart={onRequireRestart} />
        )}
      </SettingsGroup>

      {/* ── Group 5: Tools & Resources ──
          Everything the digital human reaches for beyond its built-in
          capabilities: declared MCP connections, skills, knowledge, and the
          sites it needs a logged-in browser session for. */}
      {(isAutomation || browserLoginEntries.length > 0) && (
        <SettingsGroup
          id="settings-group-tools"
          title={t('Tools & Resources')}
        >
        {isAutomation && (
          <div className="space-y-4">
            <AppMcpDepsSection app={app} appId={appId} onRequireRestart={onRequireRestart} />
            <AppSkillsSection appId={appId} spaceId={app.spaceId} />
            <AppKnowledgeSection appId={appId} />
          </div>
        )}

        {/* ── Required Logins ── */}
        {browserLoginEntries.length > 0 && (
          <div className="space-y-2">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground flex items-center gap-1.5">
              <Globe className="w-3.5 h-3.5" />
              {t('Required Logins')}
            </h3>
            <div className="space-y-1">
              {browserLoginEntries.map(entry => (
                <button
                  key={entry.url}
                  onClick={() => {
                    api.openLoginWindow(entry.url, entry.label)
                  }}
                  className="w-full flex items-center justify-between gap-2 px-3 py-2 text-left rounded-lg bg-secondary/50 border border-border hover:bg-secondary transition-colors group"
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <Globe className="w-3.5 h-3.5 text-amber-500 flex-shrink-0" />
                    <span className="text-sm text-foreground truncate">{entry.label}</span>
                  </div>
                  <ExternalLink className="w-3.5 h-3.5 text-muted-foreground opacity-0 group-hover:opacity-100 transition-opacity flex-shrink-0" />
                </button>
              ))}
            </div>
            <p className="text-xs text-muted-foreground">
              {t('Click to open the website and log in via the Halo browser.')}
            </p>
          </div>
        )}
        </SettingsGroup>
      )}

      {/* ── Group 6: Messages & Notifications ──
          One place for every way this digital human reaches the user: desktop
          notifications, outbound message channels, and the inbound bot it
          answers on. */}
      <SettingsGroup
        id="settings-group-notifications"
        title={t('Messages & Notifications')}
        summary={(app.userOverrides.notificationLevel ?? 'important') === 'all' ? t('All')
          : (app.userOverrides.notificationLevel ?? 'important') === 'none' ? t('None')
          : t('Important')}
      >
        {/* System notification level */}
        <div className="space-y-2">
          <span className="text-sm text-foreground flex items-center gap-1.5">
            <Bell className="w-3.5 h-3.5 text-muted-foreground" />
            {t('System Notifications')}
          </span>
          <div className="flex flex-wrap gap-1.5">
            {([
              { value: 'important', label: t('Important') },
              { value: 'all', label: t('All') },
              { value: 'none', label: t('None') },
            ] as const).map(opt => (
              <button
                key={opt.value}
                onClick={async () => {
                  await updateAppOverrides(appId, {
                    notificationLevel: opt.value === 'important' ? undefined : opt.value,
                  })
                }}
                className={`px-2.5 py-1 text-xs rounded-md transition-colors ${
                  (app.userOverrides.notificationLevel ?? 'important') === opt.value
                    ? 'bg-primary text-primary-foreground'
                    : 'bg-secondary text-muted-foreground hover:text-foreground hover:bg-secondary/80'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
          <p className="text-xs text-muted-foreground">
            {(app.userOverrides.notificationLevel ?? 'important') === 'all'
              ? t('Notify on every execution result')
              : (app.userOverrides.notificationLevel ?? 'important') === 'none'
                ? t('No desktop notifications')
                : t('Notify on milestones, escalations, and outputs')}
          </p>
        </div>

        {/* Message channels + reachable contacts */}
        {isAutomation && (
          <div className="space-y-2">
            <div className="flex items-center gap-1.5">
              <Send className="w-3.5 h-3.5 text-muted-foreground" />
              <span className="text-sm text-foreground">{t('Message Channels')}</span>
            </div>
            <p className="text-xs text-muted-foreground">
              {t('Notification channels and contacts available to this digital human')}
            </p>
            <AppNotifyChannelsSection
              appId={appId}
              imPushEnabled={resolvePermission(app, 'im-push')}
            />
          </div>
        )}

        {/* Bot binding — the conversation with this digital human from outside
            Halo lives on its own session browser, reached from its settings. */}
        {isAutomation && <AppBotBindingSection appId={appId} appName={resolvedSpec.name} spaceId={app.spaceId} />}
        <AppExternalChannelsCard appId={appId} spaceId={app.spaceId} />
      </SettingsGroup>

      {/* ── Group 7: Advanced (collapsed by default) ── */}
      <div id="settings-group-advanced" className="scroll-mt-4 bg-card border border-border-soft rounded-xl px-4 py-4 sm:px-5">
        <Disclosure title={t('Advanced')} persistKey={ADVANCED_EXPANDED_KEY}>
          {isAutomation && <AppEngineSelector key={appId} app={app} onChange={engineId => saveEngineModelOverrides({ engineId })} />}

          {/* Observability scope: digital-human level beats the global switch. */}
          {isAutomation && (
            <div className="space-y-2">
              <span className="text-sm text-foreground flex items-center gap-1.5">
                <Activity className="w-3.5 h-3.5 text-muted-foreground" />
                {t('Observability export')}
              </span>
              <div className="flex flex-wrap gap-1.5">
                {([
                  { value: 'inherit', label: t('Follow global') },
                  { value: 'on', label: t('On') },
                  { value: 'off', label: t('Off') },
                ] as const).map(opt => {
                  const override = app.userOverrides.observabilityEnabled
                  const active = opt.value === 'inherit' ? override === undefined : opt.value === 'on' ? override === true : override === false
                  const choose = async () => {
                    if (active) return // already selected — no dialog, no redundant write
                    // Turning this digital human on exports its turns without
                    // the global toggle ever being touched — ask the same
                    // privacy question the global switch asks.
                    if (opt.value === 'on') {
                      const confirmed = await showConfirm({
                        title: t('Send conversation data to a third-party service?'),
                        message: t('When observability is on for this digital human, its turns (prompts, replies, tool calls) are sent to the external service configured in Settings > Advanced.'),
                        confirmLabel: t('Enable'),
                        cancelLabel: t('Cancel'),
                        variant: 'warning',
                      })
                      if (!confirmed) return
                    }
                    await updateAppOverrides(appId, { observabilityEnabled: opt.value === 'inherit' ? undefined : opt.value === 'on' })
                  }
                  return (
                    <button
                      key={opt.value}
                      aria-pressed={active}
                      onClick={() => void choose()}
                      className={`px-2.5 py-1 text-xs rounded-md transition-colors ${
                        active
                          ? 'bg-primary text-primary-foreground'
                          : 'bg-secondary text-muted-foreground hover:text-foreground hover:bg-secondary/80'
                      }`}
                    >
                      {opt.label}
                    </button>
                  )
                })}
              </div>
              <p className="text-xs text-muted-foreground">
                {t('Send this digital human’s turns (prompts, replies, tool calls) to the observability service configured in Settings > Advanced.')}
              </p>
            </div>
          )}

          <UpgradeSection app={app} appId={appId} t={t} />
          {DialogComponent}

          {/* ── Spec Info (read-only summary + data directory) ── */}
          <div className="space-y-2">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground flex items-center gap-1.5">
              <FileCode className="w-3.5 h-3.5" />
              {t('App Spec')}
            </h3>
            <div className="bg-secondary rounded-lg p-3 text-xs font-mono space-y-1">
              <div className="flex gap-2">
                <span className="text-muted-foreground w-20 flex-shrink-0">{t('Type')}</span>
                <span className="text-foreground">{t(appTypeLabel(app.spec.type))}</span>
              </div>
              <div className="flex gap-2">
                <span className="text-muted-foreground w-20 flex-shrink-0">{t('Version')}</span>
                <span className="text-foreground">{app.spec.version}</span>
              </div>
              <div className="flex gap-2">
                <span className="text-muted-foreground w-20 flex-shrink-0">{t('Spec')}</span>
                <span className="text-foreground">v{app.spec.spec_version}</span>
              </div>
              {subscriptions.length > 0 && (
                <div className="flex gap-2">
                  <span className="text-muted-foreground w-20 flex-shrink-0">{t('Triggers')}</span>
                  <span className="text-foreground">
                    {subscriptions.map(s => s.source.type).join(', ')}
                  </span>
                </div>
              )}
              {app.spaceId && spaceName && (
                <div className="flex gap-2 items-center">
                  <span className="text-muted-foreground w-20 flex-shrink-0 flex items-center gap-1">
                    {t('Workspace')}
                    <InfoTip text={t('The workspace folder where the digital human saves code files, task outputs, and work artifacts.')} />
                  </span>
                  <button
                    onClick={() => useSpaceStore.getState().openSpaceFolder(app.spaceId!)}
                    className="text-foreground hover:text-primary transition-colors flex items-center gap-1 group"
                  >
                    <FolderOpen className="w-3 h-3 text-muted-foreground group-hover:text-primary transition-colors" />
                    <span className="underline decoration-dotted underline-offset-2">{spaceName}</span>
                  </button>
                </div>
              )}
              <div className="flex gap-2 items-start">
                <span className="text-muted-foreground w-20 flex-shrink-0 pt-px flex items-center gap-1">
                  {t('Memory Files')}
                  <InfoTip text={t('Internal runtime state (memory.md and run history). Separate from workspace files and not affected by space operations.')} />
                </span>
                <div className="min-w-0 flex-1">
                  {dataPath && (
                    <p className="text-foreground/60 truncate text-[11px] leading-relaxed select-all" title={dataPath}>
                      {dataPath}
                    </p>
                  )}
                  <button
                    onClick={handleOpenDataFolder}
                    className="text-foreground hover:text-primary transition-colors flex items-center gap-1 group mt-0.5"
                    title={t('Reveal in Finder')}
                  >
                    <FolderOpen className="w-3 h-3 text-muted-foreground group-hover:text-primary transition-colors" />
                    <span className="underline decoration-dotted underline-offset-2">
                      {t('Reveal in Finder')}
                    </span>
                  </button>
                </div>
              </div>
            </div>
          </div>

          {/* ── Memory: this digital human's own memory, and read-only access
              to what its workspace has learned. ── */}
          {isAutomation && (
            <div className="space-y-3">
              <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                {t('Memory')}
              </h3>
              <MemorySettingsPanel
                settings={resolveMemorySettings(app.userOverrides.memory)}
                onChange={async (next) => {
                  // One change at a time: a second click before the first is
                  // saved would be computed from settings that are about to change.
                  setSavingMemory(true)
                  setMemoryError(null)
                  const ok = await updateAppOverrides(appId, { memory: next })
                  setSavingMemory(false)
                  if (!ok) setMemoryError(t('Memory settings could not be saved. Please try again.'))
                }}
                disabled={savingMemory}
                loadStatus={loadMemoryStatus}
                consolidateNow={consolidateMemoryNow}
              />
              {memoryError && <p className="text-xs text-destructive">{memoryError}</p>}
              {app.spaceId && (
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="text-sm text-foreground">{t('Use workspace memory')}</div>
                    <p className="text-xs text-muted-foreground mt-0.5">
                      {resolveMemorySettings(app.userOverrides.memory).enabled
                        ? t('Let this digital human read the topics its workspace has learned, read-only, in every conversation it has. Applies to new conversations.')
                        : t('Turn memory on to use this.')}
                    </p>
                  </div>
                  <Switch
                    checked={app.userOverrides.spaceMemoryAccess === true}
                    disabled={!resolveMemorySettings(app.userOverrides.memory).enabled}
                    onCheckedChange={async (checked) => {
                      await updateAppOverrides(appId, { spaceMemoryAccess: checked ? true : undefined })
                    }}
                  />
                </div>
              )}
            </div>
          )}

          {/* ── Runtime Control: escape hatch for restarting the agent. Not in
              Danger Zone because restart is non-destructive (no data loss). ── */}
          <div className="space-y-2">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              {t('Runtime Control')}
            </h3>
            <div className="flex flex-wrap items-center gap-2">
              <button
                onClick={onRestartAgent}
                disabled={restarting}
                className="flex items-center gap-1.5 px-3 py-1.5 text-sm text-foreground hover:text-primary border border-border hover:border-primary/60 rounded-lg transition-colors disabled:opacity-50"
              >
                {restarting
                  ? <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  : <RefreshCw className="w-3.5 h-3.5" />}
                {t('Restart {{name}}', { name: 'Agent' })}
              </button>
              {restartedAt !== null && (
                <span className="text-xs text-green-500">{t('Restarted')}</span>
              )}
            </div>
            <p className="text-[11px] text-muted-foreground/60">
              {t('Reloads the prompt and configuration for this digital human across all chat channels. Conversation history is preserved.')}
              {' '}{t('To start every conversation afresh, use “{{action}}” below.', { action: t('Clear all conversations') })}
            </p>
          </div>

          {/* ── Danger Zone ── */}
          <div className="space-y-2 rounded-lg bg-destructive/[0.02] p-3">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-destructive">
              {t('Danger zone')}
            </h3>
            {showClearMemoryConfirm ? (
              <div className="p-3 border border-orange-400/30 rounded-lg space-y-2">
                <div className="flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 text-orange-400 flex-shrink-0 mt-0.5" />
                  <p className="text-sm text-muted-foreground">
                    {t('This will permanently delete all memory files (memory.md and run history). The app will start fresh on its next run.')}
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    onClick={async () => {
                      setClearingMemory(true)
                      try {
                        const res = await api.appClearMemory(appId)
                        if (!res.success) {
                          console.error('[AppConfigPanel] clearAppMemory failed:', res.error)
                        }
                      } catch (err) {
                        console.error('[AppConfigPanel] clearAppMemory error:', err)
                      } finally {
                        setClearingMemory(false)
                        setShowClearMemoryConfirm(false)
                      }
                    }}
                    disabled={clearingMemory}
                    className="flex items-center gap-1.5 px-3 py-1.5 text-sm text-orange-400 hover:text-orange-300 border border-orange-400/30 hover:border-orange-400/60 rounded-lg transition-colors disabled:opacity-50"
                  >
                    {clearingMemory ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Trash2 className="w-3.5 h-3.5" />}
                    {t('Confirm Clear')}
                  </button>
                  <button
                    onClick={() => setShowClearMemoryConfirm(false)}
                    disabled={clearingMemory}
                    className="px-3 py-1.5 text-sm text-muted-foreground hover:text-foreground rounded-lg transition-colors disabled:opacity-50"
                  >
                    {t('Cancel')}
                  </button>
                </div>
              </div>
            ) : showUninstallConfirm ? (
              <div className="p-3 border border-red-400/30 rounded-lg space-y-2">
                <div className="flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 text-red-400 flex-shrink-0 mt-0.5" />
                  <p className="text-sm text-muted-foreground">
                    {t('Are you sure you want to uninstall this app? You can reinstall it later.')}
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    onClick={async () => {
                      const ok = await uninstallApp(appId)
                      setShowUninstallConfirm(false)
                      // Leave the settings of an app that no longer runs; the
                      // uninstalled view offers reinstall/delete instead.
                      if (ok) useAppsPageStore.getState().selectApp(appId, 'uninstalled')
                    }}
                    className="px-3 py-1.5 text-sm text-red-400 hover:text-red-300 border border-red-400/30 hover:border-red-400/60 rounded-lg transition-colors"
                  >
                    {t('Confirm Uninstall')}
                  </button>
                  <button
                    onClick={() => setShowUninstallConfirm(false)}
                    className="px-3 py-1.5 text-sm text-muted-foreground hover:text-foreground rounded-lg transition-colors"
                  >
                    {t('Cancel')}
                  </button>
                </div>
              </div>
            ) : (
              <>
                <div className="flex flex-wrap gap-2">
                  <button
                    onClick={() => setShowClearMemoryConfirm(true)}
                    className="flex items-center gap-1.5 px-3 py-1.5 text-sm text-orange-400 hover:text-orange-300 border border-orange-400/30 hover:border-orange-400/60 rounded-lg transition-colors"
                  >
                    <Trash2 className="w-4 h-4" />
                    {t('Clear Memory')}
                  </button>
                  <button
                    onClick={() => setShowUninstallConfirm(true)}
                    className="flex items-center gap-1.5 px-3 py-1.5 text-sm text-red-400 hover:text-red-300 border border-red-400/30 hover:border-red-400/60 rounded-lg transition-colors"
                  >
                    <Unplug className="w-4 h-4" />
                    {t('Uninstall')}
                  </button>
                </div>
                <p className="text-[11px] text-muted-foreground/60 mt-1">
                  {t('Memory is the internal runtime state (memory.md and run history). Clearing it does not affect files in the space.')}
                </p>
              </>
            )}
            <AppClearChatsAction appId={appId} />
          </div>
        </Disclosure>
      </div>
      </div>
    </div>
  )
}

// ============================================
// YAML Tab Content
// ============================================

interface YamlTabProps {
  app: InstalledApp
  appId: string
  t: (s: string, opts?: Record<string, unknown>) => string
  /** See SettingsTabProps.onRequireRestart */
  onRequireRestart: () => void
}

function YamlTab({ app, appId, t, onRequireRestart }: YamlTabProps) {
  const { updateAppSpec, exportApp } = useAppsStore()

  const [yamlContent, setYamlContent] = useState(() => specToYaml(app.spec))
  const [originalYaml, setOriginalYaml] = useState(() => specToYaml(app.spec))
  const [saving, setSaving] = useState(false)
  const [saveSuccess, setSaveSuccess] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [exporting, setExporting] = useState(false)

  // Sync when app spec changes externally (e.g. after Settings tab save)
  useEffect(() => {
    const fresh = specToYaml(app.spec)
    setYamlContent(fresh)
    setOriginalYaml(fresh)
    setSaveSuccess(false)
    setError(null)
  }, [app.id, app.spec])

  const hasChanges = yamlContent !== originalYaml

  async function handleSave() {
    setError(null)

    // Parse YAML
    let parsed: Record<string, unknown>
    try {
      parsed = parseYaml(yamlContent) as Record<string, unknown>
    } catch (e) {
      setError(t('Invalid YAML syntax'))
      return
    }

    if (!parsed || typeof parsed !== 'object') {
      setError(t('YAML must be an object'))
      return
    }

    // Prevent type changes
    if (parsed.type && parsed.type !== app.spec.type) {
      setError(t('Cannot change app type'))
      return
    }

    setSaving(true)

    // Detect whether the saved YAML changed a session-affecting field so the
    // manual-restart fallback banner is not raised for cosmetic edits.
    const promptChanged = parsed.system_prompt !== (app.spec.type === 'automation' ? app.spec.system_prompt : undefined)
    const configChanged = JSON.stringify(parsed.config_schema ?? null)
      !== JSON.stringify(app.spec.config_schema ?? null)

    // Send the full parsed spec as the patch. The backend applies JSON Merge
    // Patch, re-validates with Zod, and auto-restarts the chat session when a
    // session-affecting field changed — so edits apply on the next message.
    const ok = await updateAppSpec(appId, parsed)
    setSaving(false)

    if (ok) {
      setSaveSuccess(true)
      setTimeout(() => setSaveSuccess(false), 2000)
      if (promptChanged || configChanged) onRequireRestart()
    } else {
      setError(t('Failed to save. The server rejected the spec — check for validation errors.'))
    }
  }

  function handleReset() {
    setYamlContent(originalYaml)
    setError(null)
    setSaveSuccess(false)
  }

  async function handleExport() {
    setExporting(true)
    await exportApp(appId)
    setExporting(false)
  }

  return (
    <div className="space-y-3 flex flex-col" style={{ minHeight: 0 }}>
      <p className="text-xs text-muted-foreground">
        {t('Edit the full app spec as YAML. Changes are validated by the server before saving.')}
      </p>

      <Suspense fallback={
        <div className="h-96 flex items-center justify-center bg-secondary rounded-lg border border-border">
          <Loader2 className="w-5 h-5 animate-spin text-muted-foreground" />
        </div>
      }>
        <div className="border border-border rounded-lg overflow-hidden h-[45vh] sm:h-[60vh] min-h-[280px] sm:min-h-[320px]">
          <CodeMirrorEditor
            content={yamlContent}
            language="yaml"
            readOnly={false}
            onChange={setYamlContent}
          />
        </div>
      </Suspense>

      {error && (
        <p className="text-xs text-red-400">{error}</p>
      )}

      <div className="flex items-center gap-2">
        <button
          onClick={handleSave}
          disabled={!hasChanges || saving}
          className="flex items-center gap-1.5 px-3 py-1.5 text-sm bg-primary text-primary-foreground rounded-lg hover:bg-primary/90 transition-colors disabled:opacity-40"
        >
          {saving
            ? <Loader2 className="w-3.5 h-3.5 animate-spin" />
            : <Save className="w-3.5 h-3.5" />}
          {t('Save')}
        </button>
        {hasChanges && (
          <button
            onClick={handleReset}
            className="flex items-center gap-1.5 px-3 py-1.5 text-sm text-muted-foreground hover:text-foreground border border-border rounded-lg transition-colors"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            {t('Reset')}
          </button>
        )}
        {saveSuccess && (
          <span className="text-xs text-green-500">{t('Saved')}</span>
        )}

        <div className="flex-1" />

        <button
          onClick={handleExport}
          disabled={exporting}
          className="flex items-center gap-1.5 px-3 py-1.5 text-sm text-muted-foreground hover:text-foreground border border-border rounded-lg transition-colors disabled:opacity-40"
          title={t('Export as YAML file')}
        >
          {exporting
            ? <Loader2 className="w-3.5 h-3.5 animate-spin" />
            : <Download className="w-3.5 h-3.5" />}
          {t('Export')}
        </button>
      </div>
    </div>
  )
}

// ============================================
// Main Component
// ============================================

interface AppConfigPanelProps {
  appId: string
  /** Space name to display in the identity section */
  spaceName?: string
}

export function AppConfigPanel({ appId, spaceName }: AppConfigPanelProps) {
  const { t } = useTranslation()
  const { apps, restartAppAgent } = useAppsStore()
  const app = apps.find(a => a.id === appId)

  const [activeTab, setActiveTab] = useState<ConfigTab>('settings')
  const scheduleSubscription = app?.spec.type === 'automation'
    ? app.spec.subscriptions?.find(s => s.source.type === 'schedule')
    : undefined
  const workdayCalendarOffered = activeTab === 'settings' && !!scheduleSubscription
    && !!extractScheduleValue(scheduleSubscription)
    && offersWorkdayCalendar(scheduleSubscription, getCurrentLanguage())
  const [workdayCalendarVisibility, setWorkdayCalendarVisibility] = useState({ appId, visible: workdayCalendarOffered })
  const showWorkdayCalendar = workdayCalendarOffered
    || (workdayCalendarVisibility.appId === appId && workdayCalendarVisibility.visible)

  // Keep a shown control reversible for this panel visit, never for another app.
  if (workdayCalendarVisibility.appId !== appId || workdayCalendarVisibility.visible !== showWorkdayCalendar) {
    setWorkdayCalendarVisibility({ appId, visible: showWorkdayCalendar })
  }

  // Config changes auto-apply (the backend rebuilds the chat session on
  // permission/spec/config change). This hint stays as a visible, safe manual
  // fallback: if the background restart ever fails to take effect, the user can
  // force it. Raised by a session-affecting save, cleared on restart/dismiss.
  const [restartHinted, setRestartHinted] = useState(false)
  const [restarting, setRestarting] = useState(false)
  // Brief inline success indicator next to the Restart button. Auto-clears
  // after a few seconds so the user gets explicit confirmation that the
  // click did something — without it, a fast restart looks like a no-op.
  const [restartedAt, setRestartedAt] = useState<number | null>(null)

  // Reset hint + ephemeral indicators when switching apps so nothing bleeds
  // across panels.
  useEffect(() => {
    setRestartHinted(false)
    setRestarting(false)
    setRestartedAt(null)
  }, [appId])

  const handleRestartAgent = useCallback(async () => {
    setRestarting(true)
    try {
      const ok = await restartAppAgent(appId)
      if (ok) {
        setRestartHinted(false)
        setRestartedAt(Date.now())
      }
    } finally {
      setRestarting(false)
    }
  }, [appId, restartAppAgent])

  // Auto-clear the inline success indicator after ~2.5s.
  useEffect(() => {
    if (restartedAt === null) return
    const timer = setTimeout(() => setRestartedAt(null), 2500)
    return () => clearTimeout(timer)
  }, [restartedAt])

  if (!app) return null

  return (
    // No scroll container of its own: the page's detail pane scrolls, and a
    // second (never-scrolling) overflow context here would become the sticky
    // group nav's reference frame and keep it from ever sticking.
    <div className="px-6 py-4 sm:px-10 sm:py-6 space-y-4">
      {/* Tab switcher — right-aligned, above the grouped settings */}
      <div className="flex items-center gap-0.5 bg-secondary rounded-lg p-0.5 w-fit ml-auto">
        <button
          onClick={() => setActiveTab('settings')}
          className={`flex items-center gap-1.5 px-3 py-1.5 text-xs rounded-md transition-colors ${
            activeTab === 'settings'
              ? 'bg-background text-foreground shadow-sm'
              : 'text-muted-foreground hover:text-foreground'
          }`}
        >
          <Settings className="w-3.5 h-3.5" />
          {t('Settings')}
        </button>
        <button
          onClick={() => setActiveTab('yaml')}
          className={`flex items-center gap-1.5 px-3 py-1.5 text-xs rounded-md transition-colors ${
            activeTab === 'yaml'
              ? 'bg-background text-foreground shadow-sm'
              : 'text-muted-foreground hover:text-foreground'
          }`}
        >
          <Code className="w-3.5 h-3.5" />
          {t('YAML')}
        </button>
      </div>

      {/* Config changes apply automatically on the next message. This banner is
          a visible, safe manual fallback in case the background apply doesn't
          take effect — clicking is harmless and loses no data. */}
      {restartHinted && (
        <div
          role="status"
          className="flex flex-col sm:flex-row sm:items-start gap-2 sm:gap-3 p-3 rounded-lg border border-amber-400/30 bg-amber-400/5"
        >
          <div className="flex items-start gap-2 flex-1 min-w-0">
            <RefreshCw className="w-4 h-4 text-amber-500 flex-shrink-0 mt-0.5" />
            <div className="min-w-0">
              <p className="text-sm text-foreground">
                {t('Changes are saved and apply when the chat reloads its configuration. If the next message still uses old settings, restart the chat below.')}
              </p>
              <p className="text-xs text-muted-foreground mt-0.5">
                {t('No data is affected. Any work in progress will be stopped and interrupted.')}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-1 sm:flex-shrink-0 self-end sm:self-auto">
            <button
              onClick={handleRestartAgent}
              disabled={restarting}
              className="flex items-center gap-1.5 px-2.5 py-1 text-xs bg-primary text-primary-foreground rounded-md hover:bg-primary/90 transition-colors disabled:opacity-50"
            >
              {restarting
                ? <Loader2 className="w-3 h-3 animate-spin" />
                : <RefreshCw className="w-3 h-3" />}
              {t('Quick restart')}
            </button>
            <button
              onClick={() => setRestartHinted(false)}
              disabled={restarting}
              className="p-1 text-muted-foreground hover:text-foreground rounded-md transition-colors disabled:opacity-50"
              aria-label={t('Dismiss')}
              title={t('Dismiss')}
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* Tab content */}
      {activeTab === 'settings' && (
        <SettingsTab
          app={app}
          appId={appId}
          showWorkdayCalendar={showWorkdayCalendar}
          spaceName={spaceName}
          t={t}
          onRequireRestart={() => setRestartHinted(true)}
          onRestartAgent={handleRestartAgent}
          restarting={restarting}
          restartedAt={restartedAt}
        />
      )}
      {activeTab === 'yaml' && (
        <YamlTab
          app={app}
          appId={appId}
          t={t}
          onRequireRestart={() => setRestartHinted(true)}
        />
      )}

    </div>
  )
}

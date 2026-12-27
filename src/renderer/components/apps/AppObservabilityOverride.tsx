/**
 * AppObservabilityOverride — the per-digital-human observability scope
 * control (digital-human settings → Advanced).
 *
 * Scope priority: digital-human override > global > off, so a digital human
 * set to On keeps exporting even when the global switch reads Off (the copy
 * says so explicitly).
 *
 * Behavior:
 * - On is refused with an inline hint when the global connection fields for
 *   the configured target are missing/invalid (the global switch's guard,
 *   applied wherever export becomes enabled).
 * - Consent is asked on every effective false→true transition — On, and also
 *   Off → Follow global while the global switch is on — with the same full
 *   sensitive-content warning the global switch uses.
 */

import { useEffect, useState } from 'react'
import { Activity } from 'lucide-react'
import { useTranslation } from '../../i18n'
import { useAppsStore } from '../../stores/apps.store'
import { api } from '../../api'
import { useConfirmDialog } from '../../hooks/useConfirmDialog'
import type { HaloConfig } from '../../types'
import type { LangfuseObservabilityConfig } from '../../../shared/types/observability'
import { destinationProblems } from '../settings/observability-targets'

function globalEnabledProp(cfg: HaloConfig | null): boolean {
  return cfg?.observability?.langfuse?.enabled === true
}

interface AppObservabilityOverrideProps {
  appId: string
  override: boolean | undefined
  globalConfig: HaloConfig | null
}

const PROBLEM_TEXT_KEYS: Record<string, string> = {
  'invalid-url': 'a valid Base URL',
  'http-not-loopback': 'an https:// Base URL',
  'secret': 'a Secret Key',
  'public-key': 'a Public Key',
}

export function AppObservabilityOverride({ appId, override, globalConfig }: AppObservabilityOverrideProps) {
  const { t } = useTranslation()
  const { updateAppOverrides } = useAppsStore()
  const { showConfirm, DialogComponent } = useConfirmDialog()
  const [hint, setHint] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  // Reflect committed override immediately after write (props may lag), and
  // remember latest known global switch for display after Follow global.
  const [committedOverride, setCommittedOverride] = useState<boolean | undefined>(override)
  const [lastKnownGlobalEnabled, setLastKnownGlobalEnabled] = useState(globalEnabledProp(globalConfig))
  useEffect(() => {
    setCommittedOverride(override)
  }, [override])

  const langfuse = globalConfig?.observability?.langfuse
  const globalEnabled = lastKnownGlobalEnabled
  const format = langfuse?.format === 'otlp' || langfuse?.format === 'langsmith' ? langfuse.format : 'langfuse'
  const currentEffective = committedOverride ?? globalEnabled
  const connectionProblems = destinationProblems({
    baseUrl: langfuse?.baseUrl ?? '',
    publicKey: langfuse?.publicKey ?? '',
    secretKey: langfuse?.secretKey ?? '',
  }, format)
  // A saved On preference whose connection details were cleared is PAUSED,
  // not sending — the saved preference stays On until the user changes it.
  const isPaused = currentEffective && connectionProblems.length > 0

  const choose = async (value: 'inherit' | 'on' | 'off') => {
    const active = value === 'inherit' ? committedOverride === undefined : value === 'on' ? committedOverride === true : committedOverride === false
    if (active) return // unchanged: no extra prompt, no redundant write
    setFailed(false)
    setHint(null)
    // Turning OFF is independent of global state and never waits on a global read.
    if (value === 'off') {
      try {
        const ok = await updateAppOverrides(appId, { observabilityEnabled: false })
        if (ok === false) { setFailed(true); return }
        setCommittedOverride(false)
        setFailed(false)
      } catch {
        setFailed(true)
      }
      return
    }
    // Read CURRENT effective global settings at click time — another client
    // may have changed the global switch or connection fields since this
    // panel last rendered.
    let freshGlobal: LangfuseObservabilityConfig | null = langfuse ?? { enabled: false }
    try {
      const pending = api.getConfig?.()
      if (!pending) freshGlobal = null
      else {
        const res = await pending
        // Valid response without observability settings is a known OFF state,
        // NOT a failed refresh — only failed responses/exceptions block.
        if (res?.success && res.data) freshGlobal = (res.data as HaloConfig).observability?.langfuse ?? { enabled: false }
        else freshGlobal = null
      }
    } catch {
      freshGlobal = null
    }
    if (!freshGlobal) {
      // Refresh failed: never silently rely on stale state for a change that
      // may enable reporting — refuse and ask the user to retry.
      setHint(t('Could not verify current global settings. Try again before changing observability export.'))
      return
    }
    const freshGlobalEnabled = freshGlobal?.enabled === true
    const currentEffectiveNow = committedOverride ?? freshGlobalEnabled
    const nextEffective = value === 'on' ? true : freshGlobalEnabled
    if (nextEffective && value === 'on') {
      // The same transport validation as the global switch: an On that
      // cannot send is a silent no-op, so refuse with a pointer.
      const fmt = freshGlobal?.format === 'otlp' || freshGlobal?.format === 'langsmith' ? freshGlobal.format : 'langfuse'
      const problems = destinationProblems({
        baseUrl: freshGlobal?.baseUrl ?? '',
        publicKey: freshGlobal?.publicKey ?? '',
        secretKey: freshGlobal?.secretKey ?? '',
      }, fmt).map(problem => t(PROBLEM_TEXT_KEYS[problem]))
      if (problems.length > 0) {
        setHint(t('Observability is not fully configured ({{fields}}). Set it in Settings > Advanced first.', { fields: problems.join(', ') }))
        return
      }
    }
    // Consent follows the EFFECTIVE transition, not just the On button:
    // Off → Follow global while global is on enables this digital human too.
    if (!currentEffectiveNow && nextEffective) {
      const confirmed = await showConfirm({
        title: t('Send conversation data to a third-party service?'),
        message: t('When observability is on, the full content of conversations and tool calls — including code, file contents, and any secrets they mention — is sent to the configured external service for every AI turn.'),
        confirmLabel: t('Enable'),
        cancelLabel: t('Cancel'),
        variant: 'warning',
      })
      if (!confirmed) return
    }
    setHint(null)
    try {
      const ok = await updateAppOverrides(appId, { observabilityEnabled: value === 'inherit' ? undefined : value === 'on' })
      if (ok === false) {
        setFailed(true)
        return
      }
      setCommittedOverride(value === 'inherit' ? undefined : true)
      if (value === 'inherit') setLastKnownGlobalEnabled(freshGlobalEnabled)
      setFailed(false)
    } catch {
      setFailed(true)
    }
  }

  return (
    <div className="space-y-2" role="group" aria-label={t('Observability export')}>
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
          const active = opt.value === 'inherit' ? override === undefined : opt.value === 'on' ? override === true : override === false
          return (
            <button
              key={opt.value}
              type="button"
              aria-pressed={active}
              onClick={() => void choose(opt.value)}
              className={`px-2.5 py-1 text-xs rounded-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 ${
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
      {isPaused
        ? <p className="text-xs text-halo-warning">{t('Paused — observability connection settings are incomplete. Complete them in Settings > Advanced to resume export for this digital human.')}</p>
        : currentEffective
          ? <p className="text-xs text-muted-foreground">{t('This digital human’s turns are sent to the observability service configured in Settings > Advanced.')}</p>
          : <p className="text-xs text-muted-foreground">{t('Turns are not exported for this digital human.')}</p>}
      {hint && <p role="alert" className="text-xs text-halo-warning">{hint}</p>}
      {failed && <p role="alert" className="text-xs text-destructive">{t('Could not save the change. Please try again.')}</p>}
      {DialogComponent}
    </div>
  )
}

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
import { isVerifiedConfigRead } from '../../../shared/observability-read'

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
  // One committed choice and one current global snapshot drive BOTH selection
  // highlight, confirmation baseline, and status text — never separate props.
  const [committedChoice, setCommittedChoice] = useState<boolean | undefined>(override)
  const [globalNow, setGlobalNow] = useState<{ enabled: boolean; langfuse?: LangfuseObservabilityConfig }>(() => ({
    enabled: globalConfig?.observability?.langfuse?.enabled === true,
    langfuse: globalConfig?.observability?.langfuse,
  }))
  useEffect(() => {
    setCommittedChoice(override)
  }, [override])
  useEffect(() => {
    setGlobalNow({
      enabled: globalConfig?.observability?.langfuse?.enabled === true,
      langfuse: globalConfig?.observability?.langfuse,
    })
  }, [globalConfig])

  const langfuse = globalNow.langfuse
  const format = langfuse?.format === 'otlp' || langfuse?.format === 'langsmith' ? langfuse.format : 'langfuse'
  const currentEffective = committedChoice ?? globalNow.enabled
  const connectionProblems = destinationProblems({
    baseUrl: langfuse?.baseUrl ?? '',
    publicKey: langfuse?.publicKey ?? '',
    secretKey: langfuse?.secretKey ?? '',
  }, format)
  const isPaused = currentEffective && connectionProblems.length > 0

  const choose = async (value: 'inherit' | 'on' | 'off') => {
    const active = value === 'inherit' ? committedChoice === undefined : value === 'on' ? committedChoice === true : committedChoice === false
    if (active) return // unchanged: no extra prompt, no redundant write
    setFailed(false)
    setHint(null)
    // Turning OFF is independent of global state and never waits on a global read.
    if (value === 'off') {
      try {
        const ok = await updateAppOverrides(appId, { observabilityEnabled: false })
        if (ok === false) { setFailed(true); return }
        setCommittedChoice(false)
        setFailed(false)
      } catch {
        setFailed(true)
      }
      return
    }

    // Read CURRENT global settings at click time. An unreadable fallback
    // (configEpoch: -1 / CONFIG_UNREADABLE) is NOT a verified Off — refuse
    // changes that may enable reporting when refresh is unverified.
    let freshGlobal: LangfuseObservabilityConfig | null = null
    try {
      const pending = api.getConfig?.()
      if (pending) {
        const res = await pending
        if (isVerifiedConfigRead(res)) {
          const data = res.data as unknown as HaloConfig
          freshGlobal = data.observability?.langfuse ?? { enabled: false }
        }
      }
    } catch {
      freshGlobal = null
    }
    if (!freshGlobal) {
      setHint(t('Could not verify current global settings. Try again before changing observability export.'))
      return
    }

    const freshGlobalEnabled = freshGlobal.enabled === true
    const currentEffectiveNow = committedChoice ?? freshGlobalEnabled
    const nextEffective = value === 'on' ? true : freshGlobalEnabled
    if (nextEffective && value === 'on') {
      const fmt = freshGlobal.format === 'otlp' || freshGlobal.format === 'langsmith' ? freshGlobal.format : 'langfuse'
      const problems = destinationProblems({
        baseUrl: freshGlobal.baseUrl ?? '',
        publicKey: freshGlobal.publicKey ?? '',
        secretKey: freshGlobal.secretKey ?? '',
      }, fmt).map(problem => t(PROBLEM_TEXT_KEYS[problem]))
      if (problems.length > 0) {
        setHint(t('Observability is not fully configured ({{fields}}). Set it in Settings > Advanced first.', { fields: problems.join(', ') }))
        return
      }
    }
    // Confirmation for an actual off→on change, including when settings changed elsewhere.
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
    try {
      const nextChoice = value === 'inherit' ? undefined : true
      const ok = await updateAppOverrides(appId, { observabilityEnabled: nextChoice })
      if (ok === false) {
        setFailed(true)
        return
      }
      // Commit choice AND current global snapshot together so selection,
      // switch readiness and status all render from the same current state.
      setCommittedChoice(nextChoice)
      setGlobalNow({ enabled: freshGlobal.enabled === true, langfuse: freshGlobal })
      setHint(null)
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
          // Selection uses the SAME committed choice as clicks.
          const active = opt.value === 'inherit' ? committedChoice === undefined : opt.value === 'on' ? committedChoice === true : committedChoice === false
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

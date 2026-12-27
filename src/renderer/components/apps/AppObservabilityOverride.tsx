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

import { useEffect, useRef, useState } from 'react'
import { Activity } from 'lucide-react'
import { useTranslation } from '../../i18n'
import { useAppsStore } from '../../stores/apps.store'
import { api } from '../../api'
import { useConfirmDialog } from '../../hooks/useConfirmDialog'
import { useServerBackend } from '../../hooks/useServerBackend'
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
  'project-header': 'a Latin-1 LangSmith project name',
}

export function AppObservabilityOverride({ appId, override, globalConfig }: AppObservabilityOverrideProps) {
  const { t } = useTranslation()
  const { updateAppOverrides } = useAppsStore()
  const { showConfirm, DialogComponent } = useConfirmDialog()
  const serverBackend = useServerBackend()
  // Mirror SettingsPage: browser attached to a desktop hides Advanced; headless-server web keeps it.
  const pointsToDesktopSettings = api.isRemoteMode() && !serverBackend
  const [hint, setHint] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  // One committed choice and one current global snapshot drive BOTH selection
  // highlight, confirmation baseline, and status text — never separate props.
  // `committedChoice` is ONLY the last choice confirmed saved (never optimistic).
  // `requestedChoiceRef` holds the in-flight user intent while a flow is active,
  // and is released back to the last saved choice on cancel/validation/read/write
  // failure (only when that flow is still the latest — never resets a newer choice).
  // Saved choice always comes from the app record (`override` prop) — never a second cached copy.
  const [committedChoice, setCommittedChoice] = useState<boolean | undefined>(override)
  // Inherited global freshness is unknown until a fresh read verifies it on mount:
  // start 'pending' (unknown neutral text, never stale Off/On or premature failure).
  const [globalStatusMode, setGlobalStatusModeState] = useState<'verified' | 'pending' | 'unverified'>(override === undefined ? 'pending' : 'verified')
  const globalStatusRef = useRef<'verified' | 'pending' | 'unverified'>(override === undefined ? 'pending' : 'verified')
  const setGlobalStatusMode = (mode: 'verified' | 'pending' | 'unverified') => {
    globalStatusRef.current = mode
    setGlobalStatusModeState(mode)
  }
  const committedRef = useRef<boolean | undefined>(override)
  const choiceSeqRef = useRef(0) // monotonic sequence: superseded flows never write or prompt late
  const requestedChoiceRef = useRef<boolean | undefined>(override)
  const pendingFlowSeqRef = useRef<number | null>(null)
  const writeTailRef = useRef<Promise<unknown>>(Promise.resolve()) // serialize per-app writes so last choice lands last
  const lastOwnWriteValueRef = useRef<{ has: boolean; value: boolean | undefined }>({ has: false, value: override })
  const lastPropOverrideRef = useRef<boolean | undefined>(override)
  const initialGlobalLangfuse = globalConfig?.observability?.langfuse
  const [globalNow, setGlobalNow] = useState<{ enabled: boolean; langfuse?: LangfuseObservabilityConfig }>(() => ({
    enabled: initialGlobalLangfuse?.enabled === true,
    langfuse: initialGlobalLangfuse,
  }))
  const lastPropLangfuseKeyRef = useRef(JSON.stringify(globalConfig?.observability?.langfuse ?? null))
  const globalReadSeqRef = useRef(0) // monotonic per-instance read sequence: only newest global read may commit global status
  useEffect(() => {
    if (Object.is(override, lastPropOverrideRef.current)) return
    lastPropOverrideRef.current = override
    // An earlier own write's refresh can deliver its `override` value AFTER a
    // newer user choice has already started — that echo is NOT an external
    // change and must NOT invalidate the newer in-flight choice sequence.
    const isOwnWriteEcho = lastOwnWriteValueRef.current.has && Object.is(override, lastOwnWriteValueRef.current.value)
    committedRef.current = override
    setCommittedChoice(override)
    if (isOwnWriteEcho && pendingFlowSeqRef.current !== null) {
      return // keep newer in-flight flow (seq, requestedChoiceRef) untouched
    }
    if (pendingFlowSeqRef.current === null || !isOwnWriteEcho) {
      choiceSeqRef.current += 1
      pendingFlowSeqRef.current = null
      requestedChoiceRef.current = override
    }
  }, [override])
  const propLangfuseKey = JSON.stringify(globalConfig?.observability?.langfuse ?? null)
  useEffect(() => {
    // Ignore unrelated store refreshes (e.g. model list refresh copying the old
    // cached settings into a new object): the langfuse value key is unchanged.
    if (propLangfuseKey === lastPropLangfuseKeyRef.current) return
    lastPropLangfuseKeyRef.current = propLangfuseKey
    const lf = globalConfig?.observability?.langfuse
    setGlobalNow({ enabled: lf?.enabled === true, langfuse: lf })
    setGlobalStatusMode('verified')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [propLangfuseKey])
  // Verify inherited global freshness on mount (once per mount; never a poll and never a write).
  // A newer user choice supersedes this mount read, so it can never clobber a later choice's status.
  useEffect(() => {
    // Only an inherited (Follow global) choice depends on global freshness at mount;
    // explicit On/Off never issues a mount global read just to render its status.
    if (committedRef.current !== undefined) return
    let cancelled = false
    const mountChoiceSeq = choiceSeqRef.current
    const readOrder = ++globalReadSeqRef.current
    void (async () => {
      try {
        const res = api.getConfig ? await api.getConfig() : null
        if (cancelled || readOrder !== globalReadSeqRef.current || mountChoiceSeq !== choiceSeqRef.current) return
        if (res && isVerifiedConfigRead(res)) {
          const data = res.data as unknown as HaloConfig
          const lf = data.observability?.langfuse ?? { enabled: false }
          setGlobalNow({ enabled: lf.enabled === true, langfuse: lf })
          setGlobalStatusMode('verified')
        } else {
          if (committedRef.current === undefined) setGlobalStatusMode('unverified')
        }
      } catch {
        if (!cancelled && readOrder === globalReadSeqRef.current && mountChoiceSeq === choiceSeqRef.current) {
          if (committedRef.current === undefined) setGlobalStatusMode('unverified')
        }
      }
    })()
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [appId])

  const langfuse = globalNow.langfuse
  const format = langfuse?.format === 'otlp' || langfuse?.format === 'langsmith' ? langfuse.format : 'langfuse'
  const currentEffective = committedChoice ?? globalNow.enabled
  const connectionProblems = destinationProblems({
    baseUrl: langfuse?.baseUrl ?? '',
    publicKey: langfuse?.publicKey ?? '',
    secretKey: langfuse?.secretKey ?? '',
  }, format)
  const enqueueWrite = (patch: { observabilityEnabled: boolean | undefined }): Promise<boolean> => {
    const run = writeTailRef.current.then(() => {
      lastOwnWriteValueRef.current = { has: true, value: patch.observabilityEnabled }
      return updateAppOverrides(appId, patch)
    })
    writeTailRef.current = run.catch(() => false)
    return run
  }
  /** Release this flow's pending intent back to last confirmed saved choice (no-op if superseded). */
  const releasePending = (seq: number) => {
    if (seq !== choiceSeqRef.current) return
    requestedChoiceRef.current = committedRef.current
    pendingFlowSeqRef.current = null
    // If we are STILL inheriting and status was 'pending' (e.g. the mount read was
    // invalidated by this choice's sequence bump and no choice read is left
    // running after this failure/cancel), finish the check as unverified rather
    // than leaving 'Checking…' stuck next to an error forever.
    if (committedRef.current === undefined && globalStatusRef.current === 'pending') {
      setGlobalStatusMode('unverified')
    }
  }

  const isPaused = currentEffective && connectionProblems.length > 0

  const choose = async (value: 'inherit' | 'on' | 'off') => {
    // While a choice flow is pending, compare against the requested choice
    // (so Off can override an in-flight write). When NO flow is pending,
    // compare against the SAVED choice (`committedRef.current`) — never a stale
    // request value released after an older flow superseded it.
    const compareChoice = pendingFlowSeqRef.current !== null ? requestedChoiceRef.current : committedRef.current
    const active = value === 'inherit' ? compareChoice === undefined : value === 'on' ? compareChoice === true : compareChoice === false
    if (active) return // unchanged (and not pending retry of a failed flow): no extra prompt or redundant write
    const seq = ++choiceSeqRef.current // supersede any older in-flight choice
    const targetChoice: boolean | undefined = value === 'inherit' ? undefined : value === 'on' ? true : false
    pendingFlowSeqRef.current = seq
    requestedChoiceRef.current = targetChoice
    setFailed(false)
    setHint(null)
    if (value === 'inherit') setGlobalStatusMode('pending') // pending read: neutral status, never failure text before failure
    // Turning OFF never waits on global reads. Its write is serialized AFTER
    // any already-started write so Off lands last on the server; committed
    // highlight/status only flips once the Off write actually SUCCEEDS.
    if (value === 'off') {
      try {
        const ok = await enqueueWrite({ observabilityEnabled: false })
        if (ok === false) {
          if (seq === choiceSeqRef.current) setFailed(true)
          releasePending(seq) // Off not saved -> stays clickable for retry
          return
        }
        // Every successful serialized write reflects what is now saved on
        // the server — even if a newer choice superseded it (the newer choice
        // may still fail). Only reset newer intent/errors when still latest.
        committedRef.current = false
        setCommittedChoice(false)
        setGlobalStatusMode('verified') // explicit saved Off resolves effective state regardless of global snapshot
        if (seq === choiceSeqRef.current) {
          requestedChoiceRef.current = false
          pendingFlowSeqRef.current = null
          setHint(null)
          setFailed(false)
        }
      } catch {
        if (seq === choiceSeqRef.current) setFailed(true)
        releasePending(seq)
      }
      return
    }

    // Read CURRENT saved choice AND CURRENT global state at click time.
    let freshGlobal: LangfuseObservabilityConfig | null = null
    let savedChoice: boolean | undefined = committedRef.current
    try {
      const pending = api.getConfig?.()
      if (pending) {
        const readOrder = ++globalReadSeqRef.current // supersedes any older mount/pre-save read's global update
        const res = await pending
        if (seq !== choiceSeqRef.current) return
        if (isVerifiedConfigRead(res)) {
          const data = res.data as unknown as HaloConfig
          freshGlobal = data.observability?.langfuse ?? { enabled: false }
          void readOrder
        }
      }
      if (seq !== choiceSeqRef.current) return
      // Read the actual saved per-app override from the server (another client
      // may have changed it). An unsuccessful app read is UNVERIFIED — never
      // treated as proof of the current choice.
      const appRead = api.appGet?.(appId)
      if (!appRead) throw new Error('appGet unavailable')
      const appRes = await appRead
      if (seq !== choiceSeqRef.current) return
      if (!appRes?.success || !appRes.data) throw new Error('appGet failed')
      if (typeof (appRes.data as { userOverrides?: unknown }).userOverrides === 'object' && (appRes.data as { userOverrides?: unknown }).userOverrides !== null) {
        const raw = (appRes.data as { userOverrides: { observabilityEnabled?: unknown } }).userOverrides.observabilityEnabled
        savedChoice = typeof raw === 'boolean' ? raw : undefined
      }
    } catch {
      freshGlobal = null
    }
    if (seq !== choiceSeqRef.current) return
    if (!freshGlobal) {
      releasePending(seq) // failed read -> option stays clickable for retry
      if (value === 'inherit' || committedRef.current === undefined) setGlobalStatusMode('unverified') // read actually failed
      setHint(t('Could not verify current global settings. Try again before changing observability export.'))
      return
    }

    const freshGlobalEnabled = freshGlobal.enabled === true
    const currentEffectiveNow = savedChoice ?? freshGlobalEnabled
    const nextEffective = value === 'on' ? true : freshGlobalEnabled
    if (nextEffective && value === 'on') {
      const fmt = freshGlobal.format === 'otlp' || freshGlobal.format === 'langsmith' ? freshGlobal.format : 'langfuse'
      const problems = destinationProblems({
        baseUrl: freshGlobal.baseUrl ?? '',
        publicKey: freshGlobal.publicKey ?? '',
        secretKey: freshGlobal.secretKey ?? '',
      }, fmt).map(problem => t(PROBLEM_TEXT_KEYS[problem]))
      if (problems.length > 0) {
        releasePending(seq) // validation failure -> retryable
        setHint(t(pointsToDesktopSettings
          ? 'Observability is not fully configured ({{fields}}). Set it in Settings > Advanced on the connected desktop first.'
          : 'Observability is not fully configured ({{fields}}). Set it in Settings > Advanced first.', { fields: problems.join(', ') }))
        return
      }
    }
    if (!currentEffectiveNow && nextEffective) {
      const confirmed = await showConfirm({
        title: t('Send conversation data to a third-party service?'),
        message: t('When observability is on, the full content of conversations and tool calls — including code, file contents, and any secrets they mention — is sent to the configured external service for every AI turn.'),
        confirmLabel: t('Enable'),
        cancelLabel: t('Cancel'),
        variant: 'warning',
      })
      if (seq !== choiceSeqRef.current) return // superseded — never touch newer choice
      if (!confirmed) {
        releasePending(seq) // user cancelled -> On can be clicked again
        return
      }
    }
    if (seq !== choiceSeqRef.current) return
    try {
      const nextChoice = value === 'inherit' ? undefined : true
      const ok = await enqueueWrite({ observabilityEnabled: nextChoice })
      if (ok === false) {
        if (seq === choiceSeqRef.current) setFailed(true)
        releasePending(seq) // failed write -> release pending choice for retry
        return
      }
      // 1) Record each successful write in WRITE ORDER BEFORE awaiting any read.
      //    A later Off that already landed is never clobbered by an older read.
      committedRef.current = nextChoice
      setCommittedChoice(nextChoice)
      if (seq === choiceSeqRef.current) {
        requestedChoiceRef.current = nextChoice
      }
      if (value !== 'inherit') {
        if (seq !== choiceSeqRef.current) return
        pendingFlowSeqRef.current = null
        setGlobalStatusMode('verified')
        setGlobalNow({ enabled: freshGlobal.enabled === true, langfuse: freshGlobal })
        setHint(null)
        setFailed(false)
        return
      }
      // 2) Follow global status refresh AFTER recording saved choice. Only a
      //    STILL-CURRENT refresh may update global status; saved choice above is final.
      const postReadOrder = ++globalReadSeqRef.current // supersede mount / pre-save read commits
      if (seq === choiceSeqRef.current) setGlobalStatusMode('pending') // waiting on refresh — neutral, no failure before failure
      let verifiedGlobal: LangfuseObservabilityConfig | null = null
      try {
        const postRead = api.getConfig ? await api.getConfig() : null
        if (postRead && isVerifiedConfigRead(postRead)) {
          const postData = postRead.data as unknown as HaloConfig
          verifiedGlobal = postData.observability?.langfuse ?? { enabled: false }
        }
      } catch { verifiedGlobal = null }
      if (seq !== choiceSeqRef.current || postReadOrder !== globalReadSeqRef.current) return // superseded -> never touch global status
      pendingFlowSeqRef.current = null
      if (verifiedGlobal) {
        setGlobalNow({ enabled: verifiedGlobal.enabled === true, langfuse: verifiedGlobal })
        setGlobalStatusMode('verified')
      } else {
        // Unverified post-save read: keep saved choice (Follow global) without claiming a definite effective state.
        setGlobalStatusMode('unverified')
      }
      setHint(null)
      setFailed(false)
    } catch {
      if (seq === choiceSeqRef.current) setFailed(true)
      releasePending(seq)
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
      {/* Inherited status pending/unknown has priority over Paused or stale snapshot claims */}
      {committedChoice === undefined && globalStatusMode !== 'verified'
        ? <p className="text-xs text-muted-foreground">{globalStatusMode === 'pending'
          ? t('Checking current global observability status…')
          : t('Could not verify current global settings. Try again before changing observability export.')}</p>
        : isPaused
          ? <p className="text-xs text-halo-warning">{pointsToDesktopSettings
            ? t('Paused — observability connection settings are incomplete. Complete them in Settings > Advanced on the connected desktop to resume export for this digital human.')
            : t('Paused — observability connection settings are incomplete. Complete them in Settings > Advanced to resume export for this digital human.')}</p>
          : currentEffective
            ? <p className="text-xs text-muted-foreground">{t('This digital human’s turns are sent to the observability service configured in Settings > Advanced.')}</p>
            : <p className="text-xs text-muted-foreground">{t('Turns are not exported for this digital human.')}</p>}
      {hint && <p role="alert" className="text-xs text-halo-warning">{hint}</p>}
      {failed && <p role="alert" className="text-xs text-destructive">{t('Could not save the change. Please try again.')}</p>}
      {DialogComponent}
    </div>
  )
}

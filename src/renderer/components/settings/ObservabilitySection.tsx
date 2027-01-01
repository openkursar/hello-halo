/**
 * ObservabilitySection — Settings > Advanced > Observability.
 *
 * Langfuse (primary) / OTLP-HTTP export settings. The secret key round-trips
 * per the existing credential convention: the desktop config read returns the
 * plaintext value (editable), while remote clients see the '***' mask; the
 * save path preserves the stored value when the client sends the sentinel (or
 * an empty input) back, and the explicit Clear action sends ''.
 *
 * A change of destination (target or host) never forwards the stored
 * credential across vendors/hosts — it is cleared and must be re-entered.
 * Enabling asks for privacy confirmation every time; transport validation
 * gates the enable on the fields the selected target actually sends.
 */

import { useEffect, useRef, useState } from 'react'
import { Activity, ChevronDown, ChevronRight } from 'lucide-react'
import { useTranslation } from '../../i18n'
import { api } from '../../api'
import type { HaloConfig } from '../../types'
import { Switch, switchRowHover } from '../ui/Switch'
import { useConfirmDialog } from '../../hooks/useConfirmDialog'
import type { ObservabilityFormat } from '../../../shared/types/observability'
import { destinationProblems, isDestinationChange, isByteString } from './observability-targets'
import { isVerifiedConfigRead } from '../../../shared/observability-read'

interface ObservabilitySectionProps {
  config: HaloConfig | null
  setConfig: (config: HaloConfig) => void
}

const PROBLEM_TEXT_KEYS: Record<string, string> = {
  'invalid-url': 'a valid Base URL (http:// or https:// with a host)',
  'http-not-loopback': 'an https:// Base URL (http:// is only allowed on localhost)',
  'secret': 'a Secret Key',
  'public-key': 'a Public Key',
  'project-header': 'a Latin-1 LangSmith project name',
}

export function ObservabilitySection({ config, setConfig }: ObservabilitySectionProps) {
  const { t } = useTranslation()
  const { showConfirm, DialogComponent } = useConfirmDialog()
  const [open, setOpen] = useState(false)
  const [saveFailed, setSaveFailed] = useState(false)
  const [clearSecret, setClearSecret] = useState(false)

  const langfuse = config?.observability?.langfuse
  const enabled = langfuse?.enabled === true
  const storedFormat: ObservabilityFormat = langfuse?.format === 'otlp' || langfuse?.format === 'langsmith' ? langfuse.format : 'langfuse'
  const secretConfigured = typeof langfuse?.secretKey === 'string' && langfuse.secretKey.length > 0

  const [baseUrl, setBaseUrl] = useState(langfuse?.baseUrl ?? '')
  const [publicKey, setPublicKey] = useState(langfuse?.publicKey ?? '')
  const [formatDraft, setFormatDraft] = useState<ObservabilityFormat>(storedFormat)
  const [secretDraft, setSecretDraft] = useState('')
  const [enableHint, setEnableHint] = useState<string | null>(null)
  const [conflictPending, setConflictPending] = useState(false)
  const [loadedConflictDestination, setLoadedConflictDestination] = useState<{ baseUrl: string; format: ObservabilityFormat; publicKey: string } | null>(null)
  /** Fields the user actually edited in this draft — untouched fields are omitted from Save. */
  const [touched, setTouched] = useState<Record<string, boolean>>({})
  /** True after a destination conflict: refresh config prop but KEEP drafts & touched. */
  const holdDraftRef = useRef(false)
  /** Server destination baseline this draft was composed against — background refresh alone never moves it. */
  const [draftSnapshot, setDraftSnapshot] = useState<{ baseUrl: string; format: ObservabilityFormat }>({
    baseUrl: langfuse?.baseUrl ?? '',
    format: storedFormat,
  })
  // Target edits are drafts until Save — no half-applied destinations.

  // Sync drafts only when the stored values actually change, not on every
  // config object identity change (an unrelated save must not wipe typing).
  const stored = JSON.stringify({ baseUrl: langfuse?.baseUrl ?? '', publicKey: langfuse?.publicKey ?? '', hasSecret: Boolean(langfuse?.secretKey), format: storedFormat })
  useEffect(() => {
    if (holdDraftRef.current) {
      holdDraftRef.current = false
      return
    }
    const hasLocalEdits = Object.values(touched).some(Boolean) || secretDraft.trim() !== '' || clearSecret
    if (hasLocalEdits) return // background refresh must not clobber or retarget an active draft
    setBaseUrl(langfuse?.baseUrl ?? '')
    setPublicKey(langfuse?.publicKey ?? '')
    setSecretDraft('')
    setClearSecret(false)
    setFormatDraft(storedFormat)
    setDraftSnapshot({ baseUrl: langfuse?.baseUrl ?? '', format: storedFormat })
    setTouched({})
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stored])

  // Whether the draft destination differs from the last committed baseline —
  // computed for render so the key placeholder/hint never promises "keep it"
  // when Save will actually clear the old key on a destination change.
  const draftDestinationChanged = isDestinationChange(
    { baseUrl: draftSnapshot.baseUrl, format: draftSnapshot.format },
    { baseUrl: baseUrl.trim(), format: formatDraft },
  )
  const savedPaused = enabled && destinationProblems({
    baseUrl: langfuse?.baseUrl ?? '',
    publicKey: langfuse?.publicKey ?? '',
    secretKey: langfuse?.secretKey ?? '',
  }, storedFormat).length > 0

  const validationProblems = (targetFormat: ObservabilityFormat, allowClearSecret = true): string[] => {
    const hasSecret = secretDraft.trim().length > 0 || (secretConfigured && !clearSecret && !isDestinationChange(
      { baseUrl: draftSnapshot.baseUrl, format: draftSnapshot.format },
      { baseUrl: baseUrl.trim(), format: targetFormat },
    ))
    const raw = destinationProblems({ baseUrl, publicKey, secretKey: hasSecret ? 'present' : '' }, targetFormat)
    // Clearing the secret is an explicit user action and must never be blocked.
    const filtered = allowClearSecret && clearSecret && !secretDraft.trim() ? raw.filter(problem => problem !== 'secret') : raw
    return filtered.map(problem => t(PROBLEM_TEXT_KEYS[problem]))
  }

  const hintFor = (problems: string[]): string =>
    t('Set {{fields}} before enabling observability.', { fields: problems.join(', ') })

  const save = async (patch: Record<string, unknown>) => {
    setSaveFailed(false)
    const nextFormat = (patch.format as ObservabilityFormat | undefined) ?? formatDraft
    // Saving an enabled-but-incomplete configuration would show "on" while
    // every turn is silently skipped — refuse with an inline hint instead.
    // The format being saved (not the stale state) decides what is required.
    const willBeEnabled = (patch.enabled as boolean | undefined) ?? enabled
    const problems = validationProblems(nextFormat)
    if (willBeEnabled && problems.length > 0) {
      setEnableHint(hintFor(problems))
      return false
    }
    // A destination change never forwards the stored credential across
    // vendors/hosts: it is cleared, and the user re-enters it for the new
    // destination. (While enabled without a fresh secret, the validation
    // above already refused.)
    const destinationChanged = isDestinationChange(
      { baseUrl: draftSnapshot.baseUrl, format: draftSnapshot.format },
      { baseUrl: baseUrl.trim(), format: nextFormat },
    )
    // Omit secretKey when the user neither typed a new secret, cleared it, nor
    // changed destination: server shallow-merge keeps the CURRENT stored
    // secret — a stale form never overwrites a secret changed elsewhere.
    const explicitClear = clearSecret && !secretDraft.trim()
    const touchesFields = touched.baseUrl || touched.publicKey || touched.format || Boolean(secretDraft.trim()) || explicitClear
    const newSecret = secretDraft.trim()
    const secretPatch = newSecret ? { secretKey: newSecret } : (explicitClear || destinationChanged ? { secretKey: '' } : {})
    // Ordinary Save preserves the latest switch state on the server: do NOT
    // include `enabled` unless `patch` explicitly supplies it (a toggle action).
    // Omit untouched connection fields too: another form's more recent
    // destination edits are never overwritten by this stale form.
    // Control metadata expectedDestination checks the destination THIS form
    // saw against commit-time destination on activation / connection or
    // credential edits — never on turn-off. It lives under observability (not
    // langfuse) so the controller strips it and never persists it.
    if (!touchesFields && Object.keys(patch).length === 0) return false // empty Save is a no-op; never resolves a conflict
    const body: Record<string, unknown> = {
      ...(touched.baseUrl ? { baseUrl: baseUrl.trim() } : {}),
      ...(touched.publicKey ? { publicKey: publicKey.trim() } : {}),
      ...(touched.format ? { format: formatDraft } : {}),
      ...secretPatch,
      ...patch, // explicit `enabled` only from handleToggle
    }
    const destinationDependent = 'enabled' in patch && patch.enabled === true
      || touched.baseUrl || touched.publicKey || touched.format || Boolean(secretDraft.trim()) || explicitClear
    const observabilityPayload: Record<string, unknown> = { langfuse: body }
    if (destinationDependent) {
      observabilityPayload.expectedDestination = JSON.stringify([
        draftSnapshot.format,
        draftSnapshot.baseUrl.trim().replace(/\/+$/, ''),
      ])
    }
    if (explicitClear) observabilityPayload.clearSecret = true
    // Snapshot of what THIS save submits; edits typed while Save is pending are kept.
    const submitted = { baseUrl, publicKey, format: formatDraft, secretDraft, clearSecret }
    const touchedAtSubmit = { ...touched }
    try {
      const result = await api.setConfig({ observability: observabilityPayload })
      const code = (result as { code?: string } | undefined)?.code
      if (!result.success || !result.data) {
        if (code === 'CONFIG_DESTINATION_CONFLICT') {
          // Keep the user's draft and touched flags; request a refresh of the
          // latest config for reference, skipping the draft-reset effect once.
          holdDraftRef.current = true
          setConflictPending(true)
          setLoadedConflictDestination(null) // not adoptable until a verified refresh lands
          setSaveFailed(false)
          setEnableHint(t('Destination changed elsewhere — your draft is kept. Review the latest destination and save again to apply it.'))
          refreshForConflict()
          return false
        }
        throw new Error(result.error || 'Settings could not be saved')
      }
      setConflictPending(false)
      const savedCfg = result.data as HaloConfig
      const savedLf = (savedCfg.observability?.langfuse ?? {}) as { baseUrl?: string; publicKey?: string; secretKey?: string; format?: ObservabilityFormat }
      const nextSavedFormat: ObservabilityFormat = savedLf.format === 'otlp' || savedLf.format === 'langsmith' ? savedLf.format : 'langfuse'
      // Clear dirty flags ONLY for fields unchanged since submit; advance the
      // baseline to the committed destination. Newer edits typed while Save
      // was pending stay in state AND stay dirty so they can be saved next.
      const unchanged: Record<string, boolean> = { baseUrl: false, publicKey: false, format: false }
      setBaseUrl(curr => { unchanged.baseUrl = curr === submitted.baseUrl; return unchanged.baseUrl ? (savedLf.baseUrl ?? '') : curr })
      setPublicKey(curr => { unchanged.publicKey = curr === submitted.publicKey; return unchanged.publicKey ? (savedLf.publicKey ?? '') : curr })
      setFormatDraft(curr => { unchanged.format = curr === submitted.format; return unchanged.format ? nextSavedFormat : curr })
      setDraftSnapshot({ baseUrl: savedLf.baseUrl ?? '', format: nextSavedFormat })
      setConfig(savedCfg)
      setSecretDraft(curr => curr === submitted.secretDraft ? '' : curr)
      if (submitted.clearSecret) setClearSecret(curr => (curr === true ? false : curr))
      setTouched(prev => {
        const next = { ...prev }
        if (unchanged.baseUrl) delete next.baseUrl
        if (unchanged.publicKey) delete next.publicKey
        if (unchanged.format) delete next.format
        return next
      })
      // Feedback reflects SAVED target + readiness (generic OTLP needs no key,
      // so an unauthenticated collector is NOT reported as paused):
      const effectiveSavedSecret = submitted.clearSecret && !newSecret ? '' : (savedLf.secretKey ?? '')
      const savedProblems = destinationProblems({
        baseUrl: savedLf.baseUrl ?? '',
        publicKey: savedLf.publicKey ?? '',
        secretKey: effectiveSavedSecret,
      }, nextSavedFormat)
      if (savedProblems.length > 0) {
        setEnableHint(explicitClear
          ? t('Secret Key removed — export is paused until a Secret Key is saved. When reporting is on, saving a new Secret Key resumes export.')
          : t('Reporting is paused because saved connection settings are incomplete. Enter and save the required fields to resume if reporting is on.'))
      } else {
        setEnableHint(null)
      }
      return true
    } catch (error) {
      console.error('[ObservabilitySection] Save failed:', error)
      setEnableHint(null) // rejected save never shows removal/paused feedback
      setSaveFailed(true)
      return false
    }
  }

  /** Load latest config for conflict resolution; ONLY a verified read makes destination adoptable. */
  const refreshForConflict = () => {
    const pending = api.getConfig?.()
    if (!pending) { setLoadedConflictDestination(null); return }
    void pending.then(res => {
      if (isVerifiedConfigRead(res)) {
        const saved = res.data as unknown as HaloConfig
        const lf = (saved.observability?.langfuse ?? {}) as { baseUrl?: string; format?: ObservabilityFormat; publicKey?: string }
        const fmt: ObservabilityFormat = lf.format === 'otlp' || lf.format === 'langsmith' ? lf.format : 'langfuse'
        holdDraftRef.current = true // updating config prop below must not wipe drafts
        setLoadedConflictDestination({ baseUrl: lf.baseUrl ?? '', format: fmt, publicKey: lf.publicKey ?? '' })
        setConfig(saved)
      } else {
        // Unreadable fallback (configEpoch -1), error envelope or no data: not adoptable.
        setLoadedConflictDestination(null)
      }
    }).catch(() => setLoadedConflictDestination(null))
  }

  const handleToggle = async (checked: boolean) => {
    setSaveFailed(false)
    setEnableHint(null)
    setConflictPending(false)
    if (!checked) {
      // Turning reporting OFF is a switch-only change: never commit unsaved
      // drafts or reset connection fields, and leave independently enabled
      // digital-human scopes' settings intact. Main shallow-merges the patch.
      try {
        const result = await api.setConfig({ observability: { langfuse: { enabled: false } } })
        if (!result.success || !result.data) throw new Error(result.error || 'Settings could not be saved')
        setConfig(result.data as HaloConfig)
      } catch (error) {
        console.error('[ObservabilitySection] Failed to disable observability:', error)
        setSaveFailed(true)
      }
      return
    }
    if (checked) {
      // Enabling without a place to send would show "on" while every turn is
      // silently skipped — say so here instead.
      const problems = validationProblems(formatDraft, false)
      if (problems.length > 0) {
        setEnableHint(hintFor(problems))
        return
      }
      const confirmed = await showConfirm({
        title: t('Send conversation data to a third-party service?'),
        message: t('When observability is on, the full content of conversations and tool calls — including code, file contents, and any secrets they mention — is sent to the configured external service for every AI turn.'),
        confirmLabel: t('Enable'),
        cancelLabel: t('Cancel'),
        variant: 'warning',
      })
      if (!confirmed) return
    }
    await save({ enabled: checked })
  }

  const secretShown = formatDraft !== 'otlp' // a generic collector receives no auth header

  return (
    <div className="pt-4 border-t border-border">
      <div className="border border-border rounded-lg overflow-hidden">
        <button
          type="button"
          onClick={() => setOpen(o => !o)}
          aria-expanded={open}
          aria-controls="observability-panel"
          className="w-full flex items-center justify-between px-4 py-3 bg-muted/30 hover:bg-muted/50 transition-colors text-left"
        >
          <div className="flex items-center gap-2.5">
            <Activity className="w-4 h-4 text-muted-foreground" />
            <span className="font-medium text-sm">{t('Observability (Langfuse / OTLP)')}</span>
          </div>
          {open
            ? <ChevronDown className="w-4 h-4 text-muted-foreground" />
            : <ChevronRight className="w-4 h-4 text-muted-foreground" />
          }
        </button>

        {open && (
          <div id="observability-panel" className="border-t border-border px-4 py-3 space-y-3">
            <p className="text-xs text-muted-foreground">
              {t('Export every AI turn (prompts, replies, tool calls, token usage) to Langfuse, an OTLP-compatible collector, or LangSmith for debugging and cost analysis. Digital humans can override the switch in their own settings. A digital human set to On keeps exporting even when this switch is off.')}
            </p>

            <div className={`flex items-start justify-between py-1 ${switchRowHover}`}>
              <div className="flex-1 min-w-0 mr-3">
                <p className="font-medium text-sm">{t('Enable observability')}</p>
                <p className="text-xs text-muted-foreground">
                  {t('Applies to new turns. Existing work is not interrupted.')}
                </p>
              </div>
              <Switch checked={enabled} onCheckedChange={handleToggle} size="sm" className="mt-0.5" ariaLabel={t('Enable observability')} />
            </div>

            <label className="block">
              <span className="text-xs text-muted-foreground">{t('Base URL')}</span>
              <input
                type="text"
                value={baseUrl}
                onChange={e => { setBaseUrl(e.target.value); setTouched(t => ({ ...t, baseUrl: true })) }}
                placeholder={t('e.g. https://cloud.langfuse.com or https://api.smith.langchain.com')}
                className="mt-1 w-full px-3 py-1.5 text-sm bg-secondary border border-transparent rounded-lg focus:outline-none focus:border-primary/50"
              />
            </label>

            {formatDraft !== 'otlp' && (
              <label className="block">
                <span className="text-xs text-muted-foreground">
                  {formatDraft === 'langsmith' ? t('Project') : t('Public Key')}
                </span>
                <input
                  type="text"
                  value={publicKey}
                  onChange={e => { setPublicKey(e.target.value); setTouched(t => ({ ...t, publicKey: true })) }}
                  placeholder={formatDraft === 'langsmith' ? t('Project name (default)') : t('pk-lf-...')}
                  className="mt-1 w-full px-3 py-1.5 text-sm bg-secondary border border-transparent rounded-lg focus:outline-none focus:border-primary/50"
                />
              </label>
            )}

            {secretShown && (
              <div>
                <label className="block" htmlFor="observability-secret-key">
                  <span className="text-xs text-muted-foreground">{t('Secret Key')}</span>
                  <input
                    id="observability-secret-key"
                    type="password"
                    value={secretDraft}
                    onChange={e => { setSecretDraft(e.target.value); setClearSecret(false) }}
                    placeholder={secretConfigured && !clearSecret ? (draftDestinationChanged ? t('New key for the new destination') : t('Configured — leave empty to keep it')) : t('sk-lf-... / lsv2_...')}
                    autoComplete="new-password"
                    className="mt-1 w-full px-3 py-1.5 text-sm bg-secondary border border-transparent rounded-lg focus:outline-none focus:border-primary/50"
                  />
                  {formatDraft === 'langsmith' && !isByteString(publicKey.trim()) && (
                    <p className="mt-1 text-xs text-halo-warning">{t('Project name is sent in an HTTP header and must use Latin-1 characters only (Chinese/Japanese etc. cannot be sent).')}</p>
                  )}
                </label>
                {secretConfigured && !clearSecret && (
                  <button
                    type="button"
                    onClick={() => { setClearSecret(true); setSecretDraft('') }}
                    className="mt-1 px-2.5 py-1 text-xs rounded-md bg-secondary text-muted-foreground hover:text-foreground hover:bg-secondary/80"
                  >
                    {t('Clear')}
                  </button>
                )}
              </div>
            )}
            {/* Removal notices stay visible even when format (e.g. generic OTLP) hides the password field */}
            {clearSecret && <p className="mt-1 text-xs text-halo-warning">{t('The stored key will be removed when you save.')}</p>}
            {!clearSecret && draftDestinationChanged && secretConfigured && (
              <p className="mt-1 text-xs text-halo-warning">{t('Destination changed — the stored key will be cleared when you save unless you enter a new key.')}</p>
            )}

            <label className="block">
              <span className="text-xs text-muted-foreground">{t('Export target')}</span>
              <select
                value={formatDraft}
                onChange={e => { setFormatDraft(e.target.value as ObservabilityFormat); setTouched(t => ({ ...t, format: true })) }}
                className="mt-1 w-full px-3 py-1.5 text-sm bg-secondary border border-transparent rounded-lg focus:outline-none focus:border-primary/50"
              >
                <option value="langfuse">{t('Langfuse (v4 OTLP, default)')}</option>
                <option value="otlp">{t('Generic OTLP / HTTP collector (no auth)')}</option>
                <option value="langsmith">{t('LangSmith')}</option>
              </select>
            </label>

            <div className="flex items-center gap-3 pt-1">
              <button
                type="button"
                onClick={() => void save({})}
                className="px-3 py-1.5 text-sm rounded-lg bg-primary text-primary-foreground hover:bg-primary/90"
              >
                {t('Save')}
              </button>
              {saveFailed && <p role="alert" className="text-sm text-destructive">{t('Could not save the change. Please try again.')}</p>}
            </div>
            {enabled && savedPaused && (
              <p role="status" className="text-xs text-halo-warning">
                {t('Reporting is paused because saved connection settings are incomplete. Enter and save the required fields to resume if reporting is on.')}
              </p>
            )}
            {enableHint && (
            <div className="flex flex-wrap items-center gap-2">
              <p role="alert" className="text-sm text-halo-warning">{enableHint}</p>
              {conflictPending && loadedConflictDestination && (
                <button
                  type="button"
                  onClick={() => {
                    // Explicit user action, only possible after a verified load:
                    // adopt the loaded destination and drop old credential edits.
                    setDraftSnapshot({ baseUrl: loadedConflictDestination.baseUrl, format: loadedConflictDestination.format })
                    setBaseUrl(loadedConflictDestination.baseUrl)
                    setPublicKey(loadedConflictDestination.publicKey)
                    setFormatDraft(loadedConflictDestination.format)
                    setSecretDraft('')
                    setClearSecret(false)
                    setTouched({})
                    setConflictPending(false)
                    setLoadedConflictDestination(null)
                    setEnableHint(null)
                  }}
                  className="px-2.5 py-1 text-xs rounded-md bg-secondary text-foreground hover:bg-secondary/80"
                >
                  {t('Use latest destination')}
                </button>
              )}
              {conflictPending && !loadedConflictDestination && (
                <button
                  type="button"
                  onClick={() => refreshForConflict()}
                  className="px-2.5 py-1 text-xs rounded-md bg-secondary text-foreground hover:bg-secondary/80"
                >
                  {t('Retry loading latest destination')}
                </button>
              )}
            </div>
          )}
          </div>
        )}
      </div>
      {DialogComponent}
    </div>
  )
}

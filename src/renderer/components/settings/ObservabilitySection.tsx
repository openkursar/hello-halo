/**
 * ObservabilitySection — Settings > Advanced > Observability.
 *
 * Langfuse (primary) / OTLP-HTTP (second channel) export settings. The secret
 * key round-trips per the existing credential convention: the desktop config
 * read returns the plaintext value (editable), while remote clients see the
 * '***' mask; the save path preserves the stored value when the client sends
 * the sentinel (or an empty input) back, and the explicit Clear action sends
 * ''.
 *
 * Enabling shows a one-time privacy confirmation: conversation and tool-call
 * content leaves this machine for a third-party service.
 */

import { useEffect, useState } from 'react'
import { Activity, ChevronDown, ChevronRight } from 'lucide-react'
import { useTranslation } from '../../i18n'
import { api } from '../../api'
import type { HaloConfig } from '../../types'
import { Switch, switchRowHover } from '../ui/Switch'
import { useConfirmDialog } from '../../hooks/useConfirmDialog'
import type { ObservabilityFormat } from '../../../shared/types/observability'

interface ObservabilitySectionProps {
  config: HaloConfig | null
  setConfig: (config: HaloConfig) => void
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
  const [secretDraft, setSecretDraft] = useState('')
  const [enableHint, setEnableHint] = useState<string | null>(null)
  // Target edits are drafts until Save — no half-applied destinations.
  const [formatDraft, setFormatDraft] = useState<ObservabilityFormat>(storedFormat)

  // Sync drafts only when the stored values actually change, not on every
  // config object identity change (an unrelated save must not wipe typing).
  const stored = JSON.stringify({ baseUrl: langfuse?.baseUrl ?? '', publicKey: langfuse?.publicKey ?? '', hasSecret: Boolean(langfuse?.secretKey), format: storedFormat })
  useEffect(() => {
    setBaseUrl(langfuse?.baseUrl ?? '')
    setPublicKey(langfuse?.publicKey ?? '')
    setSecretDraft('')
    setClearSecret(false)
    setFormatDraft(storedFormat)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stored])

  const isLoopback = (url: string): boolean => /^(https?:\/\/)?(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(url.trim())

  const missingFields = (targetFormat: ObservabilityFormat = formatDraft): string[] => {
    const missing: string[] = []
    if (!baseUrl.trim()) missing.push(t('Base URL'))
    else if (!isLoopback(baseUrl) && !/^https:\/\//i.test(baseUrl.trim())) missing.push(t('an https:// Base URL'))
    if (targetFormat === 'otlp') return missing // a collector may not use authentication at all
    const hasSecret = secretDraft.length > 0 || (secretConfigured && !clearSecret)
    if (!hasSecret) missing.push(t('Secret Key'))
    if (targetFormat === 'langfuse' && !publicKey.trim()) missing.push(t('Public Key'))
    return missing
  }

  const save = async (patch: Record<string, unknown>) => {
    setSaveFailed(false)
    // Saving an enabled-but-incomplete configuration would show "on" while
    // every turn is silently skipped — refuse with an inline hint instead.
    // The format being saved (not the stale state) decides what is required.
    const willBeEnabled = (patch.enabled as boolean | undefined) ?? enabled
    if (willBeEnabled && missingFields((patch.format as ObservabilityFormat | undefined) ?? formatDraft).length > 0) {
      setEnableHint(t('Set the Base URL, Public Key, and Secret Key before enabling observability.'))
      return false
    }
    setEnableHint(null)
    // Preserve the stored secret unless this save explicitly changes it.
    const preserved = secretConfigured && !clearSecret ? { secretKey: langfuse!.secretKey } : {}
    const cleared = clearSecret ? { secretKey: '' } : {}
    const body = {
      enabled,
      baseUrl: baseUrl.trim(),
      publicKey: publicKey.trim(),
      format: formatDraft,
      ...preserved,
      ...cleared,
      ...patch,
      // A freshly typed secret wins over preserve/clear.
      ...(secretDraft ? { secretKey: secretDraft } : {}),
    }
    try {
      const result = await api.setConfig({ observability: { langfuse: body } })
      if (!result.success || !result.data) throw new Error(result.error || 'Settings could not be saved')
      setConfig(result.data as HaloConfig)
      setSecretDraft('')
      setClearSecret(false)
      return true
    } catch (error) {
      console.error('[ObservabilitySection] Save failed:', error)
      setSaveFailed(true)
      return false
    }
  }

  const handleToggle = async (checked: boolean) => {
    if (checked) {
      // Enabling without a place to send would show "on" while every turn is
      // silently skipped — say so here instead.
      if (missingFields().length > 0) {
        setEnableHint(t('Set the Base URL, Public Key, and Secret Key before enabling observability.'))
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
              {t('Export every AI turn (prompts, replies, tool calls, token usage) to Langfuse or any OTLP-compatible service for debugging and cost analysis. Digital humans can override the switch in their own settings.')}
            </p>

            <div className={`flex items-start justify-between py-1 ${switchRowHover}`}>
              <div className="flex-1 min-w-0 mr-3">
                <p className="font-medium text-sm">{t('Enable observability')}</p>
                <p className="text-xs text-muted-foreground">
                  {t('Applies to new turns. Existing work is not interrupted.')}
                </p>
              </div>
              <Switch checked={enabled} onCheckedChange={handleToggle} size="sm" className="mt-0.5" />
            </div>

            <label className="block">
              <span className="text-xs text-muted-foreground">{t('Base URL')}</span>
              <input
                type="text"
                value={baseUrl}
                onChange={e => setBaseUrl(e.target.value)}
                placeholder={t('e.g. https://cloud.langfuse.com or https://api.smith.langchain.com')}
                className="mt-1 w-full px-3 py-1.5 text-sm bg-secondary border border-transparent rounded-lg focus:outline-none focus:border-primary/50"
              />
            </label>

            <label className="block">
              <span className="text-xs text-muted-foreground">{t('Public Key')}</span>
              <input
                type="text"
                value={publicKey}
                onChange={e => setPublicKey(e.target.value)}
                placeholder={t('pk-lf-... (Langfuse) or project name (OTLP / LangSmith)')}
                className="mt-1 w-full px-3 py-1.5 text-sm bg-secondary border border-transparent rounded-lg focus:outline-none focus:border-primary/50"
              />
            </label>

            <label className="block" htmlFor="observability-secret-key">
              <span className="text-xs text-muted-foreground">{t('Secret Key')}</span>
              <div className="mt-1 flex items-center gap-2">
                <input
                  id="observability-secret-key"
                  type="password"
                  value={secretDraft}
                  onChange={e => { setSecretDraft(e.target.value); setClearSecret(false) }}
                  placeholder={secretConfigured && !clearSecret ? t('Configured — leave empty to keep it') : t('sk-lf-... / lsv2_...')}
                  autoComplete="off"
                  className="flex-1 px-3 py-1.5 text-sm bg-secondary border border-transparent rounded-lg focus:outline-none focus:border-primary/50"
                />
                {secretConfigured && !clearSecret && (
                  <button
                    type="button"
                    onClick={() => { setClearSecret(true); setSecretDraft('') }}
                    className="px-2.5 py-1.5 text-xs rounded-md bg-secondary text-muted-foreground hover:text-foreground hover:bg-secondary/80"
                  >
                    {t('Clear')}
                  </button>
                )}
              </div>
              {clearSecret && <p className="mt-1 text-xs text-halo-warning">{t('The stored key will be removed when you save.')}</p>}
            </label>

            <label className="block">
              <span className="text-xs text-muted-foreground">{t('Export target')}</span>
              <select
                value={formatDraft}
                onChange={e => setFormatDraft(e.target.value as ObservabilityFormat)}
                className="mt-1 w-full px-3 py-1.5 text-sm bg-secondary border border-transparent rounded-lg focus:outline-none focus:border-primary/50"
              >
                <option value="langfuse">{t('Langfuse (v4 OTLP, default)')}</option>
                <option value="otlp">{t('Generic OTLP / HTTP collector')}</option>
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
            {enableHint && <p role="alert" className="text-sm text-halo-warning">{enableHint}</p>}
          </div>
        )}
      </div>
      {DialogComponent}
    </div>
  )
}

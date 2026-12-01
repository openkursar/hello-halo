/**
 * ApiKeyField — the API Key input of the provider editor.
 *
 * Reports when an entry is finished (pasted, left, Enter) so the form can look
 * up the account's models, and shows what the endpoint answered right under the
 * field, where the key was entered. The key itself is never touched.
 */

import { useState } from 'react'
import { AlertTriangle, Eye, EyeOff, RefreshCw } from 'lucide-react'
import { useTranslation } from '../../i18n'

interface ApiKeyFieldProps {
  value: string
  onChange: (value: string) => void
  /** Left the field or pressed Enter. */
  onCommit: () => void
  /** Pasted into the field. */
  onPaste: () => void
  placeholder: string
  /** The endpoint's refusal for this key, in its own words. */
  failureMessage?: string | null
  /** What the refusal means for saving, shown with it. */
  failureNote?: string | null
  fetching?: boolean
  onRetry: () => void
}

export function ApiKeyField({ value, onChange, onCommit, onPaste, placeholder, failureMessage, failureNote, fetching = false, onRetry }: ApiKeyFieldProps) {
  const { t } = useTranslation()
  const [visible, setVisible] = useState(false)

  return (
    <div>
      <label className="block text-sm font-medium text-muted-foreground mb-1">
        {t('API Key')}
      </label>
      <div className="relative">
        <input
          type={visible ? 'text' : 'password'}
          value={value}
          onChange={event => onChange(event.target.value)}
          onPaste={onPaste}
          onBlur={onCommit}
          onKeyDown={event => {
            if (event.key === 'Enter') onCommit()
          }}
          placeholder={placeholder}
          autoComplete="off"
          spellCheck={false}
          aria-invalid={failureMessage ? true : undefined}
          className="w-full px-3 py-2 pr-10 bg-input border border-border rounded-lg
                   text-foreground focus:outline-none focus:ring-2 focus:ring-primary/30"
        />
        <button
          type="button"
          aria-label={visible ? t('Hide API key') : t('Show API key')}
          aria-pressed={visible}
          onClick={() => setVisible(!visible)}
          className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-muted-foreground hover:text-foreground"
        >
          {visible ? <EyeOff size={18} /> : <Eye size={18} />}
        </button>
      </div>
      {failureMessage && (
        <div role="alert" className="mt-1.5 flex flex-wrap items-start gap-x-3 gap-y-1 text-xs text-halo-warning">
          <p className="flex min-w-0 flex-1 basis-48 items-start gap-1.5">
            <AlertTriangle className="mt-px h-3.5 w-3.5 shrink-0" />
            <span className="min-w-0 break-words">{failureMessage}</span>
          </p>
          <button
            type="button"
            onClick={onRetry}
            disabled={fetching}
            className="inline-flex min-h-11 shrink-0 sm:min-h-8 items-center gap-1 rounded-md px-2 text-sm font-medium text-primary hover:bg-primary/10 disabled:opacity-50"
          >
            <RefreshCw size={14} />
            {t('Retry')}
          </button>
          {failureNote && <p className="basis-full pl-5 text-muted-foreground">{failureNote}</p>}
        </div>
      )}
    </div>
  )
}

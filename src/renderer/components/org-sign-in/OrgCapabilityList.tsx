import { Loader2 } from 'lucide-react'
import { useTranslation } from '../../i18n'
import type { OrgCapabilityView } from '../../../shared/types/enterprise-identity'
import type { OrgModelAccountRow, OrgModelAccountStatus } from './org-sign-in-view'

/** The model accounts that came with the sign-in, and the retry a not-connected one offers. */
export interface OrgModelAccountList {
  rows: OrgModelAccountRow[]
  onRetry: (aiSourceType: string) => void
  /** The account whose retry is running. */
  retrying: string | null
  disabled: boolean
  /** Why the last retry of an account failed. */
  error: { aiSourceType: string; message: string } | null
}

interface OrgCapabilityListProps {
  capabilities: OrgCapabilityView[]
  compact?: boolean
  /** A capability that works only after the person sets something up, and where to do it. */
  setup?: { capability: string; open: () => void }
  /** Listed after the capabilities. */
  modelAccounts?: OrgModelAccountList
}

/** Each capability with whether it works now; shared by the composer popover and the settings card. */
export function OrgCapabilityList({ capabilities, compact = false, setup, modelAccounts }: OrgCapabilityListProps) {
  const { t } = useTranslation()
  const signedIn = capabilities.some(capability => capability.status !== 'missing')
  const statusText = (status: OrgModelAccountStatus) => status === 'ready'
    ? t('Connected')
    : status === 'expired' ? t('Expired, sign in again')
      : status === 'not-connected' ? t('Not connected') : signedIn ? t('Not included') : t('Not signed in')
  const statusTone = (status: OrgModelAccountStatus) => status === 'ready'
    ? 'text-halo-success'
    : status === 'expired' ? 'text-halo-warning' : 'text-muted-foreground'
  return (
    <ul className={compact ? 'space-y-1' : 'space-y-2'}>
      {capabilities.map(capability => {
        if (setup && capability.id === setup.capability && capability.status === 'ready') {
          return (
            <li key={capability.id} className="flex items-center justify-between gap-3 text-sm" data-testid="org-capability" data-status="needs-setup">
              <span className="truncate min-w-0">{capability.label}</span>
              <button type="button" onClick={setup.open} className="shrink-0 whitespace-nowrap text-xs text-halo-warning hover:underline">
                {t('Needs setup')}
              </button>
            </li>
          )
        }
        return (
          <li key={capability.id} className="flex items-center justify-between gap-3 text-sm" data-testid="org-capability" data-status={capability.status}>
            <span className="truncate min-w-0">{capability.label}</span>
            <span className={`shrink-0 whitespace-nowrap text-xs ${statusTone(capability.status)}`}>{statusText(capability.status)}</span>
          </li>
        )
      })}
      {modelAccounts?.rows.map(row => {
        const retryable = row.status === 'not-connected'
        const error = retryable && modelAccounts.error?.aiSourceType === row.aiSourceType ? modelAccounts.error.message : null
        return (
          <li key={row.aiSourceType} className="text-sm" data-testid="org-model-account" data-status={row.status}>
            <div className="flex flex-wrap items-center justify-between gap-x-3">
              <span className="min-w-0 grow basis-28 truncate">{row.label}</span>
              <span className="ml-auto flex shrink-0 items-center gap-2">
                <span className={`whitespace-nowrap text-xs ${statusTone(row.status)}`}>{statusText(row.status)}</span>
                {retryable && (
                  <button
                    type="button"
                    aria-label={t('Retry {{label}}', { label: row.label })}
                    onClick={() => modelAccounts.onRetry(row.aiSourceType)}
                    disabled={modelAccounts.disabled || modelAccounts.retrying !== null}
                    className="-mr-2 flex min-h-11 items-center gap-1 whitespace-nowrap px-2 text-xs text-primary hover:underline disabled:opacity-50 sm:mr-0 sm:min-h-0 sm:px-0"
                  >
                    {modelAccounts.retrying === row.aiSourceType && <Loader2 size={12} className="animate-spin" />}{t('Retry')}
                  </button>
                )}
              </span>
            </div>
            {error && <p role="alert" className="mt-1 break-words text-xs text-destructive">{error}</p>}
          </li>
        )
      })}
    </ul>
  )
}

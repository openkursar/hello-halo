import { Loader2 } from 'lucide-react'
import { useTranslation } from '../../i18n'
import type { OrgCapabilityView } from '../../../shared/types/enterprise-identity'
import type { OrgModelAccountRow, OrgModelAccountStatus } from './org-sign-in-view'

interface OrgCapabilityListProps {
  capabilities: OrgCapabilityView[]
  compact?: boolean
  /** A capability that works only after the person sets something up, and where to do it. */
  setup?: { capability: string; open: () => void }
  /** The model account that came with the sign-in, listed after the capabilities, with its retry when it offers one. */
  modelAccount?: OrgModelAccountRow & { onRetry?: () => void; retrying?: boolean; disabled?: boolean; error?: string | null }
}

/** Each capability with whether it works now; shared by the composer popover and the settings card. */
export function OrgCapabilityList({ capabilities, compact = false, setup, modelAccount }: OrgCapabilityListProps) {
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
      {modelAccount && (
        <li className="text-sm" data-testid="org-model-account" data-status={modelAccount.status}>
          <div className="flex items-center justify-between gap-3">
            <span className="truncate min-w-0">{modelAccount.label}</span>
            <span className="flex shrink-0 items-center gap-2">
              <span className={`whitespace-nowrap text-xs ${statusTone(modelAccount.status)}`}>{statusText(modelAccount.status)}</span>
              {modelAccount.retry && modelAccount.onRetry && (
                <button type="button" onClick={modelAccount.onRetry} disabled={modelAccount.disabled} className="flex min-h-8 items-center gap-1 whitespace-nowrap text-xs text-primary hover:underline disabled:opacity-50 sm:min-h-0">
                  {modelAccount.retrying && <Loader2 size={12} className="animate-spin" />}{t('Retry')}
                </button>
              )}
            </span>
          </div>
          {modelAccount.retry && modelAccount.error && <p role="alert" className="mt-1 break-words text-xs text-destructive">{modelAccount.error}</p>}
        </li>
      )}
    </ul>
  )
}

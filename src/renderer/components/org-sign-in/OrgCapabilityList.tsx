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
  /** The mail capability this sign-in does not include, and where the person sets mail up themselves. */
  byHand?: { capability: string; open: () => void }
  /** Off while signed out, when each row could only say so. */
  showStatus?: boolean
  signedIn: boolean
  /** Listed after the capabilities. */
  modelAccounts?: OrgModelAccountList
}

/**
 * Each capability with whether it works now; shared by the composer popover and
 * the settings card. What a sign-in does not include is never named as such:
 * mail offers setting it up by hand, anything else shows no status.
 */
export function OrgCapabilityList({ capabilities, compact = false, setup, byHand, showStatus = true, signedIn, modelAccounts }: OrgCapabilityListProps) {
  const { t } = useTranslation()
  const rowText = compact ? 'text-[13px]' : 'text-sm'
  const statusText = (status: OrgModelAccountStatus) => !showStatus ? null : status === 'ready'
    ? t('Connected')
    : status === 'expired' ? t('Expired, sign in again')
      : status === 'not-connected' ? t('Not connected') : signedIn ? null : t('Not signed in')
  // In the compact card a softer green lets the names lead.
  const statusTone = (status: OrgModelAccountStatus) => status === 'ready'
    ? (compact ? 'text-[hsl(var(--halo-success-text)/0.75)]' : 'text-halo-success')
    : status === 'expired' ? 'text-halo-warning' : 'text-muted-foreground'
  /** The line under a name: what it covers, and while it is missing, what it takes to get it. */
  const detail = (text: string | undefined) => text
    ? <p className="mt-0.5 truncate text-[11px] leading-4 text-faint-foreground" title={text}>{text}</p>
    : null
  const capabilityDetail = (capability: OrgCapabilityView) => detail(
    [capability.description, capability.status === 'missing' ? capability.requirement : undefined].filter(Boolean).join(' · ') || undefined,
  )
  const actionRow = (capability: OrgCapabilityView, status: string, label: string, tone: string, open: () => void) => (
    <li key={capability.id} className={rowText} data-testid="org-capability" data-status={status}>
      <div className="flex items-center justify-between gap-3">
        <span className="truncate min-w-0">{capability.label}</span>
        <button type="button" onClick={open} className={`shrink-0 whitespace-nowrap text-xs hover:underline ${tone}`}>
          {label}
        </button>
      </div>
      {capabilityDetail(capability)}
    </li>
  )
  return (
    <ul className="space-y-2.5">
      {capabilities.map(capability => {
        if (showStatus && setup && capability.id === setup.capability && capability.status === 'ready') {
          return actionRow(capability, 'needs-setup', t('Needs setup'), 'text-halo-warning', setup.open)
        }
        if (showStatus && signedIn && byHand && capability.id === byHand.capability && capability.status === 'missing') {
          return actionRow(capability, 'by-hand', t('Set up by hand'), 'text-muted-foreground hover:text-foreground', byHand.open)
        }
        const text = statusText(capability.status)
        return (
          <li key={capability.id} className={rowText} data-testid="org-capability" data-status={capability.status}>
            <div className="flex items-center justify-between gap-3">
              <span className="truncate min-w-0">{capability.label}</span>
              {text && <span className={`shrink-0 whitespace-nowrap text-xs ${statusTone(capability.status)}`}>{text}</span>}
            </div>
            {capabilityDetail(capability)}
          </li>
        )
      })}
      {modelAccounts?.rows.map(row => {
        const retryable = showStatus && row.status === 'not-connected'
        const error = retryable && modelAccounts.error?.aiSourceType === row.aiSourceType ? modelAccounts.error.message : null
        const text = statusText(row.status)
        return (
          <li key={row.aiSourceType} className={rowText} data-testid="org-model-account" data-status={row.status}>
            <div className="flex flex-wrap items-center justify-between gap-x-3">
              <span className="min-w-0 grow basis-28 truncate">{row.label}</span>
              <span className="ml-auto flex shrink-0 items-center gap-2">
                {text && <span className={`whitespace-nowrap text-xs ${statusTone(row.status)}`}>{text}</span>}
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
            {detail(row.description)}
            {error && <p role="alert" className="mt-1 break-words text-xs text-destructive">{error}</p>}
          </li>
        )
      })}
    </ul>
  )
}

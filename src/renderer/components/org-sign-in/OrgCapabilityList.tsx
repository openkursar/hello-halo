import { Loader2 } from 'lucide-react'
import { getCurrentLanguage, useTranslation } from '../../i18n'
import type { OrgCapabilityView } from '../../../shared/types/enterprise-identity'
import { orgDescription, type OrgModelAccountRow, type OrgModelAccountStatus } from './org-sign-in-view'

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
  /** Use the short expiry label and highlight setup actions in the composer. */
  detailed?: boolean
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

function RowLabel({ label, description }: { label: string; description: string }) {
  if (!description) return <span className="truncate min-w-0">{label}</span>
  return (
    <span className="flex min-w-0 flex-1 flex-col">
      <span className="truncate font-semibold leading-[18px] text-foreground">{label}</span>
      <span className="mt-0.5 truncate text-[11px] leading-4 text-subtle-foreground" title={description}>{description}</span>
    </span>
  )
}

/**
 * Each capability with whether it works now; shared by the composer popover and
 * the settings card. What a sign-in does not include is never named as such:
 * mail offers setting it up by hand, anything else shows no status.
 */
export function OrgCapabilityList({ capabilities, compact = false, detailed = false, setup, byHand, showStatus = true, signedIn, modelAccounts }: OrgCapabilityListProps) {
  const { t } = useTranslation()
  const rowText = compact ? 'text-[13px]' : 'text-sm'
  const describe = (text: OrgCapabilityView['description'], requirement?: OrgCapabilityView['requirement']) => {
    const needed = !signedIn && requirement
    if (!text && !needed) return ''
    const language = getCurrentLanguage()
    const description = orgDescription(text, language)
    return needed ? [description, orgDescription(needed, language)].filter(Boolean).join(' · ') : description
  }
  const statusText = (status: OrgModelAccountStatus) => !showStatus ? null : status === 'ready'
    ? t('Connected')
    : status === 'expired' ? (detailed ? t('Expired') : t('Expired, sign in again'))
      : status === 'not-connected' ? t('Not connected') : signedIn ? null : t('Not signed in')
  const statusTone = (status: OrgModelAccountStatus) => status === 'ready'
    ? (compact ? 'text-[hsl(var(--halo-success-text)/0.75)]' : 'text-halo-success')
    : status === 'expired' ? 'text-halo-warning' : 'text-muted-foreground'
  return (
    <ul className="space-y-2.5">
      {capabilities.map(capability => {
        const needsSetup = showStatus && setup?.capability === capability.id && capability.status === 'ready'
        const manual = showStatus && signedIn && byHand?.capability === capability.id && capability.status === 'missing'
        const action = needsSetup ? { open: setup.open, label: t('Needs setup'), tone: 'text-halo-warning' }
          : manual ? { open: byHand.open, label: t('Set up by hand'), tone: detailed ? 'text-primary' : 'text-muted-foreground hover:text-foreground' } : undefined
        const status = needsSetup ? 'needs-setup' : manual ? 'by-hand' : capability.status
        const text = action ? null : statusText(capability.status)
        return (
          <li key={capability.id} className={rowText} data-testid="org-capability" data-status={status}>
            <div className="flex items-center justify-between gap-3">
              <RowLabel label={capability.label} description={describe(capability.description, capability.requirement)} />
              {action && <button type="button" onClick={action.open} className={`shrink-0 whitespace-nowrap text-xs hover:underline ${action.tone}`}>{action.label}</button>}
              {text && <span className={`shrink-0 whitespace-nowrap text-xs ${statusTone(capability.status)}`}>{text}</span>}
            </div>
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
              <span className="flex min-w-0 grow basis-28">
                <RowLabel label={row.label} description={describe(signedIn ? row.description : row.signedOutDescription ?? row.description, row.requirement)} />
              </span>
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
            {error && <p role="alert" className="mt-1 break-words text-xs text-destructive">{error}</p>}
          </li>
        )
      })}
    </ul>
  )
}

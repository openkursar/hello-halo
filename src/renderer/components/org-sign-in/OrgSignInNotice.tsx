import { useTranslation } from '../../i18n'
import type { OrgSignInNotice as Notice } from './org-sign-in-view'

type Translate = ReturnType<typeof useTranslation>['t']

/** One sentence per notice, shared by every place that tells it. */
export function orgSignInNoticeText(notice: Notice, t: Translate): string {
  switch (notice) {
    case 'withdrawal': return t('Earlier access may still work until it expires.')
    case 'sign-out-failed': return t('Could not confirm sign-out. Please try again.')
    case 'incompatible': return t('The organization sign-in component is incompatible with this version of Halo.')
    case 'temporary': return t('Organization sign-in is temporarily unavailable. Halo keeps working.')
    case 'issue-failed': return t('Some tools could not get access with this sign-in.')
    case 'read-failed': return t('Could not check your organization sign-in.')
    case 'pending': return t('Checking your sign-in…')
  }
}

export function OrgSignInNotice({ notice }: { notice: Notice }) {
  const { t } = useTranslation()
  const warning = notice === 'withdrawal' || notice === 'sign-out-failed' || notice === 'issue-failed'
  return <p className={`text-sm ${warning ? 'text-halo-warning' : 'text-muted-foreground'}`}>{orgSignInNoticeText(notice, t)}</p>
}

import { useTranslation } from '../../i18n'
import { useOrgSignInStore } from '../../stores/org-sign-in.store'

interface OrgSignInProgressProps {
  /** Size and spacing; the color follows what is said. */
  className?: string
  /** The screen reports a failed sign-in itself and needs only the code. */
  codeOnly?: boolean
}

/** Where a sign-in was started: the code a direct account sign-in waits for, or how the last attempt ended. */
export function OrgSignInProgress({ className = 'text-xs', codeOnly = false }: OrgSignInProgressProps) {
  const { t } = useTranslation()
  const lastResult = useOrgSignInStore(s => s.lastResult)
  const deviceCode = useOrgSignInStore(s => s.deviceCode)
  const pendingSignOut = useOrgSignInStore(s => s.state?.pendingSignOut)
  const busyNotice = lastResult === 'busy' ? t('Another sign-in is in progress. Finish or cancel it before switching.') : null
  if (deviceCode) {
    return (
      <div role="status" className={`${className} space-y-1 text-muted-foreground`} data-testid="org-sign-in-code">
        {busyNotice && <p>{busyNotice}</p>}
        <p>{t('Enter this code:')} <code className="select-all font-mono font-semibold tracking-widest text-foreground">{deviceCode.userCode}</code></p>
        {deviceCode.verificationUri && (
          <p>
            {t('Visit this URL to login:')}{' '}
            <a href={deviceCode.verificationUri} target="_blank" rel="noopener noreferrer" className="break-all text-primary hover:underline">{deviceCode.verificationUri}</a>
          </p>
        )}
      </div>
    )
  }
  if (codeOnly || pendingSignOut) return null
  const note = lastResult === 'sign-out-failed' ? t('Could not confirm sign-out. Please try again.')
    : lastResult === 'failed' ? t('Sign-in did not complete. Please try again.')
    : lastResult === 'expired' ? t('The sign-in page timed out. Please try again.') : busyNotice
  return note ? <p role="alert" className={`${className} text-halo-warning`}>{note}</p> : null
}

import { createContext, useContext } from 'react'
import { Clock3 } from 'lucide-react'
import { readTeamTurnTimeoutMs } from '../../../shared/reply-ending'
import { TEAM_TURN_TIMEOUT_ERROR } from '../../../shared/apps/team-turn-timeout'
import { api } from '../../api'
import { useTranslation } from '../../i18n'
import { formatTeamTurnTimeout } from '../../utils/team-turn-timeout'

export const TeamTurnView = createContext<{ name: string; local: boolean } | null>(null)

export function isUnfinishedReply(error?: string | null): boolean {
  return error === 'Chat session ended before the reply completed.' || error === TEAM_TURN_TIMEOUT_ERROR
}

export function TeamTurnText({ timeoutMs }: { timeoutMs?: number }) {
  const { t } = useTranslation()
  const member = useContext(TeamTurnView)
  return readTeamTurnTimeoutMs(timeoutMs)
    ? formatTeamTurnTimeout(t, member?.name ?? t('Team member'), timeoutMs)
    : t('This reply was interrupted.')
}

export function TeamTurnNotice({ timeoutMs }: { timeoutMs?: number }) {
  const { t } = useTranslation()
  const member = useContext(TeamTurnView)
  if (!readTeamTurnTimeoutMs(timeoutMs)) return <p className="mt-1 text-sm text-muted-foreground">{t('This reply was interrupted.')}</p>
  return (
    <div className="mt-2 flex items-start gap-2 text-sm text-muted-foreground">
      <Clock3 size={15} aria-hidden="true" className="mt-0.5 shrink-0" />
      <div className="min-w-0">
        <p><TeamTurnText timeoutMs={timeoutMs} /></p>
        {member?.local && !api.isRemoteMode() && (
          <button type="button" className="mt-0.5 min-h-8 rounded text-xs font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary [@media(pointer:coarse)]:min-h-11"
            onClick={async () => (await import('../../stores/app.store')).useAppStore.getState().openTeamTurnTimeoutSettings()}>
            {t('Adjust turn time limit')}
          </button>
        )}
      </div>
    </div>
  )
}

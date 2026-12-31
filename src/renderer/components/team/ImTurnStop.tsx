import { useState } from 'react'
import { buildTeamSessionKey } from '../../../shared/apps/im-keys'
import type { RosterMember, TeamConversation, TeamDetail } from '../../../shared/apps/team-types'
import { api } from '../../api'
import { useTranslation } from '../../i18n'
import { useChatStore } from '../../stores/chat.store'
import { StopGenerationButton } from './LockedComposer'

/** Either the IM receiver’s owner or the working member’s owner can interrupt that member. */
export function canStopImTurn(detail: TeamDetail, task: TeamConversation, member: RosterMember) {
  return task.kind === 'im' && task.readonly && task.teamId === detail.team.id && !api.isRemoteMode()
    && member.presence !== 'offline'
    && detail.roster.some(row => (row.appId === member.appId || row.appId === task.memberAppId) && row.sameMachine === true && row.spaceId)
}

export function ImTurnStop({ task, appId, turnId }: { task: TeamConversation; appId: string; turnId: number }) {
  const { t } = useTranslation()
  const [status, setStatus] = useState<'idle' | 'stopping' | 'failed'>('idle')
  const stop = async () => {
    const { teamId, epochId } = task
    const conversationId = buildTeamSessionKey(appId, teamId, epochId)
    const current = () => {
      const session = useChatStore.getState().getSession(conversationId)
      return session.isGenerating && session.turnId === turnId
    }
    if (status === 'stopping') return
    if (!current()) {
      console.warn('[ImTurnStop] Member stop skipped: turn changed', { teamId, epochId, appId, turnId })
      return
    }
    setStatus('stopping')
    try {
      const result = await api.teamStopMember({ teamId, epochId, appId })
      const receipt = result.data as { ok: boolean; stopped: boolean; reason?: string } | undefined
      if (!result.success || !receipt?.ok || typeof receipt.stopped !== 'boolean') throw new Error(receipt?.reason ?? result.error ?? 'Stop not confirmed')
      // stopped:false means the owner had already seen this turn end.
      if (current()) useChatStore.getState().markSessionStopped(conversationId)
    } catch (error) {
      console.warn('[ImTurnStop] Member stop not confirmed', { teamId, epochId, appId, error })
      setStatus('failed')
    }
  }
  return <div className="flex min-w-0 items-center gap-2">
    {status === 'failed' && <span role="alert" className="text-xs text-destructive">{t('Could not stop this execution. Please try again.')}</span>}
    <StopGenerationButton onStop={stop} disabled={status === 'stopping'} />
  </div>
}

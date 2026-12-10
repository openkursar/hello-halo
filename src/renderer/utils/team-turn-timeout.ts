import type { TeamActivity } from '../../shared/apps/team-types'
import { isOwnerReceiptActivityId, readTeamTimeoutNotice } from '../../shared/apps/team-turn-timeout'
import { readTeamTurnTimeoutMs } from '../../shared/reply-ending'
import type { Message } from '../types'

type Translate = (key: string, options?: Record<string, unknown>) => string

function displayedMinutes(durationMs: number): number {
  return Math.max(1, Math.round(durationMs / 60_000))
}

export function formatTeamTurnTimeout(t: Translate, name: string, timeoutMs?: number): string {
  const duration = readTeamTurnTimeoutMs(timeoutMs)
  return duration === undefined
    ? t('{{name}} reached the time limit and stopped work for this turn.', { name })
    : t('{{name}} reached the {{minutes}}-minute time limit and stopped work for this turn.', { name, minutes: displayedMinutes(duration) })
}

export function formatTeamReceipt(t: Translate, activity: TeamActivity, memberName: (id: string) => string): string | undefined {
  if (activity.kind !== 'reply') return
  if (isOwnerReceiptActivityId(activity.id)) {
    switch (activity.status) {
      case 'ok': return t('Reply received')
      case 'timeout': return t('Timed out')
      case 'error': return t('Failed')
      case 'escalation': return t('Decision requested')
      case 'undelivered': return t('Not delivered')
    }
  }
  if (activity.status !== 'timeout') return
  const duration = readTeamTurnTimeoutMs(activity.teamTurnTimeoutMs)
  return duration === undefined ? t('The wait for a reply timed out.') : formatTeamTurnTimeout(t, memberName(activity.actorAppId), duration)
}

export function formatTeamTimeoutNotice(t: Translate, message: Message): string | undefined {
  const facts = readTeamTimeoutNotice(message.source, message.metadata)
  if (!facts) return
  const lines = (facts.teamTurnTimeouts ?? []).map(({ memberName, timeoutMs }) => formatTeamTurnTimeout(t, memberName, timeoutMs))
  for (const { memberName: name, receiptWaitMs } of facts.teamTurnReceiptWaits ?? []) {
    const minutes = displayedMinutes(receiptWaitMs)
    lines.push(minutes === 1
      ? t('No reply arrived from {{name}} within 1 minute. They may still be working.', { name })
      : t('No reply arrived from {{name}} within {{minutes}} minutes. They may still be working.', { name, minutes }))
  }
  for (const { memberName: name, kind } of facts.teamTurnOtherEndings ?? []) {
    switch (kind) {
      case 'stopped': lines.push(t('{{name}} was stopped manually.', { name })); break
      case 'error': lines.push(t('{{name}} could not finish this turn.', { name })); break
      case 'never_ran': lines.push(t('The request did not reach {{name}}.', { name })); break
      case 'ended': lines.push(t('This turn ended for {{name}}.', { name })); break
    }
  }
  return lines.join('\n')
}

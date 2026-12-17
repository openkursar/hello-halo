import { useRef, useState } from 'react'
import { AlertCircle, Square } from 'lucide-react'
import type { TeamConversation, TeamDetail } from '../../../../shared/apps/team-types'
import { useConfirmDialog } from '../../../hooks/useConfirmDialog'
import { useTranslation } from '../../../i18n'
import { useTeamStore } from '../../../stores/team.store'
import { asksUser, isTeamWork, type TaskStateKey } from './status'

export function useEndTask(detail: TeamDetail, task: TeamConversation, state: TaskStateKey) {
  const { t } = useTranslation()
  const ending = useRef(false)
  const [failed, setFailed] = useState(false)
  const { showConfirm, DialogComponent } = useConfirmDialog()
  // An IM message starts a fresh session instead of reopening the ended task.
  const canEnd = detail.team.hostNodeId == null && isTeamWork(task) && task.kind !== 'im' && state !== 'done' && state !== 'running'
  const end = async () => {
    if (ending.current) return
    const startedBy = task.createdByMe ? undefined : task.startedBy
    const waiting = state === 'waiting_member' || state === 'waiting_user' || asksUser(detail, task)
    const message = startedBy
      ? t('{{name}} started this task and will see that you ended it. Members will stop working on it. Its outputs and record are kept, and sending it a new message picks it up again.', { name: startedBy })
      : t('Members will stop working on it. Its outputs and record are kept, and sending it a new message picks it up again.')
    const confirmed = await showConfirm({
      title: t('End this task?'),
      message: waiting ? `${message} ${t('Confirmations still waiting on someone are withdrawn.')}` : message,
      confirmLabel: t('End task'),
      cancelLabel: t('Cancel'),
      variant: 'danger',
    })
    if (!confirmed || ending.current) return
    ending.current = true
    setFailed(false)
    const ok = await useTeamStore.getState().archiveConversation(detail.team.id, task.epochId)
    ending.current = false
    setFailed(!ok)
  }
  const button = canEnd && <button onClick={end} className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg border border-transparent px-3 text-xs text-subtle-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">
    {t('End task')}<Square size={9} fill="currentColor" strokeWidth={0} aria-hidden="true" />
  </button>
  const error = failed && <div role="alert" className="mb-3 flex items-start gap-2 rounded-xl bg-destructive/5 p-3 text-xs text-destructive">
    <AlertCircle size={15} className="shrink-0" /><span className="flex-1">{t('Could not end this task. Try again.')}</span>
  </div>
  return { button, error, dialog: DialogComponent }
}

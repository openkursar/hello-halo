import type { TeamConversation } from '../../shared/apps/team-types'
import { formatRunStart } from './format-time'

export function teamTaskTitle(task: TeamConversation, teamName: string, t: (key: string) => string): string {
  // Older hosts only supplied the label, defaulting to the team name.
  if (task.kind === 'run' && !(task.hasRunTitle ?? (task.label !== teamName))) {
    return task.summary || `${t('Work toward the team goal')} · ${formatRunStart(task.startedAt)}`
  }
  return task.label || t('New task')
}

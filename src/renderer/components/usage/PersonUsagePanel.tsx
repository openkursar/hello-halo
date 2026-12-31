import { useState } from 'react'
import type { UsageQuery } from '../../../shared/types/usage'
import { isElectron } from '../../api/transport'
import { useAppStore } from '../../stores/app.store'
import { useTranslation } from '../../i18n'
import { openUsageDashboard, returnFromPersonUsage, usageQuery, useUsageStore } from '../../stores/usage.store'
import { dimensionLabel } from './usage-labels'
import { UsageDashboard } from './UsageDashboard'

export function PersonUsagePanel({ appId }: { appId: string }) {
  const linked = useUsageStore(state => state.linkedPerson)
  const returnsToUsage = useAppStore(state => state.returnTo === 'usage')
  const dashboard = useUsageStore(state => state.query)
  const person = returnsToUsage && linked?.appId === appId ? linked : null
  const initialStatus = person?.activityStatus ?? 'all'
  const [query, setQuery] = useState<UsageQuery>(() => ({
    ...(person && dashboard ? dashboard : usageQuery()),
    ...(initialStatus === 'failed' ? { source: 'automation' as const } : {}),
    appIds: [appId],
  }))
  const { t } = useTranslation()
  const teams = useUsageStore(state => state.teamLabels)
  const workspace = useUsageStore(state => state.position?.workspace)
  const team = query.teamIds?.length === 1 ? teams.get(query.teamIds[0]) : undefined
  const scope = [
    isElectron() ? t('This device only') : t('Computer running Halo'),
    team ? dimensionLabel('team', team.key, team.name, team.deleted, t)
      : query.teamIds?.length ? t('{{count}} teams', { count: query.teamIds.length }) : null,
    query.workspaceIds?.length ? workspace && workspace.key === query.workspaceIds[0]
      ? dimensionLabel('workspace', workspace.key, workspace.name, workspace.deleted, t) : t('Selected workspace') : null,
  ].filter(Boolean)
  return <div className="px-4 py-4 sm:px-10 sm:py-6">
    <p className="mb-3 break-words text-xs text-muted-foreground">{scope.join(' · ')}</p>
    <UsageDashboard query={query} setQuery={next => setQuery({ ...next, appIds: [appId] })} person={{
      initialStatus,
      openFull: () => {
        if (person) returnFromPersonUsage()
        else openUsageDashboard(query)
      },
    }} />
  </div>
}

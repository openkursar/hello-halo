import { useState } from 'react'
import type { UsageQuery } from '../../../shared/types/usage'
import { useAppStore } from '../../stores/app.store'
import { openUsageDashboard, returnFromPersonUsage, usageQuery, useUsageStore } from '../../stores/usage.store'
import { UsageDashboard } from './UsageDashboard'

export function PersonUsagePanel({ appId }: { appId: string }) {
  const linked = useUsageStore(state => state.linkedPerson)
  const returnsToUsage = useAppStore(state => state.returnTo === 'usage')
  const dashboard = useUsageStore(state => state.query)
  const initialStatus = returnsToUsage && linked?.appId === appId ? linked.activityStatus : 'all'
  const [query, setQuery] = useState<UsageQuery>(() => {
    if (initialStatus !== 'failed' || !dashboard) return { ...usageQuery(), appIds: [appId] }
    const { period, offset, timezone } = dashboard
    return { period, offset, timezone, source: 'automation', appIds: [appId] }
  })
  return <div className="px-4 py-4 sm:px-10 sm:py-6">
    <UsageDashboard query={query} setQuery={next => setQuery({ ...next, appIds: [appId] })} person={{
      initialStatus,
      openFull: () => {
        if (linked && returnsToUsage) returnFromPersonUsage()
        else openUsageDashboard({ appIds: [appId] })
      },
    }} />
  </div>
}

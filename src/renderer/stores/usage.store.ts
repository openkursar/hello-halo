import { create } from 'zustand'
import type { ActivityStatusFilter, BreakdownRow, RecentActivityRow, SkillRow, ToolRow, UsageBreakdown, UsagePage, UsagePeriod, UsageQuery, UsageToolView } from '../../shared/types/usage'
import type { AppView } from '../types'
import { retainUsageChanges } from '../lib/usage-changes'
import { useAppStore } from './app.store'
import { usePeopleViewStore, type TeamNavigationTarget } from './people-view.store'
import { useAppsPageStore, type AppsDetailView, type AppsPageTab } from './apps-page.store'

export type UsageTab = UsageBreakdown | 'work' | 'tools' | 'trend'
type Scope = Pick<UsageQuery, 'appIds' | 'teamIds'>
export type UsageScopeLabel = Pick<BreakdownRow, 'key' | 'name' | 'deleted'>
const localTabs: readonly UsageTab[] = ['source', 'work', 'app', 'team', 'workspace', 'model', 'tools', 'trend']
const teamTabs: readonly UsageTab[] = ['app', 'work', 'source', 'model', 'tools', 'trend']

export function usageTabsFor(scope?: Scope | null): readonly UsageTab[] {
  return scope?.teamIds?.length === 1 ? teamTabs : localTabs
}

type UsageOrigin = { view: AppView; returnTo: AppView | null; label?: string; teamTarget?: TeamNavigationTarget }

export function usageQuery(period: UsagePeriod = 'week'): UsageQuery {
  return { period, offset: 0, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone }
}

export type UsageBookmark<P> = { current?: { key: string; chatRevision: number; page: P; pages: number } }
export interface UsagePosition {
  status: ActivityStatusFilter
  breakdown: UsageBookmark<UsagePage<BreakdownRow> & { total: number }>
  activities: UsageBookmark<UsagePage<RecentActivityRow>> & { sort?: 'recent' | 'tokens' }
  tools: UsageBookmark<UsagePage<ToolRow | SkillRow>>
  workspace?: UsageScopeLabel
  toolView?: UsageToolView | 'input'
  server?: string
  metric?: 'tokens' | 'workMs'
}

interface UsageNavigation {
  position?: UsagePosition
  query: UsageQuery | null
  tab: UsageTab
  scrollTop: number
  origin: UsageOrigin | null
  linkedPerson: {
    appId: string; activityStatus: ActivityStatusFilter
    previous: { currentTab: AppsPageTab; selectedAppId: string | null; detailView: AppsDetailView }
  } | null
  teamLabels: ReadonlyMap<string, UsageScopeLabel>
  setQuery: (query: UsageQuery, team?: UsageScopeLabel) => void
  setTab: (tab: UsageTab) => void
}

export const useUsageStore = create<UsageNavigation>(set => ({
  query: null, tab: 'source', scrollTop: 0, origin: null, linkedPerson: null,
  teamLabels: new Map(),
  setQuery: (query, team) => set(state => {
    const tabs = usageTabsFor(query)
    const tab = tabs === usageTabsFor(state.query) ? state.tab : tabs[0]
    if (state.query?.teamIds === query.teamIds && !team) return { query, tab }
    const teamLabels = new Map<string, UsageScopeLabel>()
    for (const key of query.teamIds ?? []) {
      const label = team?.key === key ? team : state.teamLabels.get(key)
      if (label) teamLabels.set(key, { key, name: label.name, deleted: label.deleted })
    }
    return { query, tab, teamLabels }
  }),
  setTab: tab => set({ tab }),
}))

let releasePosition: (() => void) | undefined

export function openUsageDashboard(scope: Scope = {}, label?: string, teamTarget?: TeamNavigationTarget) {
  releasePosition?.()
  const app = useAppStore.getState()
  const teamId = scope.teamIds?.[0]
  useUsageStore.setState({
    query: { ...usageQuery(), ...scope }, tab: usageTabsFor(scope)[0], scrollTop: 0, linkedPerson: null, position: undefined,
    teamLabels: new Map(teamId && label ? [[teamId, { key: teamId, name: label, deleted: false }]] : []),
    origin: { view: app.view, returnTo: app.returnTo, label, teamTarget },
  })
  app.navigate('usage')
  // The linked person's view replaces the dashboard, but its return position must still receive resets.
  const release = retainUsageChanges(event => { if (event?.reset) invalidateUsagePosition() })
  const stop = useAppStore.subscribe(state => {
    if (state.view !== 'usage' && !(state.view === 'apps' && state.returnTo === 'usage')) releasePosition?.()
  })
  releasePosition = () => {
    releasePosition = undefined
    release()
    stop()
    useUsageStore.setState({ position: undefined, scrollTop: 0, linkedPerson: null })
  }
}

export function closeUsageDashboard() {
  const origin = useUsageStore.getState().origin
  releasePosition?.()
  if (!origin) {
    useAppStore.getState().navigateBack('settings')
    return
  }
  if (origin.teamTarget) usePeopleViewStore.setState({ teamTarget: origin.teamTarget })
  useAppStore.setState({
    view: origin.view, returnTo: origin.returnTo,
    ...(origin.view === 'settings' ? { settingsFocus: 'usage' } : {}),
  })
}

export function openPersonUsage(appId: string, activityStatus: ActivityStatusFilter, scrollTop: number, position: UsagePosition) {
  const people = useAppsPageStore.getState()
  const { currentTab, selectedAppId, detailView } = people
  useUsageStore.setState({ scrollTop, position, linkedPerson: { appId, activityStatus, previous: { currentTab, selectedAppId, detailView } } })
  people.setCurrentTab('my-digital-humans')
  people.openAppUsage(appId, false)
  useAppStore.getState().navigate('apps')
}

export function returnFromPersonUsage() {
  const linked = useUsageStore.getState().linkedPerson
  useUsageStore.setState({ linkedPerson: null })
  if (linked) useAppsPageStore.setState(linked.previous)
  useAppStore.getState().navigate('usage')
}

function invalidateUsagePosition() {
  const { origin } = useUsageStore.getState()
  useUsageStore.setState({ position: undefined, scrollTop: 0, teamLabels: new Map(), origin: origin && { ...origin, label: undefined } })
}

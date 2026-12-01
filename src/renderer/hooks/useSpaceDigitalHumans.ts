/**
 * Digital humans usable in a space: those installed in it.
 *
 * The conversation list, the input's recipient selector and the resource rail
 * must agree on who is available — keeping the rule here stops the three from
 * drifting apart.
 */

import { useEffect, useMemo } from 'react'
import { useAppsStore } from '../stores/apps.store'
import { useTeamStore } from '../stores/team.store'
import { coordinatorIds, visibleDigitalHumans } from '../utils/people-model'
import type { InstalledApp } from '../../shared/apps/app-types'

interface Options {
  /** Keep soft-deleted apps, which surfaces still holding their conversations need. */
  includeUninstalled?: boolean
  /** Keep team coordinators, for surfaces that show people rather than offer recipients. */
  includeCoordinators?: boolean
}

export function useSpaceDigitalHumans(spaceId: string | null, { includeUninstalled = false, includeCoordinators = false }: Options = {}): InstalledApp[] {
  const apps = useAppsStore(s => s.apps)
  const loadApps = useAppsStore(s => s.loadApps)
  const teams = useTeamStore(s => s.teams)

  // A surface can mount without the digital-humans page ever having run.
  useEffect(() => { loadApps() }, [loadApps])
  // …and without the Teams page ever having run, which is where the
  // coordinator knowledge comes from.
  useEffect(() => { void useTeamStore.getState().loadTeams() }, [])

  return useMemo(() => {
    if (!spaceId) return []
    // Coordinators and temporary-collaboration members are team-internal — a
    // person never addresses them directly.
    const coordinators = includeCoordinators ? new Set<string>() : coordinatorIds(teams)
    return visibleDigitalHumans(apps).filter(a =>
      a.spaceId === spaceId
      && (includeUninstalled || a.status !== 'uninstalled')
      && !coordinators.has(a.id)
    )
  }, [apps, teams, spaceId, includeUninstalled, includeCoordinators])
}

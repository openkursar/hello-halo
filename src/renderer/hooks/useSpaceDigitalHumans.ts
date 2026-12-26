/**
 * Digital humans usable in a space: those installed in it.
 *
 * The conversation list, the input's recipient selector and the resource rail
 * must agree on who is available — keeping the rule here stops the three from
 * drifting apart.
 */

import { useEffect, useMemo } from 'react'
import { useAppsStore } from '../stores/apps.store'
import { visibleDigitalHumans } from '../utils/people-model'
import type { InstalledApp } from '../../shared/apps/app-types'

interface Options {
  /** Keep soft-deleted apps, which surfaces still holding their conversations need. */
  includeUninstalled?: boolean
}

export function useSpaceDigitalHumans(spaceId: string | null, { includeUninstalled = false }: Options = {}): InstalledApp[] {
  const apps = useAppsStore(s => s.apps)
  const loadApps = useAppsStore(s => s.loadApps)

  // A surface can mount without the digital-humans page ever having run.
  useEffect(() => { loadApps() }, [loadApps])

  return useMemo(() => {
    if (!spaceId) return []
    // Temporary collaborators have no standing personal-chat entry; coordinators
    // are listed, since a person may talk to one directly.
    return visibleDigitalHumans(apps).filter(a =>
      a.spaceId === spaceId
      && (includeUninstalled || a.status !== 'uninstalled')
    )
  }, [apps, spaceId, includeUninstalled])
}

import { useEffect } from 'react'
import { api } from '../api'
import { refreshCliToolPreparation, sameDeviceCheck, useCliToolsStore } from '../stores/cli-tools.store'

export function useCliToolPreparationUpdates(catalog: boolean): void {
  useEffect(() => {
    let active = true
    let timer: ReturnType<typeof setTimeout> | undefined
    let retries = 0
    let generation = 0
    const refresh = async () => {
      const own = ++generation
      const sameDevice = sameDeviceCheck()
      clearTimeout(timer)
      const readCatalog = catalog || !!useCliToolsStore.getState().catalogPreparation
      await refreshCliToolPreparation(readCatalog)
      if (!active || own !== generation || !sameDevice()) return
      const state = useCliToolsStore.getState()
      if ((state.loadFailed || (readCatalog && state.catalogError)) && retries < 3) {
        timer = setTimeout(() => { if (sameDevice()) void refresh() }, ++retries * 2000)
      }
    }
    const unsubscribe = api.onCliToolsChanged(() => { retries = 0; void refresh() })
    const state = useCliToolsStore.getState()
    // Completion can arrive between the list unmounting and its detail subscribing.
    if (state.overview?.preparation || state.catalogPreparation) void refresh()
    return () => { active = false; clearTimeout(timer); unsubscribe() }
  }, [catalog])
}

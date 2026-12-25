import { create } from 'zustand'
import type { TeamConversation } from '../../../../shared/apps/team-types'
import { api } from '../../../api'

interface Checks {
  pending: ReadonlySet<string>
  last?: { key: string; status: 'checked' | 'unavailable' }
}

// Layout switches remount the button. Keep only the last result, scoped to the failures it tested.
const useChecks = create<Checks>(() => ({ pending: new Set<string>() }))

export function useTaskModelCheck({ teamId, epochId }: TeamConversation, activityIds: string[]) {
  const key = JSON.stringify([teamId, epochId, activityIds])
  const status = useChecks(state => state.pending.has(key) ? 'checking' : state.last?.key === key ? state.last.status : 'idle')

  async function check() {
    if (useChecks.getState().pending.has(key)) return
    useChecks.setState(state => ({ pending: new Set(state.pending).add(key) }))
    let connected = false
    try {
      const result = await api.teamCheckModels(teamId, epochId, activityIds)
      if (!result.success) console.warn('[TeamModel] Check unavailable', epochId)
      connected = result.success && result.data === true
    } catch {
      console.warn('[TeamModel] Check request failed', epochId)
    } finally {
      useChecks.setState(state => {
        const pending = new Set(state.pending)
        pending.delete(key)
        return { pending, last: { key, status: connected ? 'checked' : 'unavailable' } }
      })
    }
  }

  return { status, check }
}

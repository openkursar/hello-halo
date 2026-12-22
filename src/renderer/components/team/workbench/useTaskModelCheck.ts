import { useState } from 'react'
import { create } from 'zustand'
import type { TeamConversation } from '../../../../shared/apps/team-types'
import { api } from '../../../api'

// Switching between docked and narrow layouts remounts the panel during a check.
const usePendingChecks = create<ReadonlySet<string>>(() => new Set<string>())

export function useTaskModelCheck({ teamId, epochId }: TeamConversation) {
  const key = JSON.stringify([teamId, epochId])
  const checking = usePendingChecks(pending => pending.has(key))
  const [status, setStatus] = useState<'idle' | 'checked' | 'unavailable'>('idle')

  async function check() {
    if (usePendingChecks.getState().has(key)) return
    usePendingChecks.setState(pending => new Set(pending).add(key), true)
    try {
      const result = await api.teamCheckModels(teamId, epochId)
      if (!result.success) console.warn('[TeamModel] Check unavailable', epochId)
      setStatus(result.success ? 'checked' : 'unavailable')
    } catch {
      console.warn('[TeamModel] Check request failed', epochId)
      setStatus('unavailable')
    } finally {
      usePendingChecks.setState(pending => {
        const next = new Set(pending)
        next.delete(key)
        return next
      }, true)
    }
  }

  return { status: checking ? 'checking' : status, check }
}

import { create } from 'zustand'

export interface SidebarCandidate {
  key: string
  title: string
  source: string
  lastActivityAt?: number
  appId?: string
  teamId?: string
  epochId?: string
  targetSpaceId?: string
  categoryId?: string
  categoryName?: string
  pinned: boolean
  hidden: boolean
  uninstalled?: boolean
}

export interface SidebarSnapshot {
  spaceId: string
  items: readonly SidebarCandidate[]
  more?: () => void
}

// Shares the mounted list's metadata by reference, never a saved search index.
export const useSidebarCandidatesStore = create<ReadonlyMap<string, SidebarSnapshot>>(() => new Map())

export function publishSidebarCandidates(spaceId: string, items: readonly SidebarCandidate[], more?: () => void): () => void {
  const snapshot = { spaceId, items, more }
  useSidebarCandidatesStore.setState(current => new Map(current).set(spaceId, snapshot), true)
  return () => {
    useSidebarCandidatesStore.setState(current => {
      if (current.get(spaceId) !== snapshot) return current
      const next = new Map(current)
      next.delete(spaceId)
      return next
    }, true)
  }
}

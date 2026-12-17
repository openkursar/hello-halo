/**
 * Space Store - Workspace state management
 */

import { useCallback } from 'react'
import { create } from 'zustand'
import { api } from '../api'
import { canvasLifecycle } from '../services/canvas-lifecycle'
import { useChatStore } from './chat.store'
import { useConversationListPrefs } from './conversation-list-prefs.store'
import { categoryStorageKey, forgetCategorySpace } from './conversation-categories.store'
import type { Space, CreateSpaceInput, SpacePreferences } from '../types'

/** A summary is a filesystem scan per workspace; the selector dropdown asks
 * for one every time it opens, so repeat opens reuse the last result. */

interface SpaceState {
  // Spaces data
  haloSpace: Space | null
  spaces: Space[]
  currentSpace: Space | null

  // Loading states
  isLoading: boolean
  error: string | null

  // Actions
  loadSpaces: () => Promise<void>
  loadHaloSpace: () => Promise<void>
  setCurrentSpace: (space: Space | null) => void
  /**
   * Pick the space a caller with no space context should land on: the real
   * space with the most recent activity, or halo-temp if none exist yet.
   * Loads spaces/haloSpace first if needed. Used at startup and whenever
   * `currentSpace` is cleared out from under a caller (e.g. deleting the
   * active space) — kept here because the selection rule depends on space
   * domain knowledge (halo-temp is excluded from the activity comparison
   * since it re-stamps `updatedAt` to "now" every session; `listSpaces()`
   * sorts by user-defined `sortOrder` once any space has one, so the first
   * array entry is not reliably "most recently used").
   */
  selectDefaultSpace: () => Promise<Space | null>
  createSpace: (input: CreateSpaceInput) => Promise<Space | null>
  updateSpace: (spaceId: string, updates: { name?: string; icon?: string; color?: string }) => Promise<Space | null>
  /** Point the space at another folder; resolves to the reason it could not, or null. */
  setSpaceWorkingDir: (spaceId: string, workingDir: string) => Promise<string | null>
  /** 'busy' while a reply, run or background task is going in the space. */
  deleteSpace: (spaceId: string) => Promise<'deleted' | 'busy' | 'failed'>
  /** Remove an unreachable space's registry entry — does not touch disk. */
  forgetSpace: (spaceId: string) => Promise<boolean>
  openSpaceFolder: (spaceId: string) => Promise<void>
  refreshCurrentSpace: () => Promise<void>

  // Preferences actions
  /** Resolves to whether the preferences were saved. */
  updateSpacePreferences: (spaceId: string, preferences: Partial<SpacePreferences>) => Promise<boolean>
  getSpacePreferences: (spaceId: string) => SpacePreferences | undefined

  // Reorder actions
  reorderSpaces: (spaceIds: string[]) => Promise<void>
}

export const useSpaceStore = create<SpaceState>((set, get) => ({
  // Initial state
  haloSpace: null,
  spaces: [],
  currentSpace: null,
  isLoading: false,
  error: null,

  // Load Halo temp space
  loadHaloSpace: async () => {
    try {
      const response = await api.getHaloSpace()
      console.log('[SpaceStore] getHaloSpace: success=%s id=%s', response.success, (response.data as Space)?.id)

      if (response.success && response.data) {
        set({ haloSpace: response.data as Space })
      }
    } catch (error) {
      console.error('[SpaceStore] Failed to load Halo space:', error)
    }
  },

  // Load all spaces
  loadSpaces: async () => {
    try {
      set({ isLoading: true, error: null })

      // Load both Halo space and user spaces
      await get().loadHaloSpace()

      const response = await api.listSpaces()
      console.log('[SpaceStore] listSpaces: success=%s count=%d', response.success, Array.isArray(response.data) ? (response.data as Space[]).length : 0)

      if (response.success && response.data) {
        set({ spaces: response.data as Space[] })
      } else {
        set({ error: response.error || 'Failed to load spaces' })
      }
    } catch (error) {
      console.error('[SpaceStore] Failed to load spaces:', error)
      set({ error: 'Failed to load spaces' })
    } finally {
      set({ isLoading: false })
    }
  },

  // Set current space
  setCurrentSpace: (space) => {
    set({ currentSpace: space })
  },

  selectDefaultSpace: async () => {
    await get().loadSpaces()
    const { spaces, haloSpace } = get()

    if (spaces.length === 0) return haloSpace

    return spaces.reduce((latest, s) => {
      const sTime = new Date(s.lastActiveAt || s.updatedAt).getTime()
      const latestTime = new Date(latest.lastActiveAt || latest.updatedAt).getTime()
      return sTime > latestTime ? s : latest
    })
  },

  // Create new space
  createSpace: async (input) => {
    try {
      const response = await api.createSpace(input)

      if (response.success && response.data) {
        const newSpace = response.data as Space

        // Add to spaces list. New spaces have the smallest sortOrder (server
        // assigns min-1), so prepend to match the persisted order and avoid a
        // flicker when loadSpaces re-syncs.
        set((state) => ({
          spaces: [newSpace, ...state.spaces]
        }))

        return newSpace
      } else {
        set({ error: response.error || 'Failed to create space' })
        return null
      }
    } catch (error) {
      console.error('Failed to create space:', error)
      set({ error: 'Failed to create space' })
      return null
    }
  },

  // Update space name/icon
  updateSpace: async (spaceId, updates) => {
    try {
      const response = await api.updateSpace(spaceId, updates)

      if (response.success && response.data) {
        const updatedSpace = response.data as Space

        // Update in spaces list
        set((state) => ({
          spaces: state.spaces.map((s) =>
            s.id === spaceId ? updatedSpace : s
          )
        }))

        // Update current space if it's the one being edited
        const currentSpace = get().currentSpace
        if (currentSpace?.id === spaceId) {
          set({ currentSpace: updatedSpace })
        }

        return updatedSpace
      } else {
        set({ error: response.error || 'Failed to update space' })
        return null
      }
    } catch (error) {
      console.error('Failed to update space:', error)
      set({ error: 'Failed to update space' })
      return null
    }
  },

  setSpaceWorkingDir: async (spaceId, workingDir) => {
    try {
      const response = await api.setSpaceWorkingDir(spaceId, workingDir)
      if (!response.success || !response.data) return response.error || 'Failed to update space'
      const updatedSpace = response.data as Space
      set((state) => ({
        spaces: state.spaces.map((s) => s.id === spaceId ? updatedSpace : s),
        currentSpace: state.currentSpace?.id === spaceId ? updatedSpace : state.currentSpace,
      }))
      return null
    } catch (error) {
      console.error('Failed to change the working directory:', error)
      return (error as Error).message || 'Failed to update space'
    }
  },

  // Delete space
  deleteSpace: async (spaceId) => {
    try {
      const categoryKey = categoryStorageKey(spaceId)
      const response = await api.deleteSpace(spaceId)

      if (response.success) {
        // Before the fallback below is entered, so the deleted space's tabs are not parked.
        void canvasLifecycle.forgetSpace(spaceId)

        // Remove from spaces list
        set((state) => ({
          spaces: state.spaces.filter((s) => s.id !== spaceId)
        }))

        // If the deleted space was active, fall back to another space
        // immediately rather than leaving `currentSpace` null — with no
        // HomePage to escape to, that would strand the user on a
        // permanent "no space selected" screen instead of just this tab.
        const currentSpace = get().currentSpace
        if (currentSpace?.id === spaceId) {
          set({ currentSpace: null })
          const fallback = await get().selectDefaultSpace()
          if (fallback) set({ currentSpace: fallback })
        }

        // Clean up chat store state for the deleted space
        // (removes orphan pinned conversations, cached metadata, etc.)
        useChatStore.getState().resetSpace(spaceId)
        useConversationListPrefs.getState().forgetSpace(spaceId)
        if (categoryKey === categoryStorageKey(spaceId)) forgetCategorySpace(spaceId)

        return 'deleted'
      }

      return response.code === 'SPACE_BUSY' ? 'busy' : 'failed'
    } catch (error) {
      console.error('Failed to delete space:', error)
      return 'failed'
    }
  },

  // Remove an unreachable space's registry entry (does not touch disk)
  forgetSpace: async (spaceId) => {
    try {
      const categoryKey = categoryStorageKey(spaceId)
      const response = await api.forgetSpace(spaceId)

      if (response.success) {
        void canvasLifecycle.forgetSpace(spaceId)
        set((state) => ({
          spaces: state.spaces.filter((s) => s.id !== spaceId)
        }))
        useChatStore.getState().resetSpace(spaceId)
        useConversationListPrefs.getState().forgetSpace(spaceId)
        if (categoryKey === categoryStorageKey(spaceId)) forgetCategorySpace(spaceId)
        return true
      }

      return false
    } catch (error) {
      console.error('Failed to forget space:', error)
      return false
    }
  },

  // Open space folder in file explorer
  openSpaceFolder: async (spaceId) => {
    try {
      await api.openSpaceFolder(spaceId)
    } catch (error) {
      console.error('Failed to open folder:', error)
    }
  },

  // Refresh current space data
  refreshCurrentSpace: async () => {
    const currentSpace = get().currentSpace

    if (!currentSpace) return

    try {
      const response = await api.getSpace(currentSpace.id)

      if (response.success && response.data) {
        set({ currentSpace: response.data as Space })

        // Also update in spaces list
        if (!currentSpace.isTemp) {
          set((state) => ({
            spaces: state.spaces.map((s) =>
              s.id === currentSpace.id ? (response.data as Space) : s
            )
          }))
        } else {
          set({ haloSpace: response.data as Space })
        }
      }
    } catch (error) {
      console.error('Failed to refresh space:', error)
    }
  },

  // Update space preferences (layout settings, etc.)
  updateSpacePreferences: async (spaceId, preferences) => {
    try {
      const response = await api.updateSpacePreferences(spaceId, preferences)
      if (!response.success || !response.data) {
        console.error('Failed to update space preferences:', response.error)
        return false
      }

      const updatedSpace = response.data as Space

      // Update in current space if it matches
      const currentSpace = get().currentSpace
      if (currentSpace?.id === spaceId) {
        set({ currentSpace: updatedSpace })
      }

      // Update in spaces list or halo space
      if (updatedSpace.isTemp) {
        set({ haloSpace: updatedSpace })
      } else {
        set((state) => ({
          spaces: state.spaces.map((s) =>
            s.id === spaceId ? updatedSpace : s
          )
        }))
      }
      return true
    } catch (error) {
      console.error('Failed to update space preferences:', error)
      return false
    }
  },

  // Get space preferences from state (sync, for UI reads)
  getSpacePreferences: (spaceId) => {
    const { haloSpace, spaces, currentSpace } = get()

    // Check current space first (most likely case)
    if (currentSpace?.id === spaceId) {
      return currentSpace.preferences
    }

    // Check halo space
    if (haloSpace?.id === spaceId) {
      return haloSpace.preferences
    }

    // Search in spaces list
    const space = spaces.find(s => s.id === spaceId)
    return space?.preferences
  },

  // Reorder spaces (optimistic update; rollback via reload on failure)
  reorderSpaces: async (spaceIds) => {
    const prevSpaces = get().spaces
    // Optimistic reorder: arrange local spaces to match the new id order
    const byId = new Map(prevSpaces.map(s => [s.id, s]))
    const reordered: Space[] = []
    for (const id of spaceIds) {
      const s = byId.get(id)
      if (s) reordered.push(s)
    }
    // Append any spaces not in spaceIds (defensive; shouldn't happen in practice)
    for (const s of prevSpaces) {
      if (!spaceIds.includes(s.id)) reordered.push(s)
    }
    set({ spaces: reordered })

    try {
      const response = await api.reorderSpaces(spaceIds)
      if (response.success && Array.isArray(response.data)) {
        set({ spaces: response.data as Space[] })
      } else {
        // Persist failed — roll back to server truth
        console.error('[SpaceStore] reorderSpaces failed:', response.error)
        set({ spaces: prevSpaces, error: response.error || 'Failed to reorder spaces' })
      }
    } catch (error) {
      console.error('[SpaceStore] reorderSpaces error:', error)
      set({ spaces: prevSpaces, error: 'Failed to reorder spaces' })
    }
  },
}))

/** Display name for a space id; falls back to the id while spaces are still loading. */
export function useSpaceNameResolver(): (spaceId: string) => string {
  const haloSpace = useSpaceStore(state => state.haloSpace)
  const spaces = useSpaceStore(state => state.spaces)
  return useCallback((spaceId: string) => {
    const space = haloSpace?.id === spaceId ? haloSpace : spaces.find(s => s.id === spaceId)
    if (!space) return spaceId
    return space.isTemp ? 'Halo' : space.name
  }, [haloSpace, spaces])
}

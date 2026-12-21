import { create } from 'zustand'
import { persist } from 'zustand/middleware'

interface WorkViewPrefsState {
  openWhileRunning: boolean
  setOpenWhileRunning: (open: boolean) => void
}

export const useWorkViewPrefs = create<WorkViewPrefsState>()(
  persist(
    (set) => ({
      openWhileRunning: false,
      setOpenWhileRunning: (openWhileRunning) => set({ openWhileRunning }),
    }),
    { name: 'halo-work-view-prefs' },
  ),
)

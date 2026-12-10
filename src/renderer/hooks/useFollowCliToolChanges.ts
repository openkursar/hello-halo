import { useEffect } from 'react'
import { followCliToolChanges } from '../stores/cli-tools.store'

/** While mounted, the command-line tool views held in `useCliToolsStore` are read again when they change. */
export function useFollowCliToolChanges(): void {
  useEffect(() => followCliToolChanges(), [])
}

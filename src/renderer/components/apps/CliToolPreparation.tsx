/** Shared view of the tools bundled with this build while they are still being set up. */

import { useEffect } from 'react'
import { Loader2 } from 'lucide-react'
import { api } from '../../api'
import { useTranslation } from '../../i18n'
import type { CliToolPreparationStep, CliToolsPreparation } from '../../../shared/types/cli-tools'

/** The bundled tools still being set up; null when none is, including the moments before any is named. */
export function preparingTools(preparation: CliToolsPreparation | undefined): Record<string, CliToolPreparationStep> | null {
  return preparation && Object.keys(preparation.pending).length > 0 ? preparation.pending : null
}

/**
 * Reload on `cli-tools:changed`, one reload at a time: changes that arrive
 * during a reload are answered by a single reload after it.
 */
export function useCliToolsChangedReload(reload: () => Promise<void>): void {
  useEffect(() => {
    let running = false
    let again = false
    let disposed = false
    const run = async () => {
      if (running) {
        again = true
        return
      }
      running = true
      try {
        do {
          again = false
          await reload()
        } while (again && !disposed)
      } finally {
        running = false
      }
    }
    const unsubscribe = api.onCliToolsChanged(() => void run())
    return () => {
      disposed = true
      unsubscribe()
    }
  }, [reload])
}

const PREPARATION_RETRIES = 3

/**
 * After a failed reload while tools were still being prepared, no further event
 * may come to refresh the page, so retry a few times with growing delays.
 */
export function useRetryWhilePreparing(failures: number, preparing: boolean, reload: () => void): void {
  useEffect(() => {
    if (!preparing || failures === 0 || failures > PREPARATION_RETRIES) return
    const timer = setTimeout(reload, failures * 2000)
    return () => clearTimeout(timer)
  }, [failures, preparing, reload])
}

export function PreparationNotice({ className = '' }: { className?: string }) {
  const { t } = useTranslation()
  return (
    <div role="status" data-testid="cli-tools-preparing" className={`flex items-center gap-2 rounded-lg bg-secondary px-3 py-2 text-xs text-muted-foreground ${className}`}>
      <Loader2 className="h-3.5 w-3.5 flex-shrink-0 animate-spin" />
      <span>{t('Setting up the built-in command-line tools. This page updates when they are ready.')}</span>
    </div>
  )
}

export function PreparationBadge({ step }: { step: CliToolPreparationStep }) {
  const { t } = useTranslation()
  return (
    <span className="flex flex-shrink-0 items-center gap-1 rounded px-1.5 py-px text-[10.5px] leading-4 bg-secondary text-muted-foreground">
      {step === 'installing' && <Loader2 className="h-2.5 w-2.5 animate-spin" />}
      {step === 'installing' ? t('Installing') : t('Waiting to install')}
    </span>
  )
}

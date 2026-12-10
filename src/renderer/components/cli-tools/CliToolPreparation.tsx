/** How the tool pages show the tools bundled with this build while they are still being set up. */

import { Loader2 } from 'lucide-react'
import { useTranslation } from '../../i18n'
import type { CliToolPreparationStep } from '../../../shared/types/cli-tools'

export function PreparationNotice({ className = '' }: { className?: string }) {
  const { t } = useTranslation()
  return (
    <div role="status" data-testid="cli-tools-preparing" className={`flex items-center gap-2 rounded-lg bg-secondary px-3 py-2 text-xs text-muted-foreground ${className}`}>
      <Loader2 className="h-3.5 w-3.5 flex-shrink-0 animate-spin" />
      <span>{t('Setting up the built-in command-line tools. This page updates when they are ready.')}</span>
    </div>
  )
}

/** A tool's step in place of its status; `className` gives the shape the surrounding statuses have. */
export function PreparationBadge({ step, className = '' }: { step: CliToolPreparationStep; className?: string }) {
  const { t } = useTranslation()
  return (
    <span className={`inline-flex shrink-0 items-center gap-1 text-muted-foreground ${className}`}>
      {step === 'installing' && <Loader2 className="h-3 w-3 animate-spin" />}
      {step === 'installing' ? t('Installing') : t('Waiting to install')}
    </span>
  )
}

import type { CliToolPreparationStep, CliToolsPreparation } from '../../shared/types/cli-tools'

/**
 * The bundled tools still being set up, while changing tools waits on them;
 * null when it does not. Empty while only tools already installed are updated.
 */
export function preparingTools(preparation: CliToolsPreparation | undefined): Record<string, CliToolPreparationStep> | null {
  if (!preparation) return null
  return preparation.importing || Object.keys(preparation.pending).length > 0 ? preparation.pending : null
}

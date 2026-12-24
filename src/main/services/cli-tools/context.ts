/** What `CliToolStore` hands the modules it composes: settings, process caches and state access. */

import type { ArchiveLimits } from './contract/archive'
import type { CliCredentialBinding } from './launchers/credentials'
import type { CliSupportFilesConfig, loadSupportFiles } from './support-files'
import type { CliToolState } from './state'

export interface CliToolContext {
  readonly root: string
  readonly runtimePath: string
  readonly runtimeNodeVersion: string
  readonly platform: NodeJS.Platform
  readonly arch: string
  readonly limits: ArchiveLimits
  readonly log: Pick<Console, 'log' | 'error'>
  readonly bindings: Map<string, CliCredentialBinding>
  readonly supportFilesConfig: CliSupportFilesConfig | undefined
  supportFiles?: Awaited<ReturnType<typeof loadSupportFiles>>
  canonicalRoot?: string
  /** Store directories this process has given launchers; a command may still run from them. */
  readonly launched: Set<string>
  /** Only paths retired automatically by this store instance, consumed on reuse. */
  retiredCopies?: Set<string>
  path(...parts: string[]): string
  readState(): Promise<CliToolState>
  writeState(state: CliToolState, syncLaunchers?: boolean): Promise<void>
}

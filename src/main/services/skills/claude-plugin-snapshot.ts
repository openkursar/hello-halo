import { join } from 'node:path'

export function claudePluginSnapshotRoot(haloDir: string): string {
  return join(haloDir, 'claude-plugin-instructions')
}

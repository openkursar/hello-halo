import { createHash, randomUUID } from 'node:crypto'
import { link, lstat, mkdir, realpath, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { claudePluginSnapshotRoot, scanClaudePluginSkills } from '../../services/skills'
import type { SkillCandidate } from './catalog'

interface Snapshot { candidates: SkillCandidate[]; partial: boolean }

async function ensureChildDirectory(parent: string, name: string): Promise<string> {
  const folder = join(parent, name)
  await mkdir(folder, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error })
  if (!(await lstat(folder)).isDirectory() || await realpath(folder) !== join(await realpath(parent), name)) {
    throw new Error('Invalid Halo plugin snapshot location')
  }
  return folder
}

export function createClaudePluginSnapshot(haloDir: () => string, home = homedir) {
  let latest: Snapshot | undefined
  let pending: Promise<Snapshot> | undefined

  function refresh(): Promise<Snapshot> {
    if (pending) return pending
    pending = (async () => {
      const scan = await scanClaudePluginSkills(home())
      const candidates: SkillCandidate[] = []
      if (scan.skills.length) {
        const dataDir = haloDir()
        const root = claudePluginSnapshotRoot(dataDir)
        const parent = await ensureChildDirectory(dataDir, basename(root))
        for (const item of scan.skills) {
          const digest = createHash('sha256').update(JSON.stringify(item)).digest('hex')
          const folder = await ensureChildDirectory(parent, digest)
          const path = join(folder, 'instructions.md')
          const temporary = join(folder, `.instructions-${randomUUID()}`)
          try {
            const existing = await lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error })
            if (!existing) {
              await writeFile(temporary, item.content, { mode: 0o600, flag: 'wx' })
              await link(temporary, path).catch(error => { if (error.code !== 'EEXIST') throw error })
            }
            const file = existing ?? await lstat(path)
            const validLinks = file.nlink === 1 || (!existing && file.nlink === 2)
            if (!file.isFile() || !validLinks || file.size !== Buffer.byteLength(item.content)) throw new Error('Invalid Claude Code instruction snapshot file')
          } finally {
            await unlink(temporary).catch(error => {
              if (error.code !== 'ENOENT') console.warn('[Skills] Could not remove the plugin snapshot staging file', { code: error.code })
            })
          }
          candidates.push({
            filePath: path,
            metadata: { name: item.name, description: item.description, argumentHint: item.argumentHint, whenToUse: item.whenToUse },
            copy: {
              id: `file:${digest}`, name: item.name, displayName: item.name, description: item.description,
              path, scope: 'global', spaceId: null, source: 'claude-plugin',
              claudePlugin: { plugin: item.plugin, marketplace: item.marketplace }, owners: [], enabled: true,
              availability: 'available', revision: '', editable: false, isLink: false,
            },
          })
        }
      }
      latest = { candidates, partial: scan.partial }
      return latest
    })().finally(() => { pending = undefined })
    return pending
  }

  return { get: () => latest, refresh }
}

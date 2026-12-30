import { stat, realpath } from 'fs/promises'
import { dirname, isAbsolute, relative, resolve, sep } from 'path'
import type { ExecutionEnvironment } from '../../../../shared/apps/app-types'
import { buildTeamSessionKey, isRemoteMember, isTeamFolderRef, TEAM_FOLDER_REF_PREFIX, type TeamFileReference } from '../../../../shared/apps/team-types'
import { decideFileAccess } from '../turn-file-access'
import { appTurnFileAccess } from '../turn/memory-lifecycle'
import { isRunnableFileName, type LocalArtifactResolverDeps } from './artifact-read'

interface LocalFileDeps extends Pick<LocalArtifactResolverDeps, 'store' | 'getWorkDirForApp' | 'getTeamFolderDir'> {
  getEnvironment: (key: string) => ExecutionEnvironment | undefined
}

function inside(root: string, file: string): boolean {
  const rel = relative(root, file)
  return !!rel && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)
}

/** Desktop actions must never materialize a remote copy or pin a new session. */
export function createLocalTeamFileResolver(deps: LocalFileDeps) {
  return async ({ teamId, epochId, appId, ref, source }: TeamFileReference) => {
    const { store } = deps
    if (!ref || /^[\\/]{2}/.test(ref) || store.getEpochById(epochId)?.teamId !== teamId) return 'unavailable' as const
    const member = store.getMember(teamId, appId, epochId)
    if (member && isRemoteMember(member)) return 'unavailable' as const
    const teamDir = deps.getTeamFolderDir?.(teamId, epochId)
    // Publishing converts a scratch path to a team ref. Never fall back to a wider workspace.
    if (source === 'reply' && teamDir && isAbsolute(ref) && inside(teamDir, ref)) {
      ref = TEAM_FOLDER_REF_PREFIX + relative(teamDir, ref).split(sep).join('/')
    }
    const published = store.hasPublication(teamId, epochId, appId, ref)
    const shared = isTeamFolderRef(ref)
    if (!published && (shared || !member || source !== 'reply')) return 'unavailable' as const

    const execution = published ? undefined : store.participants.getExecution(teamId, epochId, appId)
    const environment = published ? undefined : execution?.environment ?? deps.getEnvironment(buildTeamSessionKey(appId, teamId, epochId))
    const workDir = published ? deps.getWorkDirForApp(appId, teamId, epochId) : environment?.workDir
    if (!member && !workDir) return 'unavailable' as const
    const root = shared ? teamDir : workDir
    const name = shared ? ref.slice(TEAM_FOLDER_REF_PREFIX.length) : ref
    if (!root || (shared && isAbsolute(name)) || !inside(root, resolve(root, name))) return 'unavailable' as const
    try {
      const canonicalRoot = await realpath(root)
      const path = await realpath(resolve(root, name))
      if (!inside(canonicalRoot, path) || (shared && !relative(canonicalRoot, path).includes(sep))) return 'unavailable' as const
      if (!published) {
        if (!environment?.spaceId) return 'unavailable' as const
        const access = appTurnFileAccess({ type: 'app', appId, spaceId: environment.spaceId,
          spacePath: environment.spacePath, appDataPath: environment.memoryDir }, {
          memoryActive: false, spaceMemoryOffered: false, workDir: root, attachedFiles: [],
        })
        if (teamDir) access.closed.push(dirname(teamDir))
        const inherited = execution?.fileAccess
        if (inherited) {
          access.closed.push(...inherited.closed)
          access.workspaceRoots = inherited.workspaceRoots
        }
        if (!decideFileAccess(access, 'Read', { file_path: path }, true)?.allow) return 'unavailable' as const
      }
      const file = await stat(path, { bigint: true })
      if (!file.isFile()) return 'unavailable' as const
      // Recheck after the menu and native picker, including a replacement at the same path.
      const identity = `${file.dev}:${file.ino}:${file.birthtimeNs}:${path}`
      return { path, identity, revealOnly: isRunnableFileName(path) || isRunnableFileName(ref) }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        throw new Error(`Team file lookup failed: team=${teamId} epoch=${epochId} member=${appId} code=${code}`)
      }
      return published ? 'missing' as const : 'unavailable' as const
    }
  }
}

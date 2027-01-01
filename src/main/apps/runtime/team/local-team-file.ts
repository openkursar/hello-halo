import { lstat, stat, realpath } from 'fs/promises'
import { dirname, isAbsolute, normalize, relative, resolve, sep } from 'path'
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

/** Publishing stores the resolved relative path. A spelling difference alone can be filesystem normalization. */
async function redirected(root: string, name: string, path: string): Promise<boolean> {
  const expected = resolve(root, name)
  if (expected === path) return false
  let current = root
  for (const part of relative(root, expected).split(sep)) {
    current = resolve(current, part)
    if ((await lstat(current)).isSymbolicLink()) return true
  }
  return false
}

/** Desktop actions must never materialize a remote copy or pin a new session. */
export function createLocalTeamFileResolver(deps: LocalFileDeps) {
  return async ({ teamId, epochId, appId, ref, source }: TeamFileReference) => {
    const { store } = deps
    if (!ref || /^[\\/]{2}/.test(ref) || store.getEpochById(epochId)?.teamId !== teamId) return 'unavailable' as const
    const member = store.getMember(teamId, appId, epochId)
    if (member && isRemoteMember(member)) return 'unavailable' as const
    const teamDir = deps.getTeamFolderDir?.(teamId, epochId)
    // Use lexical aliases: a moved publication still owns its name.
    let canonical = ref
    let scratch: string | null = null
    let publishedRoot: string | null | undefined
    if (source !== 'output' && !isTeamFolderRef(ref)) {
      if (!isAbsolute(ref)) {
        canonical = normalize(ref).split(sep).join('/')
        if (canonical !== '..' && !canonical.startsWith('../')) scratch = canonical
      } else if (teamDir && inside(teamDir, ref)) {
        canonical = TEAM_FOLDER_REF_PREFIX + relative(teamDir, ref).split(sep).join('/')
      } else {
        publishedRoot = deps.getWorkDirForApp(appId, teamId, epochId)
        if (publishedRoot && inside(publishedRoot, ref)) canonical = relative(publishedRoot, ref).split(sep).join('/')
      }
    }
    const matches = store.matchingPublications(teamId, epochId, appId, ref, canonical, scratch)
    if (matches.length > 1) return 'unavailable' as const
    const published = matches.length === 1
    if (published) ref = matches[0]
    else if (isTeamFolderRef(canonical) || !member || source !== 'reply') return 'unavailable' as const
    const shared = isTeamFolderRef(ref)

    const execution = published ? undefined : store.participants.getExecution(teamId, epochId, appId)
    const environment = published ? undefined : execution?.environment ?? deps.getEnvironment(buildTeamSessionKey(appId, teamId, epochId))
    const workDir = published ? publishedRoot ?? deps.getWorkDirForApp(appId, teamId, epochId) : environment?.workDir
    if (!member && !workDir) return 'unavailable' as const
    const root = shared ? teamDir : workDir
    const name = shared ? ref.slice(TEAM_FOLDER_REF_PREFIX.length) : ref
    if (!root || (shared && isAbsolute(name)) || !inside(root, resolve(root, name))) return 'unavailable' as const
    const absent = published ? 'missing' as const : 'unavailable' as const
    try {
      const canonicalRoot = await realpath(root)
      const path = await realpath(resolve(root, name))
      if (!inside(canonicalRoot, path)) return absent
      if (shared) {
        const owner = name.split('/')[0]
        if (!owner || owner === '.' || owner === '..' || !inside(resolve(canonicalRoot, owner), resolve(canonicalRoot, name))) return absent
      }
      if (published && !isAbsolute(name) && await redirected(canonicalRoot, name, path)) return absent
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
      if (!file.isFile()) return absent
      // Recheck after the menu and native picker, including a replacement at the same path.
      const identity = `${file.dev}:${file.ino}:${file.birthtimeNs}:${path}`
      return { path, identity, revealOnly: isRunnableFileName(path) || isRunnableFileName(ref) }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (!published && (code === 'ENAMETOOLONG' || code === 'EINVAL' || code === 'ELOOP')) return 'unavailable' as const
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        throw new Error(`Team file lookup failed: team=${teamId} epoch=${epochId} member=${appId} code=${code}`)
      }
      return absent
    }
  }
}

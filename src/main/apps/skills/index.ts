import { app, shell } from 'electron'
import { join } from 'node:path'
import { getConfig, getHaloDir, resolveClaudeConfigDir } from '../../foundation/config.service'
import { createClaudePluginSnapshot } from './claude-plugins'
import { onConversationDeleted } from '../../services/conversation.service'
import { getSpace } from '../../services/space.service'
import { isToolSkillCurrent } from '../../services/cli-tools'
import { getAppManager } from '../manager'
import { createSkillLibrary } from './service'

export { createSkillLibrary } from './service'
export { claudePluginSnapshotRoot } from '../../services/skills'
export type { SkillLibraryDependencies } from './service'
export { resolveSkillGroups } from './catalog'
export { subscribeToolSkillSync } from './tool-skills'

const claudePlugins = createClaudePluginSnapshot(getHaloDir)

const pluginCatalogs = new Map<string, ReturnType<typeof claudePlugins.refresh> | undefined>()
const conversationKey = (spaceId: string, conversationId: string) => JSON.stringify([spaceId, conversationId])
onConversationDeleted((spaceId, conversationId) => { pluginCatalogs.delete(conversationKey(spaceId, conversationId)) })

export async function conversationSkillCatalog(spaceId: string, workDir: string | undefined, conversationId: string) {
  const key = conversationKey(spaceId, conversationId)
  if (!pluginCatalogs.has(key)) {
    const snapshot = getConfig().agent?.includeClaudePluginSkills === true
      ? claudePlugins.refresh().catch(error => {
        console.warn('[Skills] Could not read Claude Code plugin skills for the new conversation', { code: error.code })
        return { candidates: [], partial: true }
      }) : undefined
    pluginCatalogs.set(key, snapshot)
  }
  const snapshot = await pluginCatalogs.get(key)
  return library.effectiveCatalog(spaceId, workDir, { claudePlugins: snapshot })
}

const library = createSkillLibrary({
  context(spaceId, workDir) {
    const manager = getAppManager()
    if (!manager) throw new Error('Skill management is not ready. Try again shortly.')
    const space = spaceId === null ? null : getSpace(spaceId)
    if (spaceId !== null && !space) throw new Error('The selected workspace no longer exists.')
    const spaceWorkDir = space ? space.isTemp ? join(space.path, 'artifacts') : space.workingDir || space.path : null
    const agent = getConfig().agent
    return {
      manager, spaceId, isToolSkillCurrent, haloDir: getHaloDir(), claudePlugins: agent?.includeClaudePluginSkills === true ? claudePlugins.get() : undefined,
      workDir: workDir ?? spaceWorkDir, spaceWorkDir,
      spaceDataPath: space?.path ?? null,
      legacyGlobalRoots: [join(resolveClaudeConfigDir(agent?.configDirMode ?? 'halo', agent?.customConfigDir ?? ''), 'skills'), join(app.getPath('userData'), 'claude-config', 'skills')],
      ownedLegacyGlobalRoot: join(app.getPath('userData'), 'claude-config', 'skills'),
    }
  },
  trash: path => shell.trashItem(path),
  openFolder: path => shell.showItemInFolder(join(path, 'SKILL.md')),
})

export function getSkillLibrary() { return library }

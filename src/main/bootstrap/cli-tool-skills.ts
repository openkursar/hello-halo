import { subscribeToolSkillSync } from '../apps/skills'
import type { AppManagerService } from '../apps/manager'
import {
  getPreparedCurrentToolsRevision, isLegacySkillOfThisToolStore, onDidChangeCurrentTools, prepareCliTools, readCurrentToolSkills, recordCliToolSkill,
} from '../services/cli-tools'

type SkillManager = Pick<AppManagerService, 'reconcileManagedToolSkill' | 'removeManagedToolSkill' | 'listManagedToolSkillIds' | 'sweepStrayToolSkills' | 'listStaleToolSkills'>

/**
 * Keep each usable CLI tool's skill installed beside its launchers, and record
 * in the tool's installation which skill file belongs to it. Starts once the
 * tool store is prepared and the App Manager exists, whichever comes last.
 */
export function createCliToolSkillStartup(stampPath: string) {
  let sync: ReturnType<typeof subscribeToolSkillSync> | undefined
  let finishManagerStartup!: () => void
  const managerStartup = new Promise<void>(resolve => { finishManagerStartup = resolve })
  let managerFinished = false
  let skillManager: SkillManager | undefined

  return {
    attachManager(manager: SkillManager) {
      if (managerFinished) return
      skillManager = manager
      sync = subscribeToolSkillSync({
        stampPath,
        onDidChange: onDidChangeCurrentTools,
        readSnapshot: readCurrentToolSkills,
        upsert: async skill => {
          const path = await manager.reconcileManagedToolSkill(skill)
          await recordCliToolSkill(skill.toolId, skill.installId, path ? { name: skill.name, path } : null)
        },
        remove: toolId => manager.removeManagedToolSkill(toolId),
        listManagedIds: () => manager.listManagedToolSkillIds(),
        sweepStray: () => manager.sweepStrayToolSkills(isLegacySkillOfThisToolStore),
        staleToolIds: () => manager.listStaleToolSkills(),
      })
      managerFinished = true
      finishManagerStartup()
    },
    async prepareInBackground() {
      await prepareCliTools()
      // Skills follow once the App Manager exists; the idle queue does not wait for it.
      void managerStartup.then(async () => {
        let revision = getPreparedCurrentToolsRevision()
        // No tool store was prepared: only skills left from an earlier store need a pass.
        // Without them nothing is written, and the first tool's change starts the sync.
        if (revision === undefined && skillManager && skillManager.listManagedToolSkillIds().length > 0) {
          revision = (await readCurrentToolSkills())?.revision
        }
        return sync?.afterPrepare(revision)
      }).catch((error: unknown) => console.warn('[CliToolSkills] Skill sync after preparing not started', { error }))
    },
    dispose() {
      managerFinished = true
      finishManagerStartup()
      const disposed = sync?.dispose()
      sync = undefined
      return disposed
    },
  }
}

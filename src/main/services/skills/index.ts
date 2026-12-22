export {
  classifySkillSource, validateSkillName, skillFilePath,
  skillSearchRoots, relocatedSkillFile, canonicalSkillPath, skillFileId, skillDirectoryName, skillSourceIdentity, sameSkillSource,
} from './paths'
export { discoverPersonalSkills, inspectSkill, readSkillMetadata, readToolSkillMetadata, parseSkillMetadata } from './discovery'
export { readSkillHeader } from './header'
export type { DiscoveredSkill, SkillMetadata } from './discovery'
export async function scanClaudePluginSkills(home: string) {
  const scanner = await import('./claude-plugins')
  return scanner.scanClaudePluginSkills(home)
}
export { claudePluginSnapshotRoot } from './claude-plugin-snapshot'
export {
  HALO_SKILL_MARK, insideAsar, readSkillPackage, writeSkillPackage, writeSkillContent, moveSkillFiles,
  readMarkedSkillPackage, writeMarkedSkillPackage,
  skillRevision, skillPackageDigest, skillPackageFromBytes, withoutIncidentalFiles, assertSkillRevision, skillRemovalPath, prepareSkillPackage, prepareSkillRemoval,
} from './files'
export type { SkillPackage } from './files'
export { readSkillPreference, writeSkillPreference, removeSkillPreference } from './preferences'
export type { SkillPreference } from './preferences'

/**
 * cli-tools — installed command-line tools, each with launchers at a fixed
 * path and a skill naming them. Public surface
 * only; see DESIGN.md.
 */

export { CliToolStore } from './store'
export { COMMAND_NAME_PATTERN, EXTERNAL_VERSION, commandOnPath, toolBlock } from './state'
export { GUIDE_MAX_BYTES } from './skills'
export {
  applyCatalogRevocations,
  applyCatalogStatus,
  batchCurrentToolChanges,
  buildToolViews,
  catalogSignatureMode,
  getCliToolsOverview,
  importUserPackage,
  peekOrganizationTools,
  recordCliToolSkill,
  previewUserPackage,
  reconfirmExternalProgram,
  registerExternalProgram,
  removeCliTool,
  removeCliToolVersion,
  setCliToolCurrent,
  setCliToolDisabled,
  initCliTools,
  installCatalogBundle,
  realignCatalogBundle,
  isCliToolSnapshotPrepared,
  isCliToolUsable,
  prepareCliTools,
  prepareForCatalogInstall,
  getPreparedCurrentToolsRevision,
  onDidChangeCurrentTools,
  onDidChangePreparation,
  peekCliToolPreparation,
  peekCliToolState,
  readCurrentToolSkills,
  readCliToolGuide,
  readCliToolState,
  recordCliDeliveryFailure,
} from './host'
export type { CliToolsHostOptions, OrganizationTool, UserPackagePreview } from './host'
export { BUNDLE_MAX_BYTES, BUNDLE_SCHEMA, skillPackageSha256 } from './contract/bundle'
export type { BundleReference } from './contract/bundle'
export { signedBundleBytes, TRUSTED_KEYS_FILE, NATIVE_TRUSTED_KEYS_FILE } from './contract/signature'
export type { TrustMode } from './contract/signature'
export type {
  CliDeliveryFailure,
  CliToolInstallRecord,
  CliToolRecord,
  CliToolSource,
  CliToolState,
  CliToolVersionRecord,
  CliExternalRecord,
} from './state'
export type { CliToolStoreOptions } from './store'
export type { CatalogToolStatus } from './catalog-status'
export type { RegisterExternalOptions } from './externals'
export type { PackagePreview, ImportOptions, ImportResult } from './importer'
export type { CliToolSkillSummary } from './skills'
export { cliSkillName } from './skills'
export type { CliSkillSource, CliToolSkill } from './skills'
export { CliToolError, isCliToolError } from './contract/errors'
export { validateCredentialBinding } from './launchers/credentials'
export type { CliCredentialBinding } from './launchers/credentials'
export type { CliSupportFilesConfig } from './support-files'
export type { CliToolErrorCode } from './contract/errors'
export { CLI_MANIFEST_SCHEMA, parseCliManifest } from './contract/manifest'
export type { CliManifest } from './contract/manifest'
export { computePayloadIntegrity } from './contract/payload'
export { DEFAULT_ARCHIVE_LIMITS } from './contract/archive'
export type { ArchiveLimits } from './contract/archive'

/** Registry service for discovering, browsing, installing, and publishing apps. */

export {
  initRegistryService,
  shutdownRegistryService,
  onSyncStatusChanged,
  onUpgradeAvailable,
  refreshIndex,
  queryStore,
  listApps,
  getAppDetail,
  getAppDocument,
  installFromStore,
  installRequiredSkills,
  findSkillListing,
  checkUpdates,
  applyUpgrade,
  previewUpgrade,
  getRegistries,
  addRegistry,
  removeRegistry,
  toggleRegistry,
  updateRegistryAdapterConfig,
  getRegistryById,
  getPrimaryRegistry,
} from './registry.service'

export { checkNow as checkUpgradesNow, startUpgradeScheduler, stopUpgradeScheduler } from './upgrade.service'

export { publish, collectFiles, inspectSkillDeps, getPublishPreview, findAppByPublishSlug } from './publish'
export { pack as packDhpkg, unpack as unpackDhpkg } from './dhpkg'
export { packSkill } from './skill-pkg'
export { getStoreCapabilities } from './backend/capabilities'
export { getCategoryTaxonomy, invalidateServerTaxonomyCache } from './backend/taxonomy'
export { getDiscoverLayout, invalidateDiscoverLayoutCache } from './backend/discover'
export { getDiscoverPage } from './discover-page'
export { fetchMyPublications, unpublishApp } from './backend/publications'
export { CliCatalogError, fetchCliCatalog, installCliTool } from './backend/cli-catalog'
export { requestCliCatalogSync, startCliCatalogSync, stopCliCatalogSync, syncCliCatalogNow } from './backend/cli-catalog-sync'
export type { CliCatalogTrigger } from './backend/cli-catalog-sync'
export { ensureStoreIdentity, getStoreIdentity, getStoreSignInStatus } from './backend/identity'
export { fetchCollections } from './backend/collections'
export { flushPendingInstallOrders } from './backend/install-orders'

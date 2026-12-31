import type { InstalledApp } from '../manager'
import { verifiedAppName } from '../../services/analytics/reporting-names'

export function usageApp(app: InstalledApp) {
  return { key: app.id, name: app.spec.name, localOnly: !verifiedAppName(app) }
}

export function runUsageName(app?: InstalledApp | null) {
  return { appName: app?.spec.name, appNameLocalOnly: !verifiedAppName(app) }
}

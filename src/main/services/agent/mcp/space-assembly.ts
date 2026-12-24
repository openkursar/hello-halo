import type { ProjectMcpConfig } from '../project-mcp'
import { getAppManager } from '../../app-bridge'
import { normalizeMcpName } from './tool-name'

const builtinNames = new Set(['canvas', 'web-search', 'capabilities'])
const normalizeName = (name: string) => normalizeMcpName(name).toLowerCase()
export function prepareProjectMcp(spaceId: string, input: ProjectMcpConfig['servers'], hasRegisteredToolset: (id: string) => boolean): ProjectMcpConfig | undefined {
  const manager = getAppManager()
  if (!manager) {
    console.warn(`[Agent][ProjectMcp] Installed servers unavailable: workspace=${spaceId}`)
    return
  }
  const installed = manager.listEffectiveMcpApps(spaceId)
  const reserved = new Set(installed.map(app => normalizeName(app.specId)))
  const entries = Object.entries(input)
  const available = entries.filter(([name]) => {
    const key = normalizeName(name)
    return !key.startsWith('halo-') && !builtinNames.has(key) && !hasRegisteredToolset(key) && !reserved.has(key)
  })
  if (available.length !== entries.length) {
    console.warn(`[Agent][ProjectMcp] Skipped ${entries.length - available.length} reserved server name(s): workspace=${spaceId}`)
  }
  if (!available.length) return
  return { servers: Object.fromEntries(available), installed }
}

export function addProjectMcpServers(record: Record<string, unknown>, project: ProjectMcpConfig): Set<string> {
  const mounted = new Set<string>()
  const used = new Set(Object.keys(record).map(normalizeName))
  for (const [name, server] of Object.entries(project.servers)) {
    const key = normalizeName(name)
    if (used.has(key)) {
      console.warn('[Agent][ProjectMcp] Skipped a server name already used by a mounted capability')
      continue
    }
    record[name] = server
    used.add(key)
    mounted.add(name)
  }
  return mounted
}

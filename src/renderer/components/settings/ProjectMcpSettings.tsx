import { useState } from 'react'
import { api } from '../../api'
import { useTranslation } from '../../i18n'
import { useAppStore } from '../../stores/app.store'
import type { HaloConfig } from '../../types'
import { Switch } from '../ui/Switch'

export function ProjectMcpSettings() {
  const { t } = useTranslation()
  const enabled = useAppStore(state => state.config?.agent?.includeProjectMcp === true)
  const setConfig = useAppStore(state => state.setConfig)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)

  async function setEnabled(checked: boolean) {
    setBusy(true)
    setFailed(false)
    try {
      const result = await api.setConfig({ agent: { includeProjectMcp: checked } })
      if (!result.success || !result.data) throw new Error('Project MCP preference was not saved')
      setConfig(result.data as HaloConfig)
    } catch {
      console.warn('[ClaudeCodeCompatibility] Could not save the project MCP preference')
      setFailed(true)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-2 py-3 first:pt-0 last:pb-0">
      <div className="flex items-start justify-between gap-4">
        <div className="space-y-1">
          <h3 className="text-sm font-medium">{t('MCP servers')}</h3>
          <p className="text-xs text-muted-foreground">{t('New local Halo SDK conversations use the project’s .mcp.json. This can connect to external servers or run local commands.')}</p>
        </div>
        <Switch ariaLabel={t('MCP servers')} size="sm" checked={enabled} disabled={busy} onCheckedChange={setEnabled} />
      </div>
      {failed && <p role="alert" className="text-xs text-destructive">{t('Could not save this setting. Please try again.')}</p>}
    </div>
  )
}

/**
 * Installing or updating a command-line tool from the store, the same way in
 * the store tab and in the capability library: no confirmation (the earlier
 * version stays installed and can be chosen again), and the result belongs to
 * the row that was clicked.
 */

import { useCallback, useState } from 'react'
import { api } from '../api'
import { useTranslation } from '../i18n'
import { cliCatalogErrorText } from '../services/cli-tools-labels'
import { sameDeviceCheck, useCliToolsStore } from '../stores/cli-tools.store'
import type { CliCatalogTool } from '../../shared/store/store-types'

export interface CliToolInstallResult {
  id: string
  ok: boolean
  text: string
}

export function useCliToolActivity(id: string) {
  const write = useCliToolsStore(state => state.writes.get(id))
  const step = useCliToolsStore(state => state.overview?.preparation?.pending[id] ?? state.catalogPreparation?.pending[id])
  return { busy: !!write || !!step, step: step ?? (write === 'install' ? 'installing' as const : undefined) }
}

export function useCliToolInstall(id: string, onInstalled?: (tool: CliCatalogTool) => void) {
  const { t } = useTranslation()
  const activity = useCliToolActivity(id)
  const beginWrite = useCliToolsStore(state => state.beginWrite)
  const endWrite = useCliToolsStore(state => state.endWrite)
  const [result, setResult] = useState<CliToolInstallResult | null>(null)

  const install = useCallback(async (tool: { id: string; name: string }, version: string): Promise<boolean> => {
    if (!beginWrite(tool.id, 'install')) return false
    setResult(null)
    const sameDevice = sameDeviceCheck()
    try {
      const res = await api.storeInstallCliTool({ id: tool.id, version })
      if (!sameDevice()) return false
      if (res.success && res.data) {
        setResult({ id: tool.id, ok: true, text: t('{{name}} {{version}} installed.', { name: tool.name, version }) })
        onInstalled?.(res.data)
        return true
      }
      setResult({ id: tool.id, ok: false, text: cliCatalogErrorText(t, res.code) })
    } catch (error) {
      console.warn('[CliToolInstall] Install request failed', error)
      if (sameDevice()) setResult({ id: tool.id, ok: false, text: cliCatalogErrorText(t, 'UNEXPECTED') })
    } finally {
      endWrite(tool.id)
    }
    return false
  }, [beginWrite, endWrite, onInstalled, t])

  return { ...activity, result: result?.id === id ? result : null, install }
}

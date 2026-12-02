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
import { sameDeviceCheck } from '../stores/cli-tools.store'
import type { CliCatalogTool } from '../../shared/store/store-types'

export interface CliToolInstallResult {
  id: string
  ok: boolean
  text: string
}

export function useCliToolInstall(onInstalled?: (tool: CliCatalogTool) => void) {
  const { t } = useTranslation()
  const [busyId, setBusyId] = useState<string | null>(null)
  const [result, setResult] = useState<CliToolInstallResult | null>(null)

  const install = useCallback(async (tool: { id: string; name: string }, version: string): Promise<boolean> => {
    setBusyId(tool.id)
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
      setBusyId(null)
    }
    return false
  }, [onInstalled, t])

  return { busyId, result, install }
}

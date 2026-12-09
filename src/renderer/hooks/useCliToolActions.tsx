/**
 * What a command-line tool's card and its detail can do to it: turn it on or
 * off, choose or delete a version, re-confirm a changed program, remove it.
 * Each action answers the new overview, which the shared store takes. A
 * refusal is said where the action was taken; a removal asks first.
 */

import { useState } from 'react'
import { api } from '../api'
import { useTranslation } from '../i18n'
import { sameDeviceCheck, useCliToolsStore } from '../stores/cli-tools.store'
import { useNotificationStore } from '../stores/notification.store'
import { cliToolsErrorText } from '../services/cli-tools-labels'
import { useConfirmDialog } from './useConfirmDialog'
import type { RpcResponse } from '../../shared/rpc/define'
import type { CliToolsOverview, CliToolsResult, CliToolVersionView, CliToolView } from '../../shared/types/cli-tools'

type Answer = Promise<RpcResponse<CliToolsResult<CliToolsOverview>>>

export function useCliToolActions(tool: CliToolView) {
  const { t } = useTranslation()
  const setOverview = useCliToolsStore(state => state.setOverview)
  const showToast = useNotificationStore(state => state.show)
  const { showConfirm, DialogComponent } = useConfirmDialog()
  const busy = useCliToolsStore(state => state.writes.get(tool.id) === 'change')
  const beginWrite = useCliToolsStore(state => state.beginWrite)
  const endWrite = useCliToolsStore(state => state.endWrite)
  const [error, setError] = useState<string | null>(null)

  async function run(action: () => Answer, done?: string): Promise<boolean> {
    if (!beginWrite(tool.id, 'change')) return false
    setError(null)
    const sameDevice = sameDeviceCheck()
    try {
      const res = await action()
      if (!sameDevice()) return false
      const result: CliToolsResult<CliToolsOverview> = res.success && res.data
        ? res.data
        : { ok: false, code: 'UNEXPECTED', message: res.error ?? '' }
      if (!result.ok) {
        setError(cliToolsErrorText(t, result.code, result.message))
        return false
      }
      setOverview(result.data)
      if (done) showToast({ title: done, variant: 'success', duration: 4000 })
      return true
    } catch (failure) {
      console.warn('[CliToolActions] Action failed', { id: tool.id, reason: failure instanceof Error ? failure.message : String(failure) })
      if (sameDevice()) setError(cliToolsErrorText(t, 'UNEXPECTED', ''))
      return false
    } finally {
      endWrite(tool.id)
    }
  }

  return {
    busy,
    error,
    clearError: () => setError(null),
    DialogComponent,
    toggle: () => run(() => api.cliToolsSetDisabled({ id: tool.id, disabled: !tool.disabled })),
    setCurrent: (version: string) => run(() => api.cliToolsSetCurrent({ id: tool.id, version })),
    reconfirm: () => run(() => api.cliToolsReconfirmExternal({ id: tool.id }), t('Program re-confirmed.')),
    removeVersion: async (version: CliToolVersionView) => {
      const external = version.source === 'external'
      const confirmed = await showConfirm({
        title: external ? t('Remove this program from {{name}}?', { name: tool.name }) : t('Delete version {{version}}?', { version: version.version }),
        message: external ? t('Only the registration is removed. The program file on your computer is not deleted.') : undefined,
        confirmLabel: external ? t('Remove') : t('Delete'),
        cancelLabel: t('Cancel'),
        variant: 'danger',
      })
      return confirmed && run(() => api.cliToolsRemoveVersion({ id: tool.id, version: version.version }), t('Version removed.'))
    },
    removeTool: async () => {
      const confirmed = await showConfirm({
        title: t('Remove {{name}}?', { name: tool.name }),
        message: tool.versions.some(version => version.source === 'external')
          ? t('All its versions will be removed. A program you added from this computer is not deleted.')
          : t('All its versions will be removed.'),
        confirmLabel: t('Remove'),
        cancelLabel: t('Cancel'),
        variant: 'danger',
      })
      return confirmed && run(() => api.cliToolsRemoveTool({ id: tool.id }), t('{{name}} removed.', { name: tool.name }))
    },
  }
}

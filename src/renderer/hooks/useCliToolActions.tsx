/**
 * The card and detail manage the whole tool, never individual versions.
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
import type { CliToolsOverview, CliToolsResult, CliToolView } from '../../shared/types/cli-tools'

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

  async function run(action: () => Answer, done?: string, onRefusal?: (code: string) => string): Promise<boolean> {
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
        setError(onRefusal?.(result.code) ?? cliToolsErrorText(t, result.code, result.message))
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
    DialogComponent,
    toggle: () => run(() => api.cliToolsSetDisabled({ id: tool.id, disabled: !tool.disabled })),
    reconfirm: () => run(() => api.cliToolsReconfirmExternal({ id: tool.id }), t('Program re-confirmed.')),
    restorePreset: async () => {
      const plan = tool.presetRestore
      if (!plan) return false
      const sameDevice = sameDeviceCheck()
      const confirmed = await showConfirm({
        title: t('Restore built-in version?'),
        message: t('Halo will remove all your imported copies of {{name}} ({{total}} in total, including v{{current}}) and use built-in v{{version}} and its skill. Your original files and the on/off setting stay unchanged.', {
          name: tool.name, total: plan.imports, current: tool.current, version: plan.version,
        }),
        confirmLabel: t('Remove and restore'), cancelLabel: t('Cancel'), variant: 'danger', confirmOnEnter: false,
      })
      if (!confirmed || !sameDevice()) return false
      return run(() => api.cliToolsRestorePreset({ id: tool.id, snapshot: plan.snapshot }), t('Built-in version restored.'), code => {
        void useCliToolsStore.getState().load(true)
        if (code === 'VERSION_CONFLICT') return t('This tool changed. Check the latest details before trying again.')
        if (code === 'UNEXPECTED') return t('Could not confirm the restore. Check the current version and try again.')
        return t('Halo could not verify the built-in version. Your imports were kept. Check your Halo installation and try again.')
      })
    },
    removeTool: async () => {
      const confirmed = await showConfirm({
        title: t('Remove {{name}}?', { name: tool.name }),
        message: tool.versions.length === 1 && tool.versions[0].source === 'external'
          ? t('Only the registration is removed. The program file on your computer is not deleted.')
          : t('This removes the tool and its skill from Halo. Files you added from your computer are not deleted.'),
        confirmLabel: t('Remove'),
        cancelLabel: t('Cancel'),
        variant: 'danger',
      })
      return confirmed && run(() => api.cliToolsRemoveTool({ id: tool.id }), t('{{name}} removed.', { name: tool.name }))
    },
  }
}

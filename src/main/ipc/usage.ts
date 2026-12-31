import { basename } from 'node:path'
import { usageRpc } from '../../shared/rpc/contracts/usage.contract'
import { clearUsage, planUsageExport, writeUsageExport, usageReadHandlers } from '../controllers/usage.controller'
import { showSaveDialog } from '../foundation/file-dialog'
import { registerRpcHandlers } from './rpc'

export function registerUsageHandlers() {
  const requests = new Map<string, AbortController>()
  registerRpcHandlers(usageRpc, {
    ...usageReadHandlers,
    async usageExportCsv(query, id) {
      if (typeof id !== 'string' || !/^[\w-]{1,64}$/.test(id) || requests.has(id) || requests.size >= 2) throw new Error('USAGE_EXPORT_BUSY')
      const controller = new AbortController()
      requests.set(id, controller)
      let fileName = ''
      try {
        const plan = await planUsageExport(query)
        fileName = plan.fileName
        if (controller.signal.aborted) return { saved: false, fileName }
        const selected = await showSaveDialog({ defaultPath: fileName, filters: [{ name: 'CSV', extensions: ['csv'] }] })
        if (selected.canceled || !selected.filePath || controller.signal.aborted) return { saved: false, fileName }
        await writeUsageExport(plan, controller.signal, selected.filePath, async () => {})
        return { saved: true, fileName: basename(selected.filePath) }
      } catch (error) {
        if (controller.signal.aborted) return { saved: false, fileName }
        throw error
      } finally { requests.delete(id) }
    },
    usageCancelExport: id => { requests.get(id)?.abort() },
    usageClear: clearUsage,
  }, 'Usage')
}

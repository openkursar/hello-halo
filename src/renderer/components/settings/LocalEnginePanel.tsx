import { useState } from 'react'
import { Loader2, Search } from 'lucide-react'
import type { LocalEngineInstallation } from '../../../shared/types/engine'
import { api } from '../../api'
import { useTranslation } from '../../i18n'
import { RuntimeButton, runtimeInputClass } from './external-runtime/ui'

interface Props {
  id: string
  selected?: LocalEngineInstallation
  available?: boolean
  onConnected: () => Promise<unknown>
}

export function LocalEnginePanel({ id, selected, available, onConnected }: Props) {
  const { t } = useTranslation()
  const [paths, setPaths] = useState<string[]>([])
  const [path, setPath] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [refreshFailed, setRefreshFailed] = useState(false)

  async function run(executable?: string) {
    if (busy) return
    setBusy(true)
    setMessage('')
    setRefreshFailed(false)
    let saved = false
    try {
      if (!executable) {
        const response = await api.scanLocalEngine()
        if (!response.success || !response.data) throw new Error()
        setPaths(response.data)
        if (!response.data.length) setMessage(t('No Pi installations found. Enter the full path to the executable.'))
        return
      }
      const response = await api.connectLocalEngine(executable)
      if (!response.success) {
        setMessage(response.code === 'persist'
          ? t('Could not save Pi connection. Check that the Halo configuration file is writable and try again.')
          : t('Could not connect Pi. Check the executable path and try again.'))
        return
      }
      setPath('')
      setPaths([])
      saved = true
      await onConnected()
    } catch {
      if (saved) setRefreshFailed(true)
      setMessage(saved
        ? t('Pi connection was saved. Reopen settings to refresh its status.')
        : executable ? t('Could not connect Pi. Check the executable path and try again.') : t('Could not scan for installations. Try again.'))
    } finally {
      setBusy(false)
    }
  }

  return <div id={id} className="mx-3 space-y-3 border-t border-border py-3 text-xs">
    {selected && <div className="space-y-1">
      <p className="break-all text-muted-foreground">Pi {selected.version} · {selected.selectedPath}</p>
      {available === false && !refreshFailed && <p role="alert" className="text-halo-warning">{t('This installation changed or moved. Reconnect it to use Pi.')}</p>}
    </div>}
    <RuntimeButton primary disabled={busy} onClick={() => void run()}>
      {busy ? <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" /> : <Search aria-hidden="true" className="h-4 w-4" />}
      {t('Scan for installations')}
    </RuntimeButton>
    {paths.map(file => <div key={file} className="flex flex-col gap-2 sm:flex-row sm:items-center">
      <span className="min-w-0 flex-1 break-all">{file}</span>
      <RuntimeButton disabled={busy} onClick={() => void run(file)}>{t('Connect')}</RuntimeButton>
    </div>)}
    <details>
      <summary className="cursor-pointer text-muted-foreground">{t('Enter path manually')}</summary>
      <div className="mt-2 flex flex-col gap-2 sm:flex-row">
        <input className={runtimeInputClass} aria-label={t('Pi executable path')} placeholder={t('Pi executable path')}
          value={path} disabled={busy} onChange={event => setPath(event.target.value)} />
        <RuntimeButton disabled={busy || !path.trim()} onClick={() => void run(path.trim())}>{t('Connect')}</RuntimeButton>
      </div>
    </details>
    {message && <p role="status">{message}</p>}
  </div>
}

import { useEffect, useRef, useState } from 'react'
import { LoaderCircle, Monitor, Plus, Trash2, Wifi, WifiOff } from 'lucide-react'
import type { DeviceDirectory, DirectoryDevice } from '../../shared/remote-device-directory'
import { getDeviceDirectory, manageEnrollment, requestSelection } from '../api/device-directory.api'
import { useTranslation } from '../i18n'

type Prompt = 'pairing' | DirectoryDevice

export function DeviceManagerPage() {
  const { t } = useTranslation()
  const official = !!document.querySelector('meta[name="halo-binding"]')
  const [directory, setDirectory] = useState<DeviceDirectory | null>()
  const [revision, setRevision] = useState(0)
  const [prompt, setPrompt] = useState<Prompt | null>(null)
  const [posting, setPosting] = useState(false)
  const [reconciling, setReconciling] = useState(false)
  const busy = posting || reconciling
  const generation = useRef(0)
  const [switching, setSwitching] = useState<string>()
  const [error, setError] = useState('')
  const watch = useRef<{ id: string; retries: number }>()
  const pending = useRef(false)
  const refresh = () => setRevision(n => n + 1)

  useEffect(() => {
    if (prompt || posting) return
    const started = generation.current
    let active = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const resume = () => { if (!document.hidden && !pending.current) refresh() }
    void getDeviceDirectory().then(result => {
      if (!active || pending.current || started !== generation.current) return
      setDirectory(result)
      if (result) setReconciling(false)
      // A paired desktop still needs to claim its token and bring up the tunnel.
      const target = watch.current
      if (target && (target.retries-- <= 0 || result?.devices.some(d => d.id === target.id && d.online))) {
        watch.current = undefined
      }
      timer = setTimeout(resume, watch.current ? 3000 : 15000)
    })
    document.addEventListener('visibilitychange', resume)
    return () => {
      active = false
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', resume)
    }
  }, [revision, prompt, posting])

  function show(next: Prompt | null) {
    setError('')
    setPrompt(next)
  }

  async function act(action: 'select' | 'unbind' | 'pairing', device?: DirectoryDevice, code = '') {
    if (pending.current || reconciling) return
    pending.current = true
    generation.current++
    setPosting(true)
    setSwitching(action === 'select' ? device?.id : undefined)
    setError('')
    try {
      const result = !official && device ? await requestSelection(device.id) : await manageEnrollment(action,
        device ? { deviceId: device.id, bindingId: device.bindingId ?? '' } : { code })
      if (!result.ok) {
        if (result.error === 'invalid_code') return setError(t('Invalid or expired pairing code'))
        if (result.error === 'capacity') return setError(t('The service is at capacity. Please contact your administrator.'))
        if (result.error === 'rejected') return setError(t('Could not confirm the change. Check the device list before trying again.'))
        throw new Error('Operation not confirmed')
      }
      if (action === 'select') {
        if (official) window.location.replace(new URL(`./?selection=${crypto.randomUUID()}#connect`, document.baseURI).href)
        else window.location.reload()
        return
      }
      watch.current = result.deviceId ? { id: result.deviceId, retries: 10 } : undefined
      show(null)
    } catch {
      if (action === 'select') setReconciling(true)
      setError(t('Could not confirm the change. Check the device list before trying again.'))
    } finally {
      pending.current = false
      setPosting(false)
      refresh() // Restart polling even when React batches both posting updates.
      setSwitching(undefined)
    }
  }

  return <div className="mx-auto flex h-full w-full max-w-[520px] flex-col bg-background text-foreground">
    <header className="shrink-0 px-6 pb-3 pt-[max(16px,env(safe-area-inset-top))]">
      <h1 className="text-2xl font-semibold">{t('My Devices')}</h1>
      <p className="mt-1 text-sm text-muted-foreground">{t('Pick a device to connect')}</p>
    </header>
    <main className="min-h-0 flex-1 overflow-y-auto px-4 pb-4">
      {!prompt && error && <p role="alert" className="p-2 text-sm text-destructive">
        {error} {reconciling && directory && <button className="text-primary" onClick={refresh}>{t('Refresh')}</button>}
      </p>}
      {directory === undefined ? <div role="status" className="flex justify-center py-16 text-muted-foreground">
        <LoaderCircle className="animate-spin" aria-label={t('Loading...')} />
      </div> : directory === null ? <div role="alert" className="py-16 text-center text-sm text-muted-foreground">
        {t('Could not load devices')} <button className="text-primary" onClick={refresh}>{t('Refresh')}</button>
      </div> : directory.devices.length === 0 ? <div className="flex flex-col items-center px-6 py-16 text-center text-muted-foreground">
        <Monitor size={40} strokeWidth={1.5} />
        <p className="mt-3 font-medium text-foreground">{t('No devices yet')}</p>
        {official && <p className="mt-1 max-w-[260px] text-sm">{t('Pair from the Halo client on another computer to add one')}</p>}
      </div> : <ul className="space-y-3">{directory.devices.map(device => {
        const current = device.id === directory.currentDeviceId
        const detailed = official && device.hostname && device.productName
        return <li key={device.id} className={`relative flex items-center gap-4 rounded-xl border border-border bg-card p-4 transition-opacity max-[421px]:gap-2 max-[421px]:px-3 max-[421px]:py-3.5 max-[341px]:gap-1.5 max-[341px]:px-2.5 ${!device.online || switching === device.id ? 'opacity-60' : ''}`}>
          <button className="flex min-w-0 flex-1 items-center gap-[inherit] text-left after:absolute after:inset-0 disabled:cursor-default" disabled={busy || !device.online} onClick={() => act('select', device)}>
            <span className="grid size-12 shrink-0 place-items-center rounded-full bg-primary/10 text-primary max-[421px]:size-10 max-[341px]:size-8">
              <Monitor className="size-6 max-[421px]:size-5" />
            </span>
            <span className="min-w-0 flex-1">
              <span className="flex items-center gap-2 font-medium max-[421px]:gap-1.5 max-[421px]:text-[15px]">
                <span className="truncate">{detailed ? device.hostname : device.name}</span>
                {current && <span className="shrink-0 text-xs font-normal text-primary">{t('Current')}</span>}
              </span>
              {detailed && <span className="mt-0.5 flex text-sm text-muted-foreground max-[421px]:text-[13px]">
                <span className="truncate">{device.productName}</span>
                {device.suffix && <span className="max-w-full shrink-0 whitespace-pre-wrap break-all">{device.suffix}</span>}
              </span>}
            </span>
            <span className={`flex shrink-0 items-center gap-1.5 text-xs max-[421px]:gap-1 max-[341px]:gap-0.5 ${device.online ? 'text-halo-success' : 'text-muted-foreground'}`}>
              {switching === device.id ? <LoaderCircle size={16} className="animate-spin" /> : device.online ? <><Wifi size={16} />{t('Online')}</> : <><WifiOff size={16} />{t('Offline')}</>}
            </span>
          </button>
          {official && device.bindingId && <button className="relative -m-1 grid size-8 shrink-0 place-items-center rounded-lg text-muted-foreground hover:text-destructive active:bg-destructive/10 max-[421px]:-m-2 max-[421px]:size-11 max-[341px]:ml-[-6px]" disabled={busy} aria-label={`${t('Remove')} ${device.name}`} onClick={() => show(device)}><Trash2 size={16} /></button>}
        </li>
      })}</ul>}
    </main>
    {official && <footer className="shrink-0 px-4 pb-[max(16px,env(safe-area-inset-bottom))]">
      <button id="add-device" disabled={busy} onClick={() => show('pairing')} className="flex w-full items-center justify-center gap-2 rounded-xl bg-primary p-3.5 text-[15px] font-medium text-primary-foreground transition-transform active:scale-[.98]">
        <Plus size={20} />{t('Add Device')}
      </button>
    </footer>}
    {prompt && <DeviceDialog prompt={prompt} busy={busy} error={error} close={() => show(null)}
      submit={code => prompt === 'pairing' ? act('pairing', undefined, code) : act('unbind', prompt)} />}
  </div>
}

function DeviceDialog({ prompt, busy, error, close, submit }: {
  prompt: Prompt; busy: boolean; error: string; close: () => void; submit: (code: string) => void
}) {
  const { t } = useTranslation()
  const dialog = useRef<HTMLDialogElement>(null)
  const [code, setCode] = useState('')
  useEffect(() => {
    const el = dialog.current!
    el.showModal()
    return () => el.close()
  }, [])
  const pairing = prompt === 'pairing'
  const valid = !pairing || code.length === 6
  return <dialog ref={dialog} aria-labelledby="device-dialog-title" onCancel={event => { event.preventDefault(); if (!busy) close() }}
    className="m-auto w-[calc(100%-48px)] max-w-sm rounded-2xl border border-border bg-card p-6 text-foreground shadow-xl backdrop:bg-background/80 backdrop:backdrop-blur-sm">
    <form onSubmit={event => { event.preventDefault(); if (valid && !busy) submit(code) }}>
      {pairing ? <>
        <h2 id="device-dialog-title" className="font-semibold">{t('Add Device')}</h2>
        <p className="mt-1 text-sm text-muted-foreground">{t("Enter the pairing code shown on that computer's Halo client")}</p>
        <input id="pair-code" inputMode="numeric" autoComplete="one-time-code" placeholder="••••••" aria-label={t('Pairing code')} disabled={busy}
          className="mt-4 w-full rounded-xl border border-border bg-background px-4 py-3 text-center text-2xl tracking-[.5em] outline-none focus:border-primary max-[341px]:tracking-[.3em]"
          value={code} onChange={event => setCode(event.target.value.replace(/\D/g, '').slice(0, 6))} />
      </> : <>
        <div className="flex items-start gap-3">
          <span className="grid size-10 shrink-0 place-items-center rounded-full bg-destructive/10 text-destructive"><Trash2 size={20} /></span>
          <div className="min-w-0">
            <h2 id="device-dialog-title" className="font-semibold">{t('Remove this device?')}</h2>
            <p className="mt-1 break-all font-mono text-sm text-muted-foreground">{prompt.name}</p>
          </div>
        </div>
        <p className="mt-1 text-sm text-muted-foreground">{t('You will need a new pairing code to connect it again.')}</p>
      </>}
      {error && <p role="alert" className="mt-2 text-sm text-destructive">{error}</p>}
      <div className="mt-6 flex gap-3 text-sm font-medium">
        <button type="button" disabled={busy} onClick={close} className="flex-1 rounded-xl border border-border p-2.5 active:scale-[.98]">{t('Cancel')}</button>
        <button disabled={!valid || busy} className={`flex flex-1 items-center justify-center gap-2 rounded-xl p-2.5 active:scale-[.98] disabled:opacity-50 ${pairing ? 'bg-primary text-primary-foreground' : 'bg-destructive text-destructive-foreground'}`}>
          {busy && <LoaderCircle size={16} className="animate-spin" />}{pairing ? t('Pair') : t('Remove')}
        </button>
      </div>
    </form>
  </dialog>
}

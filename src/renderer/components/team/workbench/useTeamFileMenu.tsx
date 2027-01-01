import { useEffect, useRef, useState, type MouseEvent } from 'react'
import { createPortal } from 'react-dom'
import { AppWindow, FolderOpen } from 'lucide-react'
import type { TeamFileReference, TeamFileRequest } from '../../../../shared/apps/team-types'
import type { ArtifactEntry } from '../TeamArtifacts'
import { api } from '../../../api'
import { detectFileMention } from '../../references'
import { useTranslation } from '../../../i18n'
import { useNotificationStore } from '../../../stores/notification.store'

interface FileMenu {
  target: TeamFileReference
  identity: string
  canChoose: boolean
  x: number
  y: number
}

export function useTeamFileMenu(teamId: string, epochId: string | null, member?: string) {
  const { t } = useTranslation()
  const [menu, setMenu] = useState<FileMenu>()
  const pending = useRef<AbortController>()
  const panel = useRef<HTMLDivElement>(null)
  useEffect(() => () => pending.current?.abort(), [teamId, epochId, member])

  async function request(input: TeamFileRequest) {
    try {
      const response = await api.teamLocalFile(input)
      if (response.success) return response.data
    } catch {
      console.warn('[TeamFile] desktop request failed', { teamId, epochId, action: input.action })
    }
  }

  function failure(missing: boolean) {
    useNotificationStore.getState().show({ id: 'team-file', variant: 'error', duration: 6000,
      title: missing ? t('This file may have been moved or deleted.') : t('Could not open the file. Please try again.') })
  }

  async function show(event: MouseEvent, ref: string, appId = member) {
    if (!appId || !epochId || api.isRemoteMode() || window.getSelection()?.toString()) return
    event.preventDefault()
    event.stopPropagation()
    // Bare words may be exact output names, but do not warrant probing a workspace.
    const source = !member ? 'output' : /[./\\:]/.test(ref) || detectFileMention(ref) ? 'reply' : 'published-reply'
    const target: TeamFileReference = { teamId, epochId, appId, ref, source }
    const { clientX: x, clientY: y } = event
    pending.current?.abort()
    const controller = new AbortController()
    pending.current = controller
    const { signal } = controller
    const close = () => controller.abort()
    signal.addEventListener('abort', () => setMenu(undefined), { once: true })
    window.addEventListener('mousedown', e => { if (!panel.current?.contains(e.target as Node)) close() }, { signal })
    window.addEventListener('wheel', close, { signal, passive: true })
    window.addEventListener('blur', close, { signal })
    window.addEventListener('keydown', e => {
      if (e.key !== 'Escape' || e.isComposing || e.defaultPrevented) return
      e.preventDefault()
      e.stopPropagation()
      close()
    }, { signal, capture: true })
    const result = await request({ ...target, action: 'inspect' })
    if (signal.aborted) return
    if (result && typeof result === 'object') setMenu({ target, ...result, x, y })
    else {
      close()
      if (result !== 'unavailable') failure(result === 'missing')
    }
  }

  async function run(action: 'reveal' | 'choose') {
    if (!menu) return
    pending.current?.abort()
    const result = await request({ ...menu.target, action, identity: menu.identity })
    if (result !== 'done') failure(result === 'missing')
  }

  function reply(event: MouseEvent) {
    if (!(event.target instanceof Element)) return
    const code = event.target.closest('[data-message-content] code')
    if (!code || code.closest('pre, a, button')) return
    const text = code.textContent?.trim()
    if (text && !/\p{C}|:\/\//u.test(text)) void show(event, text)
  }

  const button = 'flex w-full items-center gap-2 rounded px-2 py-1.5 text-sm text-foreground hover:bg-secondary/60'
  function output(event: MouseEvent, entry: ArtifactEntry) {
    if (entry.epochId === epochId && entry.appId) void show(event, entry.ref, entry.appId)
  }

  return { output, reply, menu: menu && createPortal(
    <div ref={panel} data-team-file-menu className="fixed z-[60] w-52 rounded-md border border-border bg-popover p-1 shadow-lg"
      style={{ left: Math.max(4, Math.min(menu.x, innerWidth - 216)), top: Math.max(4, Math.min(menu.y, innerHeight - (menu.canChoose ? 88 : 54))) }}>
      <button className={button} onClick={() => void run('reveal')}><FolderOpen size={15} />{t('Show in folder')}</button>
      {menu.canChoose && <button className={button} onClick={() => void run('choose')}><AppWindow size={15} />{t('Open with…')}</button>}
    </div>, document.body) }
}

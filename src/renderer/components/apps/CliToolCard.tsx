/**
 * One command-line tool on the capability library's wall, drawn like the
 * skill and MCP cards beside it: what it is and whether it runs, a quick
 * on/off and, for a tool the user brought, delete. Everything else is in its
 * detail, one click away.
 */

import { useEffect, useRef, useState } from 'react'
import { Loader2, MoreHorizontal, Power, PowerOff, Trash2 } from 'lucide-react'
import { useTranslation } from '../../i18n'
import { useCliToolActions } from '../../hooks/useCliToolActions'
import { useCliToolInstall } from '../../hooks/useCliToolInstall'
import { useCliToolsStore } from '../../stores/cli-tools.store'
import {
  isBuiltInTool, PROBLEM_TONE_CLASS, toolDescription, toolProblem, toolSourceLabel, toolVersionLabel,
} from '../../services/cli-tools-labels'
import { CliToolIcon } from './CliToolIcon'
import { PreparationBadge } from '../cli-tools/CliToolPreparation'
import type { CliToolPreparationStep, CliToolView } from '../../../shared/types/cli-tools'

interface CliToolCardProps {
  tool: CliToolView
  /** A version delivered for this tool could not be installed. */
  deliveryFailed: boolean
  onOpen: () => void
}

export function CliToolCard({ tool, deliveryFailed, onOpen }: CliToolCardProps) {
  const { t } = useTranslation()
  const actions = useCliToolActions(tool)
  const load = useCliToolsStore(state => state.load)
  const step = useCliToolsStore(state => state.preparing?.[tool.id] ?? null)
  const preparing = useCliToolsStore(state => state.preparing !== null)
  const { busyId, result, install } = useCliToolInstall()
  const [menu, setMenu] = useState(false)
  const menuRef = useRef<HTMLDivElement>(null)
  const menuTrigger = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (!menu) return
    function close(event: MouseEvent) { if (!menuRef.current?.contains(event.target as Node)) setMenu(false) }
    function escape(event: KeyboardEvent) {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      setMenu(false)
      menuTrigger.current?.focus()
    }
    document.addEventListener('mousedown', close)
    document.addEventListener('keydown', escape)
    return () => { document.removeEventListener('mousedown', close); document.removeEventListener('keydown', escape) }
  }, [menu])

  const problem = toolProblem(t, tool)
  const description = toolDescription(tool)
  const version = toolVersionLabel(tool)
  const updating = busyId === tool.id
  const busy = actions.busy || busyId !== null || preparing
  const failure = actions.error ?? (result && !result.ok ? result.text : null)
  const iconButton = 'rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground disabled:opacity-40'
  const update = async (target: string) => {
    if (await install({ id: tool.id, name: tool.name }, target)) await load()
  }

  return <div role="button" tabIndex={0} onClick={onOpen} data-testid={`cli-tool-${tool.id}`}
    onKeyDown={event => { if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); onOpen() } }}
    className="group relative flex min-w-0 cursor-pointer flex-col rounded-lg border border-border-soft bg-card p-4 text-left transition-all hover:border-border hover:shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">
    <div className="flex items-start gap-2.5">
      <CliToolIcon />
      <div className="min-w-0 flex-1">
        <h3 className="truncate text-sm font-semibold leading-tight text-foreground" title={tool.id}>{tool.name}</h3>
        {tool.commands.length > 0 && <p className="mt-0.5 truncate font-mono text-xs text-muted-foreground">{tool.commands.join(' · ')}</p>}
      </div>
      <div className="flex shrink-0 items-center gap-0.5 opacity-100 transition-opacity sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100"
        onClick={event => event.stopPropagation()}>
        <button type="button" title={tool.disabled ? t('Enable') : t('Disable')} aria-label={tool.disabled ? t('Enable') : t('Disable')}
          disabled={busy || tool.current === null} onClick={() => void actions.toggle()} className={iconButton}>
          {actions.busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : tool.disabled ? <Power className="h-3.5 w-3.5" /> : <PowerOff className="h-3.5 w-3.5" />}
        </button>
        {!isBuiltInTool(tool) && <div ref={menuRef} className="relative">
          <button ref={menuTrigger} type="button" aria-label={t('More')} title={t('More')} aria-expanded={menu} disabled={busy} onClick={() => setMenu(value => !value)} className={iconButton}>
            <MoreHorizontal className="h-3.5 w-3.5" />
          </button>
          {menu && <div className="absolute right-0 top-full z-20 mt-1 min-w-[160px] rounded-lg border border-border bg-popover py-1 shadow-lg">
            <button type="button" className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-halo-error hover:bg-secondary"
              onClick={() => { setMenu(false); void actions.removeTool() }}>
              <Trash2 className="h-3.5 w-3.5" />{t('Delete')}
            </button>
          </div>}
        </div>}
      </div>
    </div>
    {description && <p className="mt-2.5 line-clamp-2 text-xs text-muted-foreground">{description}</p>}
    {failure && <p role="alert" className="mt-2 text-xs text-halo-error">{failure}</p>}
    {result?.ok && <p role="status" className="mt-2 text-xs text-halo-success">{result.text}</p>}
    <div className="mt-auto flex min-w-0 items-center gap-1.5 pt-2.5 text-[11px] text-muted-foreground">
      <span className="truncate">{toolSourceLabel(t, tool)}</span>
      {tool.disabled && <span className="shrink-0 rounded bg-secondary px-1.5 py-0.5">{t('Disabled')}</span>}
      {step
        ? <PreparationBadge step={step} />
        : problem
        ? <span className={`shrink-0 ${PROBLEM_TONE_CLASS[problem.tone]}`}>{problem.text}</span>
        : deliveryFailed && <span className="shrink-0 text-halo-warning">{t('Needs attention')}</span>}
      <span className="ml-auto flex shrink-0 items-center gap-1.5">
        {version && <span className="font-mono">v{version}</span>}
        {tool.catalogUpdate && !tool.revoked && (
          <button type="button" disabled={busy} onClick={event => { event.stopPropagation(); void update(tool.catalogUpdate!) }}
            className="inline-flex items-center gap-1 rounded-full border border-halo-success/30 bg-halo-success/10 px-1.5 py-0.5 text-halo-success hover:bg-halo-success/20 disabled:opacity-60">
            {updating && <Loader2 className="h-3 w-3 animate-spin" />}{t('Update to v{{version}}', { version: tool.catalogUpdate })}
          </button>
        )}
      </span>
    </div>
    <div onClick={event => event.stopPropagation()}>{actions.DialogComponent}</div>
  </div>
}

/** A bundled tool being installed for the first time: nothing to open or change until it is listed. */
export function CliToolPendingCard({ id, name, step }: { id: string; name: string; step: CliToolPreparationStep }) {
  return <div data-testid={`cli-tool-${id}`} className="flex min-w-0 flex-col rounded-lg border border-border-soft bg-card p-4">
    <div className="flex items-start gap-2.5">
      <CliToolIcon />
      <h3 className="min-w-0 flex-1 truncate text-sm font-semibold leading-tight text-foreground" title={name === id ? undefined : id}>{name}</h3>
    </div>
    <div className="mt-auto flex items-center pt-2.5 text-[11px]">
      <PreparationBadge step={step} />
    </div>
  </div>
}

/**
 * One command-line tool behind its card, laid out like a skill's detail: the
 * commands the AI is given, the guide it reads, and what only a developer
 * needs — the versions they brought and the tool's technical facts. The guide
 * is read when the detail opens, not with the wall.
 */

import { useEffect, useRef, useState } from 'react'
import { AlertTriangle, Loader2, Power, PowerOff, Terminal, Trash2 } from 'lucide-react'
import { api } from '../../api'
import { useTranslation } from '../../i18n'
import { PreparationBadge, ToolReadRetry } from './CliToolPreparation'
import { useCliToolPreparationUpdates } from '../../hooks/useCliToolPreparationUpdates'
import { useCliToolActions } from '../../hooks/useCliToolActions'
import { useCliToolInstall } from '../../hooks/useCliToolInstall'
import { useCliToolsStore } from '../../stores/cli-tools.store'
import {
  authLabel, cliToolsErrorText, isBuiltInTool, offersVersionChoice, PROBLEM_TONE_CLASS, sideEffectsLabel, sourceLabel,
  toolProblem, toolSourceLabel, toolVersionLabel,
} from '../../services/cli-tools-labels'
import { MarkdownRenderer } from '../chat/MarkdownRenderer'
import { Disclosure } from '../ui/Disclosure'
import type { CliDeliveryFailureView, CliToolGuide, CliToolView } from '../../../shared/types/cli-tools'

type GuideState = { status: 'loading' } | { status: 'ready'; data: CliToolGuide } | { status: 'failed' }

export function CliToolDetail({ toolId }: { toolId: string }) {
  useCliToolPreparationUpdates(false)
  const tool = useCliToolsStore(state => state.overview?.tools.find(item => item.id === toolId))
  const failures = useCliToolsStore(state => state.overview?.deliveryFailures)
  const arriving = useCliToolsStore(state => state.overview?.preparation?.pending[toolId])
  const arrivingName = useCliToolsStore(state => state.overview?.preparation?.names?.[toolId] ?? toolId)
  if (!tool) return arriving ? (
    <div className="min-w-0 space-y-2 px-4 py-4 sm:px-10 sm:py-6" data-testid={`cli-tool-detail-${toolId}`}>
      <h2 className="break-all text-lg font-semibold" title={toolId}>{arrivingName}</h2>
      <PreparationBadge step={arriving} />
      <ToolReadRetry />
    </div>
  ) : null
  return <ToolDetail key={tool.id} tool={tool} failures={(failures ?? []).filter(failure => failure.id === tool.id)} />
}

function ToolDetail({ tool, failures }: { tool: CliToolView; failures: CliDeliveryFailureView[] }) {
  const { t } = useTranslation()
  const actions = useCliToolActions(tool)
  const load = useCliToolsStore(state => state.load)
  const { busy, step, result, install } = useCliToolInstall(tool.id)
  const [guide, setGuide] = useState<GuideState>({ status: 'loading' })
  const [guideRevision, setGuideRevision] = useState(0)
  const headerSentinel = useRef<HTMLDivElement>(null)
  const [pinned, setPinned] = useState(false)

  useEffect(() => {
    let cancelled = false
    setGuide({ status: 'loading' })
    const failed = (reason: unknown) => {
      console.warn('[CliToolDetail] Guide could not be read', { id: tool.id, reason })
      if (!cancelled) setGuide({ status: 'failed' })
    }
    api.cliToolsGuide({ id: tool.id }).then(res => {
      if (cancelled) return
      if (res.success && res.data?.ok) setGuide({ status: 'ready', data: res.data.data })
      else failed(res.success ? res.data?.ok === false && res.data.code : res.error)
    }, failed)
    return () => { cancelled = true }
  }, [tool.id, tool.current, guideRevision])
  useEffect(() => {
    if (!headerSentinel.current || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(([entry]) => setPinned(!entry.isIntersecting))
    observer.observe(headerSentinel.current)
    return () => observer.disconnect()
  }, [])

  const problem = toolProblem(t, tool)
  const version = toolVersionLabel(tool)
  const current = tool.versions.find(v => v.current)
  const failure = actions.error ?? (result && !result.ok ? result.text : null)
  const changed = current?.external?.changed
  const buttonClass = 'inline-flex items-center gap-1.5 rounded-md border border-border-soft bg-background px-3 py-1.5 text-xs font-medium transition-colors hover:border-border hover:bg-secondary disabled:opacity-40'
  const heading = 'text-xs font-semibold uppercase tracking-wide text-muted-foreground'
  const update = async (target: string) => {
    if (await install({ id: tool.id, name: tool.name }, target)) await load()
  }

  return <div className="min-w-0 flex-1 space-y-5 px-4 py-4 sm:px-10 sm:py-6" data-testid={`cli-tool-detail-${tool.id}`}>
    <div ref={headerSentinel} aria-hidden="true" className="!mt-0 h-px" />
    <div className={`sticky top-0 z-20 -mx-4 flex flex-col items-start justify-between gap-3 border-b bg-background px-4 py-3 sm:-mx-10 sm:flex-row sm:px-10 ${pinned ? 'border-border-faint' : 'border-transparent'}`}>
      <div className="w-full min-w-0 sm:w-auto sm:flex-1">
        <div className="flex min-w-0 items-center gap-2">
          <h2 className="break-words text-base font-semibold text-foreground" title={tool.id}>{tool.name}</h2>
          {tool.disabled && <span className="shrink-0 rounded-full bg-secondary px-2 py-0.5 text-[11px] text-muted-foreground">{t('Disabled')}</span>}
        </div>
        <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span>{toolSourceLabel(t, tool)}</span>
          {version && <span>v{version}</span>}
          {problem && <span className={PROBLEM_TONE_CLASS[problem.tone]}>{problem.text}</span>}
          {step ? <PreparationBadge step={step} /> : tool.catalogUpdate && !tool.revoked && (
            <button type="button" disabled={busy} onClick={() => void update(tool.catalogUpdate!)}
              className="inline-flex items-center gap-1 rounded-full border border-halo-success/30 bg-halo-success/10 px-2 py-0.5 text-[11px] font-medium text-halo-success hover:bg-halo-success/20 disabled:opacity-60">
              {t('Update to v{{version}}', { version: tool.catalogUpdate })}
            </button>
          )}
        </div>
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-1.5">
        <button type="button" disabled={busy || tool.current === null} onClick={() => void actions.toggle()} className={buttonClass}>
          {actions.busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : tool.disabled ? <Power className="h-3.5 w-3.5" /> : <PowerOff className="h-3.5 w-3.5" />}
          {tool.disabled ? t('Enable') : t('Disable')}
        </button>
      </div>
    </div>

    <ToolReadRetry />
    {failure && <div role="alert" className="rounded-lg border border-halo-error/30 bg-halo-error/5 px-3 py-2.5 text-xs text-halo-error">{failure}</div>}
    {result?.ok && <p role="status" className="text-xs text-halo-success">{result.text}</p>}
    {tool.status === 'revoked' && <p className="text-sm text-halo-error">{t('Revoked by your administrator. It can no longer be run.')}</p>}
    {tool.status === 'delisted' && <p className="text-sm text-halo-error">{t('No longer offered by the store. It can no longer be run.')}</p>}
    {changed && (
      <div role="alert" className="flex flex-wrap items-start gap-2 rounded-lg border border-halo-warning/30 bg-halo-warning/5 px-3 py-2.5 text-xs text-halo-warning">
        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" />
        <span className="min-w-0 flex-1">{changed === 'missing'
          ? t('The program file is missing. It will not be run until you re-confirm.')
          : t('The program changed after you added it. It will not be run until you re-confirm.')}</span>
        <button type="button" disabled={busy} onClick={() => void actions.reconfirm()} className="shrink-0 rounded-md border border-current px-2 py-0.5 font-medium disabled:opacity-50">{t('Re-confirm')}</button>
      </div>
    )}
    {failures.map(f => (
      <p key={f.version} role="status" className="text-xs text-halo-warning">
        {tool.versions.some(v => v.version === f.version)
          ? t('Update failed for {{version}}. The installed copy is unchanged: {{reason}}', { version: f.version, reason: cliToolsErrorText(t, f.code, '') })
          : t('Version {{version}} from your administrator was not installed: {{reason}}', { version: f.version, reason: cliToolsErrorText(t, f.code, '') })}
      </p>
    ))}

    {tool.commands.length > 0 && <div className="space-y-2">
      <h3 className={`flex items-center gap-1.5 ${heading}`}><Terminal className="h-3.5 w-3.5" />{t('Commands')}</h3>
      <div className="space-y-1 rounded-lg bg-secondary p-3 font-mono text-xs text-foreground">{tool.commands.map(command => <div key={command}>{command}</div>)}</div>
      <p className="text-xs text-muted-foreground">{t('The AI runs these commands directly when a task needs them.')}</p>
    </div>}

    {tool.description && <div className="space-y-2">
      <h3 className={heading}>{t('Description')}</h3>
      <p className="text-sm leading-relaxed text-foreground">{tool.description}</p>
    </div>}

    <div className="space-y-2">
      <h3 className={heading}>{t('Usage guide')}</h3>
      {tool.skill && <p className="text-sm leading-relaxed text-foreground">{tool.skill.description}</p>}
      {guide.status === 'loading' && <p role="status" className="flex items-center gap-2 py-2 text-xs text-muted-foreground"><Loader2 className="h-3.5 w-3.5 animate-spin" />{t('Loading…')}</p>}
      {guide.status === 'failed' && <p role="alert" className="text-xs text-muted-foreground">{t('Could not read the usage guide.')} <button type="button" onClick={() => setGuideRevision(value => value + 1)} className="text-primary">{t('Retry')}</button></p>}
      {guide.status === 'ready' && (guide.data.guide
        ? <>
          <div className="overflow-x-auto rounded-lg border border-border-soft bg-secondary/40 p-4 text-sm"><MarkdownRenderer content={guide.data.guide} mode="static" /></div>
          {guide.data.truncated && <p className="text-xs text-muted-foreground">{t('Only the beginning of a long guide is shown.')}</p>}
        </>
        : <p className="text-xs text-muted-foreground">{t('The AI learns this tool\'s commands from the tool\'s own help.')}</p>)}
    </div>

    {offersVersionChoice(tool) && <div className="space-y-2">
      <h3 className={heading}>{t('Versions')}</h3>
      {tool.status === 'delisted' && <p className="text-xs text-muted-foreground">{t('Switch to a version from another source to keep using it.')}</p>}
      <ul className="divide-y divide-border-soft rounded-lg border border-border-soft">
        {tool.versions.map(v => (
          <li key={v.version} className="flex flex-wrap items-center gap-x-2 gap-y-1 px-3 py-2 text-xs">
            <span className="font-mono">{v.source === 'external' ? t('Program on this computer') : v.version}</span>
            {v.source !== 'external' && <span className="text-muted-foreground">{sourceLabel(t, v.source)}</span>}
            {v.current && <span className="rounded bg-secondary px-1.5 text-[11px]">{t('Current')}</span>}
            {v.withdrawn && <span className="rounded bg-halo-warning/10 px-1.5 text-[11px] text-halo-warning" title={t('The store no longer offers this version. It still works; consider updating.')}>{t('Withdrawn')}</span>}
            <span className="ml-auto flex gap-3">
              {!v.current && !v.external?.changed && (
                <button type="button" disabled={busy} onClick={() => void actions.setCurrent(v.version)} className="text-primary hover:underline disabled:opacity-50">{t('Set as current')}</button>
              )}
              {v.removable && (
                <button type="button" disabled={busy} onClick={() => void actions.removeVersion(v)} className="text-halo-error hover:underline disabled:opacity-50">
                  {v.source === 'external' ? t('Remove') : t('Delete')}
                </button>
              )}
            </span>
            {v.external && (
              <div className="w-full text-[11px] text-muted-foreground">
                <p className="break-all font-mono">{v.external.path}{v.external.interpreter === 'halo-node' ? ` · ${t('runs on Halo\'s Node.js')}` : ''}</p>
                <p>{t('Not managed by Halo; its dependencies may be updated outside Halo.')}</p>
              </div>
            )}
          </li>
        ))}
      </ul>
    </div>}

    <Disclosure title={t('Technical details')} contentClassName="mt-2">
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-xs">
        <dt className="text-muted-foreground">{t('Tool ID')}</dt><dd className="min-w-0 break-all font-mono">{tool.id}</dd>
        <dt className="text-muted-foreground">{t('Side effects')}</dt><dd>{sideEffectsLabel(t, current?.sideEffects) ?? t('Not declared')}</dd>
        <dt className="text-muted-foreground">{t('Sign-in')}</dt><dd>{authLabel(t, current?.auth) ?? t('Not declared')}</dd>
      </dl>
    </Disclosure>

    {!isBuiltInTool(tool) && <div className="border-t border-border-soft pt-3">
      <button type="button" disabled={busy} onClick={() => void actions.removeTool()}
        className="inline-flex items-center gap-1.5 rounded-lg border border-halo-error/30 px-3 py-1.5 text-sm text-halo-error transition-colors hover:bg-halo-error/5 disabled:opacity-40">
        <Trash2 className="h-4 w-4" />{t('Delete')}
      </button>
    </div>}
    {actions.DialogComponent}
  </div>
}

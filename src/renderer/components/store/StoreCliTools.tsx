/**
 * Command-line tools — the store tab listing the tools an administrator has
 * approved, with what is installed here.
 *
 * Nothing is downloaded until the user installs a version from this page; the
 * main process verifies the package against the catalog before it can run.
 * A revoked tool offers no action.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { Loader2, AlertCircle, SquareTerminal } from 'lucide-react'
import { api } from '../../api'
import type { CliCatalogTool, CliCatalogVersion } from '../../../shared/store/store-types'
import type { CliToolPreparationStep } from '../../../shared/types/cli-tools'
import {
  PreparationBadge, PreparationNotice, preparingTools, useCliToolsChangedReload, useRetryWhilePreparing,
} from '../apps/CliToolPreparation'
import { useAppsPageStore } from '../../stores/apps-page.store'
import { useTranslation } from '../../i18n'
import { useCliToolInstall, type CliToolInstallResult } from '../../hooks/useCliToolInstall'
import { authLabel, cliCatalogErrorText, formatSize, sideEffectsLabel } from '../../services/cli-tools-labels'
import { StoreNotice } from './StoreNotice'

/** The version an install would bring: the catalog's latest when it runs here, else the newest that does. */
function installTarget(tool: CliCatalogTool): CliCatalogVersion | null {
  const latest = tool.versions.find(v => v.version === tool.latest)
  if (latest?.supported) return latest
  return tool.versions.find(v => v.supported) ?? null
}

function matchesQuery(tool: CliCatalogTool, query: string): boolean {
  const q = query.trim().toLowerCase()
  if (!q) return true
  if (tool.displayName.toLowerCase().includes(q) || tool.id.toLowerCase().includes(q)) return true
  return tool.versions.some(version => version.commands.some(command => command.toLowerCase().includes(q)))
}

export function StoreCliTools({ reloadKey = 0 }: { reloadKey?: number }) {
  const { t } = useTranslation()
  const searchQuery = useAppsPageStore(s => s.storeSearchQuery)
  const [tools, setTools] = useState<CliCatalogTool[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [preparing, setPreparing] = useState<Record<string, CliToolPreparationStep> | null>(null)
  const [failedReloads, setFailedReloads] = useState(0)
  const latestLoad = useRef(0)

  // A quiet reload keeps the current list on screen, also when it fails; only the latest request's answer is shown.
  const load = useCallback(async (quiet = false) => {
    const request = ++latestLoad.current
    if (!quiet) setLoading(true)
    const fail = (message: string) => {
      if (quiet) {
        setFailedReloads(n => n + 1)
        return
      }
      setError(message)
      setTools(null)
      setPreparing(null)
    }
    try {
      const res = await api.storeGetCliCatalog()
      if (request !== latestLoad.current) return
      if (res.success) {
        setTools(res.data?.tools ?? [])
        setPreparing(preparingTools(res.data?.preparation))
        setError(null)
        setFailedReloads(0)
      } else {
        fail(cliCatalogErrorText(t, res.code))
      }
    } catch (err) {
      if (request !== latestLoad.current) return
      console.warn('[StoreCliTools] Could not read the command-line tool list', err)
      fail(cliCatalogErrorText(t, 'UNEXPECTED'))
    } finally {
      if (request === latestLoad.current) setLoading(false)
    }
  }, [t])

  const onInstalled = useCallback((updated: CliCatalogTool) => {
    setTools(prev => prev?.map(item => (item.id === updated.id ? updated : item)) ?? prev)
  }, [])
  const { busyId, result, install } = useCliToolInstall(onInstalled)

  const reload = useCallback(() => load(true), [load])
  useCliToolsChangedReload(reload)
  useRetryWhilePreparing(failedReloads, preparing !== null, reload)

  useEffect(() => {
    void load()
  }, [load, reloadKey])

  const shownTools = tools?.filter(tool => matchesQuery(tool, searchQuery)) ?? []

  return (
    <div className="w-full px-6 sm:px-10 pt-4 pb-6">
      {loading ? (
        <div className="flex justify-center py-16">
          <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />
        </div>
      ) : error ? (
        <StoreNotice
          icon={<AlertCircle className="w-6 h-6 text-destructive" />}
          title={t('Failed to load command-line tools')}
          desc={error}
          action={
            <button
              onClick={() => void load()}
              className="px-3 py-1.5 text-sm bg-primary text-primary-foreground rounded-lg hover:bg-primary/90 transition-colors"
            >
              {t('Retry')}
            </button>
          }
        />
      ) : (
        <section>
          <p className="text-xs text-muted-foreground mb-3">
            {t('Approved by your administrator. Install the ones you need; the AI can run them right away.')}
          </p>
          {preparing && <PreparationNotice className="mb-3" />}
          {!tools || tools.length === 0 ? (
            <div className="rounded-[10px] border border-border-soft bg-card py-12 text-center text-[13px] text-muted-foreground">
              {t('No command-line tools are available yet')}
            </div>
          ) : shownTools.length === 0 ? (
            <div className="rounded-[10px] border border-border-soft bg-card py-12 text-center text-[13px] text-muted-foreground">
              {t('No matching command-line tools')}
            </div>
          ) : (
            <ul className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
              {shownTools.map(tool => (
                <CliToolRow
                  key={tool.id}
                  tool={tool}
                  busy={busyId === tool.id}
                  disabled={busyId !== null}
                  result={result?.id === tool.id ? result : null}
                  step={preparing?.[tool.id] ?? null}
                  onInstall={version => void install({ id: tool.id, name: tool.displayName }, version)}
                />
              ))}
            </ul>
          )}
        </section>
      )}
    </div>
  )
}

interface CliToolRowProps {
  tool: CliCatalogTool
  busy: boolean
  disabled: boolean
  result: CliToolInstallResult | null
  step: CliToolPreparationStep | null
  onInstall: (version: string) => void
}

function CliToolRow({ tool, busy, disabled, result, step, onInstall }: CliToolRowProps) {
  const { t } = useTranslation()
  const target = installTarget(tool)
  const current = tool.installed?.current ?? null
  const shown = target ?? tool.versions[0]
  const facts = [
    sideEffectsLabel(t, shown.sideEffects),
    authLabel(t, shown.auth),
    shown.size > 0 ? formatSize(shown.size) : null,
  ].filter((fact): fact is string => fact !== null)

  // An up-to-date tool needs no action; its badge already says it is installed.
  const action: React.ReactNode = !step && !tool.revoked && target && current !== target.version ? (
    <button
      onClick={() => onInstall(target.version)}
      disabled={disabled}
      className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-primary text-primary-foreground rounded-lg hover:bg-primary/90 transition-colors disabled:opacity-60"
    >
      {busy && <Loader2 className="w-3 h-3 animate-spin" />}
      {current ? t('Update to {{version}}', { version: target.version }) : t('Install')}
    </button>
  ) : null

  return (
    <li className="flex flex-col gap-2.5 p-4 rounded-[10px] border border-border-soft bg-card">
      <div className="flex items-start gap-3">
        <div className="w-10 h-10 flex-shrink-0 rounded-lg bg-secondary flex items-center justify-center">
          <SquareTerminal className="w-5 h-5 text-muted-foreground" />
        </div>
        <div className="flex-1 min-w-0">
          <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 min-w-0">
            <span className="text-sm font-semibold text-foreground break-words min-w-0" title={tool.id}>{tool.displayName}</span>
            {step ? (
              <PreparationBadge step={step} />
            ) : tool.revoked ? (
              <span className="flex-shrink-0 px-1.5 py-px rounded text-[10.5px] leading-4 bg-destructive/10 text-destructive">
                {t('Revoked')}
              </span>
            ) : current ? (
              <span className="flex-shrink-0 px-1.5 py-px rounded text-[10.5px] leading-4 bg-halo-success/10 text-halo-success">
                {t('Installed {{version}}', { version: current })}
              </span>
            ) : null}
          </div>
          {facts.length > 0 && <p className="text-xs text-muted-foreground mt-[3px]">{facts.join(' · ')}</p>}
        </div>
        <span className="flex-shrink-0 text-[11px] text-muted-foreground/70">v{shown.version}</span>
      </div>
      {shown.commands.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {shown.commands.map(command => (
            <code key={command} className="px-1.5 py-px rounded bg-secondary text-[11px] text-foreground">
              {command}
            </code>
          ))}
        </div>
      )}
      {tool.revoked ? (
        <p className="text-xs text-destructive">{t('Revoked by your administrator. It can no longer be run.')}</p>
      ) : !target ? (
        <p className="text-xs text-halo-warning">{t('Not available for this device')}</p>
      ) : null}
      {result && (
        <p role={result.ok ? 'status' : 'alert'} className={`text-xs ${result.ok ? 'text-halo-success' : 'text-halo-error'}`}>{result.text}</p>
      )}
      {action && <div className="flex justify-end mt-auto">{action}</div>}
    </li>
  )
}

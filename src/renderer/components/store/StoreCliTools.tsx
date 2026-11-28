/**
 * Command-line tools — the store tab listing the tools an administrator has
 * approved, with what is installed here.
 *
 * Nothing is downloaded until the user installs a version from this page; the
 * main process verifies the package against the catalog before it can run.
 * A revoked tool offers no action.
 */

import { useCallback, useEffect, useState } from 'react'
import { Loader2, AlertCircle, SquareTerminal } from 'lucide-react'
import { api } from '../../api'
import type { CliCatalogTool, CliCatalogVersion } from '../../../shared/store/store-types'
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

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const res = await api.storeGetCliCatalog()
      if (res.success) {
        setTools(res.data?.tools ?? [])
        setError(null)
      } else {
        setError(cliCatalogErrorText(t, res.code))
        setTools(null)
      }
    } catch (err) {
      console.warn('[StoreCliTools] Could not read the command-line tool list', err)
      setError(cliCatalogErrorText(t, 'UNEXPECTED'))
      setTools(null)
    } finally {
      setLoading(false)
    }
  }, [t])

  const onInstalled = useCallback((updated: CliCatalogTool) => {
    setTools(prev => prev?.map(item => (item.id === updated.id ? updated : item)) ?? prev)
  }, [])
  const { busyId, result, install } = useCliToolInstall(onInstalled)

  useEffect(() => {
    void load()
  }, [load, reloadKey])

  const shownTools = tools?.filter(tool => matchesQuery(tool, searchQuery)) ?? []

  return (
    <div className="max-w-[880px] w-full px-6 sm:px-10 pt-4 pb-6">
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
              onClick={load}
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
          {!tools || tools.length === 0 ? (
            <div className="rounded-[10px] border border-border-soft bg-card py-12 text-center text-[13px] text-muted-foreground">
              {t('No command-line tools are available yet')}
            </div>
          ) : shownTools.length === 0 ? (
            <div className="rounded-[10px] border border-border-soft bg-card py-12 text-center text-[13px] text-muted-foreground">
              {t('No matching command-line tools')}
            </div>
          ) : (
            <ul className="flex flex-col gap-2">
              {shownTools.map(tool => (
                <CliToolRow
                  key={tool.id}
                  tool={tool}
                  busy={busyId === tool.id}
                  disabled={busyId !== null}
                  result={result?.id === tool.id ? result : null}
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
  onInstall: (version: string) => void
}

function CliToolRow({ tool, busy, disabled, result, onInstall }: CliToolRowProps) {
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
  const action: React.ReactNode = !tool.revoked && target && current !== target.version ? (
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
    <li className="rounded-[10px] border border-border-soft bg-card px-3 sm:px-4 py-3">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
        <div className="flex min-w-0 gap-3">
          <div className="w-8 h-8 flex-shrink-0 rounded-lg bg-secondary flex items-center justify-center">
            <SquareTerminal className="w-4 h-4 text-muted-foreground" />
          </div>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="font-medium text-sm text-foreground break-all" title={tool.id}>{tool.displayName}</span>
              <span className="font-mono text-[11px] text-muted-foreground">v{shown.version}</span>
              {tool.revoked && (
                <span className="inline-block px-1.5 py-px rounded text-[10.5px] leading-4 bg-destructive/10 text-destructive">
                  {t('Revoked')}
                </span>
              )}
              {!tool.revoked && current && (
                <span className="inline-block px-1.5 py-px rounded text-[10.5px] leading-4 bg-halo-success/10 text-halo-success">
                  {t('Installed {{version}}', { version: current })}
                </span>
              )}
            </div>
            {shown.commands.length > 0 && (
              <div className="flex flex-wrap gap-1 mt-1.5">
                {shown.commands.map(command => (
                  <code key={command} className="px-1.5 py-px rounded bg-secondary text-[11px] text-foreground">
                    {command}
                  </code>
                ))}
              </div>
            )}
            {facts.length > 0 && (
              <div className="text-xs text-muted-foreground mt-1.5">{facts.join(' · ')}</div>
            )}
            {tool.revoked ? (
              <div className="text-xs text-destructive mt-1.5">
                {t('Revoked by your administrator. It can no longer be run.')}
              </div>
            ) : !target ? (
              <div className="text-xs text-halo-warning mt-1.5">{t('Not available for this device')}</div>
            ) : null}
            {result && (
              <p role={result.ok ? 'status' : 'alert'} className={`text-xs mt-1.5 ${result.ok ? 'text-halo-success' : 'text-halo-error'}`}>{result.text}</p>
            )}
          </div>
        </div>
        {action && <div className="flex flex-shrink-0 justify-end sm:pt-0.5">{action}</div>}
      </div>
    </li>
  )
}

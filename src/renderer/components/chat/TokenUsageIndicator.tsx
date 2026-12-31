import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { MessageUsage } from '../../../shared/types/usage'
import type { TokenUsage } from '../../types'
import { useTranslation } from '../../i18n'
import { formatInteger, formatModelCalls, formatTokens, UNKNOWN_USAGE, usageComponentRows } from '../../lib/usage-format'
import { observeVisibleUsage, usageGeneration } from '../../lib/usage-changes'
import { isElectron } from '../../api/transport'
import { useTokenCostShown } from './token-cost-context'
import { readMessageUsage, type MessageUsageResult } from './message-usage'

interface TokenUsageIndicatorProps {
  tokenUsage?: TokenUsage
  previousCost?: number
  conversationId?: string
  messageId: string
  className?: string
}

function placePopover(anchor: HTMLElement | null, popup?: HTMLElement | null) {
  if (!anchor?.isConnected) return null
  const rect = anchor.getBoundingClientRect()
  const above = rect.top - 16
  const below = window.innerHeight - rect.bottom - 16
  const height = popup?.offsetHeight || 220
  const preferAbove = above >= height || above >= below
  const top = preferAbove ? rect.top - 8 - height : rect.bottom + 8
  return {
    top: Math.max(8, Math.min(top, window.innerHeight - height - 8)),
    left: Math.max(8, Math.min(rect.left, window.innerWidth - (popup?.offsetWidth || 320) - 8)),
  }
}

const ringCircumference = 2 * Math.PI * 5

function measureContext(usage: TokenUsage | undefined) {
  if (!usage || !Number.isFinite(usage.contextWindow) || usage.contextWindow <= 0) return null
  const used = usage.inputTokens + usage.cacheReadTokens + usage.cacheCreationTokens
  if (!Number.isFinite(used) || used <= 0) return null
  return { used, limit: usage.contextWindow, percent: Math.round(100 * used / usage.contextWindow) }
}

function TurnUsage({ usage }: { usage: MessageUsage }) {
  const { t } = useTranslation()
  return <section>
    <div className="flex flex-wrap items-baseline justify-between gap-x-2">
      <h3 className="font-medium">{t('Usage this turn')}</h3>
      {usage.coverage !== 'none' && <dl>
        <dt className="sr-only">{t('Total')}</dt>
        <dd className="whitespace-nowrap">
          <span className="text-base font-semibold tracking-tight">{formatInteger(usage.total)}</span>{' '}
          <span className="text-muted-foreground">{t('tokens', { context: 'usage' })}</span>
        </dd>
      </dl>}
    </div>
    <div className="mt-0.5 flex flex-wrap justify-between gap-x-2 text-[11px] text-muted-foreground">
      <span>{formatModelCalls(usage.attempts, usage.retries)}</span>
      {usage.coverage === 'partial' && <span className="text-halo-warning">{t('Incomplete usage record')}</span>}
      {usage.coverage === 'none' && <span>{t('No token counts recorded')}</span>}
    </div>
    {usage.estimated > 0 && <p className="text-right text-[11px] text-muted-foreground">
      {usage.estimated === usage.total ? t('All usage is estimated') : t('Including {{n}} estimated', { n: formatInteger(usage.estimated) })}
    </p>}
  </section>
}

function usageCount(value: number | null | undefined) {
  return value != null && Number.isFinite(value) ? formatInteger(value) : UNKNOWN_USAGE
}

function UsageDetails({ tokenUsage, previousCost, costShown, record }: { tokenUsage?: TokenUsage; previousCost: number; costShown: boolean; record: MessageUsageResult | undefined }) {
  const { t } = useTranslation()
  const context = measureContext(tokenUsage)
  const cost = tokenUsage ? tokenUsage.totalCostUsd - (tokenUsage.costScope === 'turn' ? 0 : previousCost) : null
  const ledger = record && record !== 'unavailable' ? record : null
  const summary = !ledger && record !== undefined ? tokenUsage : undefined
  const values = (ledger && ledger.coverage !== 'none') || summary ? usageComponentRows(ledger?.components, summary) : []
  const models = ledger?.byModel ?? []
  const extraModels = models.length - 5
  const columns = values.length ? '[@media(max-height:420px)]:w-[592px] [@media(max-height:420px)]:grid-cols-2' : ''
  return <div className={`grid w-80 max-w-[calc(100vw-1rem)] gap-x-4 gap-y-2 rounded-xl border border-border-soft bg-popover p-3 text-xs tabular-nums text-foreground shadow-pop sm:gap-x-6 sm:px-4 ${columns}`}>
    <div className="min-w-0">
      {context ? <section className="mb-2 border-b border-border-faint pb-2.5">
        <div className="flex items-baseline justify-between gap-2">
          <h3 className="font-medium">{t('Context usage')}</h3>
          <span className={`text-base font-semibold ${context.percent >= 95 ? 'text-destructive' : context.percent >= 80 ? 'text-halo-warning' : ''}`}>
            {context.percent || '<1'}%
          </span>
        </div>
        <div className="mt-0.5 flex items-baseline justify-between gap-2">
          <span className="text-[11px] text-muted-foreground">{t('Last recorded input (incl. cache)')}</span>
          <span className="whitespace-nowrap">{formatTokens(context.used)} / {formatTokens(context.limit)}</span>
        </div>
      </section> : (ledger || summary) && <p className="mb-2 text-muted-foreground">{t('Context not recorded for this reply')}</p>}
      {ledger && <TurnUsage usage={ledger} />}
      {record === undefined && <p className="text-muted-foreground">{t('Reading usage…')}</p>}
      {record === 'unavailable' && <p className="text-muted-foreground">{t("Couldn't read usage right now")}</p>}
      {record === null && !summary && <p className="text-muted-foreground">{t('No usage record for this reply')}</p>}
      {summary && <h3 className="font-medium">{t('Saved summary · not a turn total')}</h3>}
    </div>
    <div className="min-w-0 space-y-2 empty:hidden">
      {values.length > 0 && <dl className="space-y-1">
        {values.map(({ label, value, reasoning }) => <Fragment key={label}>
          <div className="flex justify-between gap-3"><dt className="text-muted-foreground">{label}</dt><dd>{usageCount(value)}</dd></div>
          {reasoning != null && <div className="flex justify-between gap-3 pl-3 text-[11px] text-muted-foreground"><dt>{t('Of which reasoning')}</dt><dd>{usageCount(reasoning)}</dd></div>}
        </Fragment>)}
      </dl>}
      {models.length > 1 && <div className="text-[11px] text-muted-foreground">
        <dl>{models.slice(0, 5).map(row => <div className="flex justify-between gap-3" key={row.model}>
          <dt className="min-w-0 truncate" title={row.model}>{row.model}</dt>
          <dd>{usageCount(row.total)}</dd>
        </div>)}</dl>
        {extraModels > 0 && <p>{extraModels === 1 ? t('1 more model') : t('{{n}} more models', { n: formatInteger(extraModels) })}</p>}
      </div>}
      {costShown && cost != null && Number.isFinite(cost) && cost > 0 && <p className="flex justify-between gap-3">
        <span className="text-muted-foreground">{t('Estimated cost')}</span>
        <span>{`$${cost.toFixed(cost < 0.01 ? 4 : 2)}`}</span>
      </p>}
    </div>
  </div>
}

export function TokenUsageIndicator({ tokenUsage, previousCost = 0, conversationId, messageId, className = '' }: TokenUsageIndicatorProps) {
  const { t } = useTranslation()
  const costShown = useTokenCostShown()
  const id = useId()
  const anchor = useRef<HTMLButtonElement>(null)
  const popup = useRef<HTMLDivElement>(null)
  type ReplyRecord = { key: string; generation: number; result: MessageUsageResult }
  const key = JSON.stringify([conversationId, messageId])
  const [tooltipAt, setTooltipAt] = useState<ReturnType<typeof placePopover>>(null)
  const [record, setRecord] = useState<ReplyRecord>()
  const show = tooltipAt != null
  const canRead = !!conversationId && (!isElectron() || typeof window.halo.usageGetMessageUsage === 'function')
  const context = measureContext(tokenUsage)
  const ringFraction = context ? Math.min(1, Math.max(0.04, context.used / context.limit)) : 0
  const ringColor = context && context.percent >= 95 ? 'stroke-destructive' : context && context.percent >= 80 ? 'stroke-halo-warning' : 'stroke-current'

  useEffect(() => {
    if (!show || !canRead || !conversationId) return
    let current = true
    let pending = false
    let dirty = false
    let generation = usageGeneration()
    const load = () => {
      if (generation !== usageGeneration()) {
        generation = usageGeneration()
        setRecord(undefined)
      }
      if (pending) { dirty = true; return }
      const requested = generation
      pending = true
      dirty = false
      void readMessageUsage(conversationId, messageId).then(result => {
        if (!current) return
        pending = false
        if (requested === usageGeneration()) {
          setRecord({ key, generation: requested, result })
        }
        if (dirty) load()
      })
    }
    const unsubscribe = observeVisibleUsage(load)
    load()
    return () => { current = false; unsubscribe(); setRecord(undefined) }
  }, [show, canRead, conversationId, messageId, key])

  useEffect(() => {
    if (!show) return
    let frame = 0
    const follow = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => setTooltipAt(previous => previous ? placePopover(anchor.current, popup.current) : null))
    }
    const dismiss = (event: PointerEvent) => { if (!anchor.current?.contains(event.target as Node)) setTooltipAt(null) }
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.preventDefault(); setTooltipAt(null) } }
    window.addEventListener('scroll', follow, true)
    window.addEventListener('resize', follow)
    document.addEventListener('pointerdown', dismiss)
    document.addEventListener('keydown', escape)
    return () => {
      cancelAnimationFrame(frame)
      window.removeEventListener('scroll', follow, true)
      window.removeEventListener('resize', follow)
      document.removeEventListener('pointerdown', dismiss)
      document.removeEventListener('keydown', escape)
    }
  }, [show])
  const displayedRecord = canRead ? record?.key === key && record.generation === usageGeneration() ? record.result : undefined : null
  useLayoutEffect(() => {
    if (show) setTooltipAt(placePopover(anchor.current, popup.current))
  }, [show, displayedRecord])
  return <>
    <button ref={anchor} type="button" aria-label={t('Usage for this reply')} aria-describedby={show ? id : undefined} aria-expanded={show}
      className={`inline-flex h-6 items-center gap-1 rounded-md px-2 text-xs text-faint-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary ${className}`}
      onPointerEnter={event => { if (event.pointerType === 'mouse') setTooltipAt(placePopover(anchor.current, popup.current)) }}
      onPointerLeave={event => { if (event.pointerType === 'mouse') setTooltipAt(null) }}
      onFocus={event => { if (event.currentTarget.matches(':focus-visible')) setTooltipAt(placePopover(anchor.current, popup.current)) }} onBlur={() => setTooltipAt(null)}
      onClick={event => {
        if (event.detail === 0) setTooltipAt(placePopover(anchor.current, popup.current))
        else setTooltipAt(previous => previous ? null : placePopover(anchor.current, popup.current))
      }}>
      <svg viewBox="0 0 14 14" className="size-3.5 -rotate-90" aria-hidden="true">
        <circle cx="7" cy="7" r="5" fill="none" strokeWidth="2" className={context ? 'stroke-border' : 'stroke-current'} />
        {context && <circle cx="7" cy="7" r="5" fill="none" strokeWidth="2" strokeLinecap="round" className={ringColor} strokeDasharray={`${ringFraction * ringCircumference} ${ringCircumference}`} />}
      </svg>
      {t('Context {{used}}', { used: formatTokens(context?.used) })}
    </button>
    {tooltipAt && createPortal(<div ref={popup} id={id} role="tooltip" className="pointer-events-none fixed z-50" style={tooltipAt}><UsageDetails tokenUsage={tokenUsage} previousCost={previousCost} costShown={costShown} record={displayedRecord} /></div>, document.body)}
  </>
}

import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { TokenUsage } from '../../types'
import { useTranslation } from '../../i18n'
import { formatInteger, formatTokens, usageComponentRows } from '../../lib/usage-format'
import { observeVisibleUsage, retainUsageChanges, usageGeneration } from '../../lib/usage-changes'
import { isElectron } from '../../api/transport'
import { useTokenCostShown } from './token-cost-context'
import { onReplyUsageVisible, readMessageUsage, type MessageUsageResult } from './message-usage'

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
    left: Math.max(8, Math.min(rect.left, window.innerWidth - (popup?.offsetWidth || 272) - 8)),
  }
}

const ringCircumference = 2 * Math.PI * 5

function measureContext(usage: TokenUsage | undefined) {
  if (!usage || !Number.isFinite(usage.contextWindow) || usage.contextWindow <= 0) return null
  const used = usage.inputTokens + usage.cacheReadTokens + usage.cacheCreationTokens
  if (!Number.isFinite(used) || used <= 0) return null
  return { used, limit: usage.contextWindow, percent: Math.round(100 * used / usage.contextWindow) }
}

function UsageDetails({ tokenUsage, previousCost, costShown, record }: { tokenUsage?: TokenUsage; previousCost: number; costShown: boolean; record: MessageUsageResult | undefined }) {
  const { t } = useTranslation()
  const context = measureContext(tokenUsage)
  const cost = tokenUsage ? tokenUsage.totalCostUsd - previousCost : null
  const ledger = record && record !== 'unavailable' ? record : null
  const values = usageComponentRows(ledger?.components, tokenUsage)
  const total = ledger && ledger.coverage !== 'none' ? formatInteger(ledger.total) : null
  return <div className="w-[272px] max-w-[calc(100vw-1rem)] rounded-xl border border-border-soft bg-popover px-4 py-3 text-xs text-foreground shadow-pop [@media(max-height:500px)]:grid [@media(max-height:500px)]:w-[472px] [@media(max-height:500px)]:grid-cols-2 [@media(max-height:500px)]:gap-4">
    <section>
      <h3 className="font-medium">{t('Usage this turn')}</h3>
      {ledger ? <div className="mt-1 flex flex-wrap items-baseline justify-between gap-x-1.5 gap-y-1">
        <div>
          <dl>
            <dt className="sr-only">{t('Total')}</dt>
            <dd className="whitespace-nowrap" title={total ?? t('Not provided by the model service')}>
              <span className="text-[22px] font-semibold leading-8 tracking-tight tabular-nums">{total ?? formatTokens(null)}</span>{' '}
              <span className="text-muted-foreground">{t('tokens', { context: 'usage' })}</span>
            </dd>
          </dl>
          {ledger.estimated > 0 && <p className="text-[11px] text-muted-foreground">
            {ledger.estimated === ledger.total ? t('All usage is estimated') : t('Including {{n}} estimated', { n: formatTokens(ledger.estimated) })}
          </p>}
        </div>
        <p className="text-[11px] text-muted-foreground">{ledger.retries > 0 ? t('{{n}} model calls ({{k}} retries)', { n: formatInteger(ledger.attempts), k: formatInteger(ledger.retries) }) : t('{{n}} model calls', { n: formatInteger(ledger.attempts) })}</p>
      </div> : <p className="mt-1 text-muted-foreground">{record === undefined ? t('Reading usage…') : record === 'unavailable' ? t("Couldn't read usage right now") : tokenUsage ? t('No detailed usage record for this reply; showing a summary only') : t('No usage record for this reply')}</p>}
      {(ledger || tokenUsage) && <dl className="mt-2 space-y-1 tabular-nums">
        {values.map(({ label, value, reasoning }) => <Fragment key={label}>
          <div className="flex justify-between gap-3"><dt className="text-muted-foreground">{label}</dt><dd title={value == null ? t('Not provided by the model service') : formatInteger(value)}>{formatTokens(value)}</dd></div>
          {reasoning != null && <div className="flex justify-between gap-3 pl-3 text-[11px] text-muted-foreground"><dt>{t('Of which reasoning')}</dt><dd title={formatInteger(reasoning)}>{formatTokens(reasoning)}</dd></div>}
        </Fragment>)}
      </dl>}
    </section>
    <div className="min-w-0">
      {ledger && ledger.byModel.length > 1 && <div className="mt-2 text-[11px] text-muted-foreground">
        <dl>{ledger.byModel.slice(0, 5).map(row => <div className="flex justify-between gap-3" key={row.model}><dt className="min-w-0 truncate" title={row.model}>{row.model}</dt><dd className="tabular-nums">{formatTokens(row.total)}</dd></div>)}</dl>
        {ledger.byModel.length > 5 && <p>{t('{{n}} more models', { n: formatInteger(ledger.byModel.length - 5) })}</p>}
      </div>}
      <div className="mt-2 space-y-0.5 text-[11px] text-muted-foreground empty:hidden">
        {ledger?.coverage === 'partial' && <p>{t('Partly not reported')}</p>}
        {costShown && cost != null && Number.isFinite(cost) && cost > 0 && <p>{t('Estimated cost {{cost}}', { cost: `$${cost.toFixed(cost < 0.01 ? 4 : 2)}` })}</p>}
      </div>
      <div className="mt-3 space-y-1.5 border-t border-border-faint pt-2.5">
        {context ? <>
          <div className="flex items-baseline justify-between gap-3"><h3 className="font-medium">{t('Context Window')}</h3><span className="font-medium tabular-nums">{context.percent}%</span></div>
          <div className="h-1 overflow-hidden rounded-full bg-secondary" aria-hidden="true"><div className={`h-full rounded-full ${context.percent >= 95 ? 'bg-destructive' : context.percent >= 80 ? 'bg-halo-warning' : 'bg-primary/60'}`} style={{ width: `${Math.min(context.percent, 100)}%` }} /></div>
          <p className="text-[11px] tabular-nums text-muted-foreground">{t('Used {{used}} / {{limit}}', { used: formatTokens(context.used), limit: formatTokens(context.limit) })}</p>
          {context.percent >= 80 && <p className={context.percent >= 95 ? 'text-destructive' : 'text-halo-warning'}>{context.percent >= 95 ? t('Context will be automatically compressed soon') : t('Approaching context limit')}</p>}
        </> : <p className="text-[11px] text-muted-foreground">{t('Context not recorded for this reply')}</p>}
      </div>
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
  const last = useRef<ReplyRecord>()
  const key = JSON.stringify([conversationId, messageId])
  const [tooltipAt, setTooltipAt] = useState<ReturnType<typeof placePopover>>(null)
  const [record, setRecord] = useState<ReplyRecord>()
  const show = tooltipAt != null
  const canRead = !!conversationId && (!isElectron() || typeof window.halo.usageGetMessageUsage === 'function')
  const context = measureContext(tokenUsage)
  const ringFraction = context ? Math.min(1, Math.max(0.04, context.used / context.limit)) : 0
  const ringColor = context && context.percent >= 95 ? 'stroke-destructive' : context && context.percent >= 80 ? 'stroke-halo-warning' : 'stroke-current'

  useEffect(() => {
    const node = anchor.current
    if (!canRead || !conversationId || !node) return
    let current = true
    let release: (() => void) | undefined
    const disconnect = onReplyUsageVisible(node, () => {
      release = retainUsageChanges()
      const generation = usageGeneration()
      void readMessageUsage(conversationId, messageId).then(result => {
        if (current && generation === usageGeneration()) last.current = { key, generation, result }
      })
    })
    return () => { current = false; disconnect(); release?.() }
  }, [canRead, conversationId, messageId, key])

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
        last.current = undefined
      }
      if (pending) { dirty = true; return }
      const requested = generation
      pending = true
      dirty = false
      void readMessageUsage(conversationId, messageId).then(result => {
        if (!current) return
        pending = false
        if (requested === usageGeneration()) {
          last.current = { key, generation: requested, result }
          setRecord(last.current)
        }
        if (dirty) load()
      })
    }
    const unsubscribe = observeVisibleUsage(load)
    load()
    return () => { current = false; unsubscribe() }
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
  const activeRecord = record?.key === key ? record : last.current
  const displayedRecord = canRead ? activeRecord?.key === key && activeRecord.generation === usageGeneration() ? activeRecord.result : undefined : null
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
      {formatTokens(context?.used)}
    </button>
    {tooltipAt && createPortal(<div ref={popup} id={id} role="tooltip" className="pointer-events-none fixed z-50" style={tooltipAt}><UsageDetails tokenUsage={tokenUsage} previousCost={previousCost} costShown={costShown} record={displayedRecord} /></div>, document.body)}
  </>
}

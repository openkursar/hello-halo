import type { BrowserContext } from '../context'
import { browserViewManager } from '../../browser-view.service'

type Visit = { conversationId: string; label: string; at: number }

// Two distinct callers suffice to find the latest other one, even after repeated use by the reader.
const visits = new WeakMap<Electron.WebContents, Visit[]>()
const labels = new WeakMap<BrowserContext, string>()
let nextLabel = 1

export function sharedPage(ctx: BrowserContext, viewId = ctx.getActiveViewId()) {
  if (ctx.isScoped || !ctx.conversationId || !viewId || viewId.startsWith('popup-')) return null
  return browserViewManager.getWebContents(viewId)
}

export function recordVisit(ctx: BrowserContext, page: Electron.WebContents | null): void {
  const { conversationId } = ctx
  if (!page || !conversationId || page.isDestroyed()) return
  let label = labels.get(ctx)
  if (!label) {
    label = (nextLabel++).toString(36)
    labels.set(ctx, label)
  }
  const previous = visits.get(page)?.find(visit => visit.conversationId !== conversationId)
  const latest = { conversationId, label, at: Date.now() }
  visits.set(page, previous ? [latest, previous] : [latest])
}

export async function finishNavigation(ctx: BrowserContext, viewId: string, timeout: number, page = sharedPage(ctx, viewId)) {
  await ctx.waitForNavigation(timeout)
  const state = browserViewManager.getState(viewId)
  if (state && !state.isLoading && !state.error) recordVisit(ctx, page)
  return state
}

export function recentActivity(ctx: BrowserContext, viewId: string): string {
  const page = sharedPage(ctx, viewId)
  const other = page && visits.get(page)?.find(visit => visit.conversationId !== ctx.conversationId)
  if (!other) return ''
  const seconds = Math.floor((Date.now() - other.at) / 1000)
  return seconds >= 0 && seconds < 60 ? ` (used by another session #${other.label} ${seconds}s ago)` : ''
}

/**
 * Tab Management Tool (1 tool)
 *
 * Manage browser tabs: list, open, switch, close.
 * Consolidates browser_list_pages, browser_new_page, browser_select_page, and
 * browser_close_page into a single intent-level tool.
 *
 * Browser history actions are intentionally not exposed here. They depend on
 * invisible history state and are better handled by browser_evaluate when needed.
 */

import { z } from 'zod'
import { tool } from '../../agent/resolved-sdk'
import type { BrowserContext } from '../context'
import { browserViewManager, type DeviceMode } from '../../browser-view.service'
import { textResult, NAV_TIMEOUT, BACKGROUND_PAGE_NOTE } from './helpers'
import { finishNavigation, recentActivity } from './page-activity'

const log = (...args: unknown[]) => console.log('[AI Browser][tab]', ...args)

export function buildTabTools(ctx: BrowserContext) {

let knownPageIds: string[] = []
const browser_tab = tool(
  'browser_tab',
  `Manage browser tabs: list all open tabs, open a new tab, switch between tabs, or close a tab.

Examples:
  List all tabs:              { action: "list" }
  Open a new tab:             { action: "new", url: "https://example.com" }
  Open a mobile new tab:      { action: "new", url: "https://m.example.com", device: "h5" }
  Switch to tab at index 2:   { action: "select", pageIdx: 2 }
  Close tab at index 1:       { action: "close", pageIdx: 1 }

Use browser_navigate for normal page opening. Use action: "new" only when you need to keep the current page open. After "new" or "select", take a browser_snapshot to see the active tab's content and get fresh UIDs. Tab indices may shift after closing a tab — use "list" to get current indices.

List and select website popups here too. Leave sign-in and authorization decisions to the user. Closing a tab also closes its native popups. The last remaining tab cannot be closed.`,
  {
    action: z.enum(['list', 'new', 'select', 'close']).describe(
      'Tab management action: "list" shows tabs, "new" opens a new tab, "select" switches tabs, "close" closes a tab.'
    ),
    url: z.string().optional().describe(
      'URL to open. Required for action: "new".'
    ),
    device: z.enum(['pc', 'h5']).optional().describe(
      'Device mode for action: "new". "h5" emulates mobile (iPhone UA, 390×844 viewport). Default: "pc".'
    ),
    pageIdx: z.number().optional().describe(
      'Tab index — required for "select" and "close". Get indices from action: "list".'
    ),
    timeout: z.number().int().optional().describe(
      'Maximum wait time in milliseconds for action: "new" page load. Default: 30000. Set to 0 to use default.'
    )
  },
  async (args) => {
    const tabs = ctx.visibleViewStates()
    const states = [...tabs, ...ctx.popupPages()]

    if ((args.action === 'select' || args.action === 'close') && args.pageIdx !== undefined) {
      const listed = knownPageIds[args.pageIdx]
      const current = states[args.pageIdx]
      if (listed && current && listed !== current.id && (listed.startsWith('popup-') || 'requestClose' in current)) {
        console.warn('[AI Browser] Popup index changed; refused stale action', { action: args.action, index: args.pageIdx })
        return textResult('The page at this index changed. List pages again before selecting or closing one.', true)
      }
    }

    switch (args.action) {
      case 'list': {
        knownPageIds = states.map(state => state.id)
        if (states.length === 0) {
          return textResult('No browser pages are currently open.')
        }
        const lines = ['Open browser pages:']
        let hasActivity = false
        states.forEach((state, index) => {
          const kind = 'requestClose' in state ? 'Popup: ' : ''
          const activity = kind ? '' : recentActivity(ctx, state.id)
          lines.push(`[${index}] ${kind}${state.title || 'Untitled'} - ${state.url || 'about:blank'}${activity}`)
          if (activity) hasActivity = true
        })
        if (hasActivity) lines.push('Avoid interrupting recently used tabs. An unmarked tab may still be in use; when in doubt, open a new one.')
        return textResult(lines.join('\n'))
      }

      case 'new': {
        if (!args.url) {
          return textResult('url is required for action "new".', true)
        }

        const timeout = (args.timeout && args.timeout > 0) ? args.timeout : NAV_TIMEOUT
        const deviceMode: DeviceMode = args.device ?? 'pc'

        try {
          const { viewId, fellBack } = await ctx.openPage(args.url, deviceMode)
          const finalState = await finishNavigation(ctx, viewId, timeout)
          const modeLabel = deviceMode === 'h5' ? ' [H5 mobile mode]' : ''
          log(`new page: ${viewId}, deviceMode=${deviceMode}`)
          return textResult(
            `Created page${modeLabel}: ${finalState?.title || 'Untitled'} - ${finalState?.url || args.url}${fellBack ? BACKGROUND_PAGE_NOTE : ''}`
          )
        } catch (error) {
          return textResult(`Failed to create page: ${(error as Error).message}`, true)
        }
      }

      case 'select': {
        if (args.pageIdx === undefined) {
          return textResult('pageIdx is required for action "select".', true)
        }
        if (args.pageIdx < 0 || args.pageIdx >= states.length) {
          return textResult(
            `Invalid page index: ${args.pageIdx}. Valid range: 0-${states.length - 1}`,
            true
          )
        }
        const state = states[args.pageIdx]
        ctx.setActiveViewId(state.id)
        knownPageIds[args.pageIdx] = state.id
        log(`select page [${args.pageIdx}]: ${state.id}`)
        return textResult(
          `Selected page [${args.pageIdx}]: ${state.title || 'Untitled'} - ${state.url}`
        )
      }

      case 'close': {
        if (args.pageIdx === undefined) {
          return textResult('pageIdx is required for action "close".', true)
        }
        if (args.pageIdx < 0 || args.pageIdx >= states.length) {
          return textResult(`Invalid page index: ${args.pageIdx}`, true)
        }
        const closedState = states[args.pageIdx]
        if ('requestClose' in closedState) {
          closedState.requestClose()
          return textResult(`Requested closure of popup [${args.pageIdx}]. It may stay open for unsaved work. List pages to check before continuing.`)
        }
        if (tabs.length === 1) {
          return textResult('The last open page cannot be closed.', true)
        }
        const wasActive = ctx.getActiveViewId() === closedState.id
        browserViewManager.destroy(closedState.id)
        log(`close page [${args.pageIdx}]: ${closedState.id}, wasActive=${wasActive}`)

        if (wasActive) {
          const remaining = ctx.visibleViewStates()
          if (remaining.length > 0) {
            const newIdx = Math.min(args.pageIdx, remaining.length - 1)
            ctx.setActiveViewId(remaining[newIdx].id)
            log(`auto-switched to page [${newIdx}]: ${remaining[newIdx].id}`)
          }
        }

        return textResult(`Closed page [${args.pageIdx}]: ${closedState.title || 'Untitled'}`)
      }
    }
  }
)

return [browser_tab]

} // end buildTabTools

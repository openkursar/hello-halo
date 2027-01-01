/**
 * The conversation list follows the open conversation: when one is opened from
 * elsewhere (a conversation link, search, a notification, the task panel,
 * another space), its row is scrolled into view.
 *
 * Pinned rows sit in their own pane above one scrolling column; every row carries `data-row-key`, and the row is
 * found among the rows the list draws, made only while a reveal is pending. The
 * request is one-shot: once the row has been reached, later reorders of the list
 * never move it again. A row the person picked in the list is already in view,
 * so the list stays still.
 */

import { useCallback, useEffect, useRef } from 'react'
import type { ConversationSection } from '../../stores/conversation-list-prefs.store'

/** One section's rows as the list draws them, and whether the section is open. */
export interface RevealPane {
  rows: readonly { key: string }[]
  open: boolean
  /** A folded pane can skip building its rows while keeping its heading. */
  present?: boolean
}

export type RevealPanes = Record<ConversationSection, RevealPane>

export type RevealStep =
  /** The row's section is folded: open it for now, then look again. */
  | { type: 'open'; section: ConversationSection }
  | { type: 'row'; section: ConversationSection; index: number }
  /** The list is folded to its icon strip. */
  | { type: 'dot'; index: number }

/** The sections in the scrolling column, in order; pinned stays above it. */
export const SCROLLING_SECTIONS = ['digital-humans', 'teams', 'categories', 'conversations'] as const
const SECTIONS: readonly ConversationSection[] = ['pinned', ...SCROLLING_SECTIONS]

export function presentSections(panes: RevealPanes) {
  return SCROLLING_SECTIONS.filter(section => panes[section].present ?? panes[section].rows.length > 0)
}

/**
 * The next step towards showing conversation `id`, or `null` while the list
 * does not draw it (still loading, its group still opening, or not a
 * conversation this list shows).
 */
export function planReveal(
  id: string,
  panes: RevealPanes,
  strip: readonly { key: string }[] | null,
): RevealStep | null {
  for (const section of SECTIONS) {
    const pane = panes[section]
    const index = pane.rows.findIndex(row => row.key === id)
    if (index < 0) continue
    if (!pane.open) return { type: 'open', section }
    if (!strip) return { type: 'row', section, index }
    const dot = strip.findIndex(row => row.key === id)
    return dot < 0 ? null : { type: 'dot', index: dot }
  }
  return null
}

/** A section heading's height: one stays on top while its rows scroll, those further down wait at the bottom. */
export const STICKY_HEADING_PX = 34

/**
 * Scrolls only `container`, never its ancestors, and only when `child` is not
 * fully in view between the heading on top and those waiting at the bottom.
 */
export function scrollChildIntoView(container: HTMLElement, child: Element, topInset = 0, bottomInset = 0): void {
  const box = container.getBoundingClientRect()
  const rect = child.getBoundingClientRect()
  if (rect.top < box.top + topInset) container.scrollTop += rect.top - box.top - topInset
  else if (rect.bottom > box.bottom - bottomInset) container.scrollTop += rect.bottom - box.bottom + bottomInset
}

/** The drawn row for `key`, compared as data rather than through a selector, so no key needs escaping. */
function findRow(container: HTMLElement, key: string): Element | undefined {
  return Array.from(container.querySelectorAll('[data-row-key]')).find(element => (element as HTMLElement).dataset.rowKey === key)
}

/** Per space, the conversation last brought into view; outlives the list leaving the screen. */
const revealedKept = new Map<string, { key: string; navigation?: string | number }>()

interface RevealOptions {
  spaceId: string
  /** The row on screen: a conversation, a digital human's session, a team task. */
  conversationId: string | undefined
  panes: RevealPanes
  openPath?: (id: string) => void
  request?: { key: string } | null
  navigation?: string | number
  /** The icon strip's rows, in drawing order; `null` while the list is open. */
  strip: readonly { key: string }[] | null
  /** Open a folded section without touching the user's saved fold choice. */
  openSection: (section: ConversationSection) => void
}

/**
 * Brings the open conversation into view whenever it changes, and whenever the
 * list appears or switches between open and folded.
 */
export function useConversationReveal({ spaceId, conversationId, panes, strip, openSection, openPath, request, navigation }: RevealOptions) {
  const latest = useRef({ conversationId, panes, strip, openSection, openPath })
  const pending = useRef<string | null>(null)
  /** Whether reaching the pending row may open its folded section. */
  const mayOpen = useRef(true)
  const pickedHere = useRef<string | null>(null)
  const scrollerRef = useRef<HTMLDivElement>(null)
  const pinnedRef = useRef<HTMLDivElement>(null)
  const stripRef = useRef<HTMLDivElement>(null)

  const reveal = useCallback(() => {
    const id = pending.current
    if (!id) return
    const { panes, strip, openPath } = latest.current
    const dot = strip?.findIndex(row => row.key === id) ?? -1
    const step = planReveal(id, panes, strip) ?? (dot >= 0 ? { type: 'dot' as const, index: dot } : null)
    if (!step) {
      if (mayOpen.current) openPath?.(id)
      else pending.current = null
      return
    }
    if (step.type === 'open') {
      if (mayOpen.current) latest.current.openSection(step.section)
      else pending.current = null
      return
    }
    if (step.type === 'dot') {
      const column = stripRef.current
      // By key where the strip can be searched: it mounts only the dots near its viewport, so position is not index.
      const dot = column && (typeof column.querySelectorAll === 'function' ? findRow(column, id) : undefined) || column?.children[step.index]
      if (!column || !dot) return
      scrollChildIntoView(column, dot)
    } else {
      const column = step.section === 'pinned' ? pinnedRef.current : scrollerRef.current
      const row = column ? findRow(column, id) : undefined
      // Not laid out yet: the next render of the list looks again.
      if (!column || !row) return
      if (step.section === 'pinned') {
        scrollChildIntoView(column, row)
      } else {
        // Headings through this one stack on top; the rest wait at the bottom.
        const present = presentSections(panes)
        const above = present.indexOf(step.section) + 1
        scrollChildIntoView(column, row, above * STICKY_HEADING_PX, (present.length - above) * STICKY_HEADING_PX)
      }
    }
    pending.current = null
  }, [])

  const pickedInList = useCallback((id: string) => {
    if (id !== latest.current.conversationId) pickedHere.current = id
  }, [])

  useEffect(() => {
    latest.current = { conversationId, panes, strip, openSection, openPath }
  })

  const folded = strip !== null
  useEffect(() => {
    const picked = pickedHere.current === conversationId
    pickedHere.current = null
    // Shown before (the list is back from another page, or unfolded): bring it into
    // view again, but leave a section the person has folded since then folded.
    const previous = revealedKept.get(spaceId)
    if (conversationId) revealedKept.set(spaceId, { key: conversationId, navigation })
    pending.current = conversationId && !picked ? conversationId : null
    mayOpen.current = previous?.key !== conversationId || (navigation !== undefined && previous?.navigation !== navigation)
  }, [spaceId, conversationId, folded, navigation])
  useEffect(() => {
    if (!request) return
    pending.current = request.key
    mayOpen.current = true
  }, [request])

  const { pinned, categories, teams, 'digital-humans': digitalHumans, conversations } = panes
  useEffect(reveal, [
    reveal, spaceId, conversationId, strip, request, navigation,
    pinned.rows, pinned.open, categories.rows, categories.open, categories.present, teams.rows, teams.open,
    digitalHumans.rows, digitalHumans.open, conversations.rows, conversations.open,
  ])

  return { scrollerRef, pinnedRef, stripRef, pickedInList }
}

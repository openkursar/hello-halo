/**
 * The conversation list says which digital humans are working, whatever they
 * work on: a turn in a conversation listed here, an IM or team chat the list
 * never shows, or a scheduled task.
 *
 * No DOM here: React's hooks are replaced by a small runner and the returned
 * element tree is searched; each row is the child of its `data-row-key` line.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

const env = vi.hoisted(() => ({
  runner: null as any,
  chat: {} as any,
  statuses: new Map<string, string>(),
  rows: [] as any[],
  apps: { appStates: {} as Record<string, { status: string }> },
  prefs: {} as any,
}))
vi.mock('react', async original => ({ ...await original<typeof import('react')>(), useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot(), useState: (value: any) => env.runner.state(value), useRef: (value: any) => env.runner.ref(value), useMemo: (compute: any) => compute(), useCallback: (fn: any) => fn, useEffect: () => {}, useLayoutEffect: () => {} }))
vi.mock('zustand/react/shallow', () => ({ useShallow: (select: any) => select }))
vi.mock('../../../src/renderer/api', () => ({ api: {} }))
vi.mock('../../../src/renderer/utils/team-conversation-navigation', () => ({ openTeamConversation: vi.fn() }))
vi.mock('../../../src/renderer/i18n', () => ({ useTranslation: () => ({ t: (text: string) => text }) }))
vi.mock('../../../src/renderer/stores/chat.store', () => ({
  useChatStore: Object.assign((select: any) => select(env.chat), { getState: () => env.chat }),
  useAllConversationStatuses: () => env.statuses,
}))
vi.mock('../../../src/renderer/stores/apps.store', () => ({ useAppsStore: (select: any) => select(env.apps) }))
vi.mock('../../../src/renderer/stores/space.store', () => ({ useSpaceStore: { getState: () => ({ currentSpace: { id: 's1' } }) } }))
vi.mock('../../../src/renderer/stores/app.store', () => ({ useAppStore: Object.assign((select: any) => select({ config: null }), { getState: () => ({ config: null }) }) }))
vi.mock('../../../src/renderer/stores/app-reminders.store', () => ({ useReminderCount: () => 0, useAppRemindersStore: { getState: () => ({ counts: {} }) } }))
vi.mock('../../../src/renderer/stores/conversation-list-prefs.store', async original => ({
  ...await original<typeof import('../../../src/renderer/stores/conversation-list-prefs.store')>(),
  useConversationListPrefs: (select: any) => select(env.prefs),
}))
vi.mock('../../../src/renderer/hooks/useAppChatConversationRows', () => ({ useAppChatConversationRows: () => env.rows }))
vi.mock('../../../src/renderer/stores/team-chat-seen.store', async original => ({ ...await original<typeof import('../../../src/renderer/stores/team-chat-seen.store')>(), useTeamChatSeenStore: (select: any) => select({ seen: {}, since: 0, markSeen: () => {} }) }))
vi.mock('../../../src/renderer/stores/apps-page.store', () => ({ useAppsPageStore: { getState: () => ({ setShowInstallDialog: () => {} }) } }))
vi.mock('../../../src/renderer/components/apps/AutomationAvatar', () => ({ AutomationAvatar: () => null }))
vi.mock('../../../src/renderer/services/home-telemetry', () => ({ markEntry: vi.fn(), trackHome: vi.fn(), trackNavigate: vi.fn() }))
vi.mock('../../../src/renderer/utils/conversation-navigation', () => ({ openDigitalHumanChat: vi.fn() }))
vi.mock('../../../src/renderer/utils/people-navigation', () => ({ openPersonActivity: vi.fn(), openPersonTeam: vi.fn() }))

import { ConversationList } from '../../../src/renderer/components/chat/ConversationList'
import { useSourcePages, type SourceLine } from '../../../src/renderer/components/chat/SourceRows'
import { TaskStatusDot } from '../../../src/renderer/components/pulse/TaskStatusDot'
import { ConversationGroupHeader } from '../../../src/renderer/components/chat/ConversationGroupHeader'
import { TeamConversationRow } from '../../../src/renderer/components/chat/TeamConversationRow'
import { openPersonTeam } from '../../../src/renderer/utils/people-navigation'

class ComponentRunner {
  values: any[] = []; index = 0
  state(initial: any) { const index = this.index++; if (!(index in this.values)) this.values[index] = typeof initial === 'function' ? initial() : initial; return [this.values[index], (update: any) => { this.values[index] = typeof update === 'function' ? update(this.values[index]) : update }] }
  ref(initial: any) { const index = this.index++; this.values[index] ??= { current: initial }; return this.values[index] }
  render(component: () => any) { this.index = 0; env.runner = this; return component() }
}
/** Every element in the tree, without rendering child components. */
function nodes(tree: any): any[] { if (!tree || typeof tree !== 'object') return []; if (Array.isArray(tree)) return tree.flatMap(nodes); return [tree, ...[tree.props?.children].flat(Infinity).flatMap(nodes)] }

const render = () => new ComponentRunner().render(() => (ConversationList as unknown as { type: (props: object) => unknown }).type({}))

/** One listed conversation with a digital human, idle unless a test says otherwise. */
function listedChat(appId: string) {
  return {
    id: `app-chat:${appId}:local:direct:c-${appId}`, appId, appSpaceId: 's1', digitalHumanName: appId,
    isDefault: false, displayName: 'Plan', updatedAt: 1, messageCount: 2, starred: false, status: 'active', uninstalled: false,
  }
}

/** The element drawn for the row with `key`. */
const rowFor = (tree: any, key: string) => drawnRow(nodes(tree).find(node => node.props?.['data-row-key'] === key)?.props.children)
/** A list row as drawn: memoized rows are rendered once (they hold no state of their own). */
function drawnRow(el: any) { return el?.type?.type ? el.type.type(el.props) : el }

/** The status dot a digital human's group heading shows, if any. */
function headingDot(appId: string) {
  const group = rowFor(render(), `dh-header:${appId}`)
  return group.props.status?.type === TaskStatusDot ? group.props.status.props.status : undefined
}

/** The status dot on the folded "Digital Humans" heading, if any. */
const foldedSectionDot = () => nodes(render()).find(node => node.props?.section === 'digital-humans')?.props.attention

beforeEach(() => {
  env.chat = { currentSpaceId: 's1', spaceStates: new Map([['s1', { conversations: [], currentConversationId: null, selectedAppChat: null }]]) }
  env.statuses = new Map()
  env.rows = []
  env.apps = { appStates: {} }
  env.prefs = { sectionOpen: {}, appGroupOpen: {}, shown: {}, paneHeights: {}, setAppGroupOpen: vi.fn(), setSectionOpen: vi.fn(), setShown: vi.fn(), setPaneHeight: vi.fn() }
})

it('pages and collapses categorized and hidden conversations independently within one team', () => {
  const runner = new ComponentRunner()
  const tasks = (hidden: boolean) => Array.from({ length: 21 }, (_, i) => ({
    key: `team:crew:${hidden ? 'hidden' : 'filed'}-${i}`, title: `Task ${i}`, source: 'Crew', hidden, pinned: !hidden && i < 3,
  }))
  const filed = tasks(false)
  const hidden = tasks(true)
  const checkPage = (isHidden: boolean, count: number) => {
    const pages: ReturnType<typeof useSourcePages> = runner.render(() => useSourcePages('s1', 'local'))
    const lines: SourceLine[] = []
    pages.append(lines, 'team:crew', isHidden ? hidden : { pinned: filed.slice(0, 3), filed: filed.slice(3) })
    expect(lines[0]).toMatchObject({ type: 'source-location', expanded: count > 0, count: 21 })
    const items = lines.flatMap(line => line.type === 'source-item' ? [line.item] : [])
    expect(items).toEqual((isHidden ? hidden : filed).slice(0, count))
    if (count) expect(lines.at(-1)).toMatchObject({ type: 'source-actions', more: count < 21 })
    else expect(lines).toHaveLength(1)
    return (action: 'toggle' | 'more' | 'close') => pages.change(lines[0].group, action)
  }
  for (const isHidden of [false, true]) {
    checkPage(isHidden, 0)('toggle')
    checkPage(isHidden, 10)('more')
    checkPage(isHidden, 20)
  }
  checkPage(false, 20)('close')
  checkPage(false, 0)('toggle')
  checkPage(true, 20)('more')
  checkPage(true, 21)('close')
  checkPage(true, 0)
  checkPage(false, 10)
})

describe('a digital human at work', () => {
  beforeEach(() => {
    env.prefs.sectionOpen = { s1: { 'digital-humans': true } }
  })

  it('shares header geometry and separates team detail navigation from group expansion', () => {
    env.rows = [listedChat('lin')]
    const personal = rowFor(render(), 'dh-header:lin')
    const onToggle = vi.fn()
    const onSelected = vi.fn()
    const team = new ComponentRunner().render(() => (TeamConversationRow as any).type({
      row: { type: 'team-header', key: 'team:t', teamId: 't', name: 'Crew', collapsed: false, avatar: { teamId: 't', members: 2 } },
      spaceId: 's1', onToggle, onSelected, onRefresh: vi.fn(),
    }))
    expect(personal.type).toBe(ConversationGroupHeader)
    expect(team.type).toBe(ConversationGroupHeader)
    const personalLayout = ConversationGroupHeader(personal.props)
    const teamLayout = ConversationGroupHeader(team.props)
    expect(personalLayout.props.className).toBe(teamLayout.props.className)
    expect(personalLayout.props.children[0].props.className).toBe(teamLayout.props.children[0].props.className)
    expect(personalLayout.props.children[1].props.className).toBe(teamLayout.props.children[1].props.className)
    vi.mocked(openPersonTeam).mockClear()
    team.props.avatar.props.onClick()
    expect(openPersonTeam).toHaveBeenCalledWith({ teamId: 't' })
    expect(onSelected).toHaveBeenCalledTimes(1)
    expect(onToggle).not.toHaveBeenCalled()
    team.props.onToggle()
    expect(onToggle).toHaveBeenCalledWith('t', true)
    expect(openPersonTeam).toHaveBeenCalledTimes(1)
  })

  it.each(['idle', 'generating'])('aligns nested conversation titles with group names while %s', status => {
    const chat = listedChat('lin')
    env.rows = [chat]
    env.statuses = new Map([[chat.id, status]])
    env.prefs.appGroupOpen = { s1: { lin: true } }
    const tree = render()
    const header = rowFor(tree, 'dh-header:lin')
    const layout = ConversationGroupHeader(header.props)
    expect(layout.props.className).toContain('pl-2.5')
    expect(layout.props.children[0].props.className).toContain('justify-start')
    expect(layout.props.className).toContain('gap-0.5')
    expect(layout.props.children[0].props.className).toContain('w-5')
    expect(layout.props.children[1].props.className).toContain('pl-1.5')
    // 10px inset + 20px face + 2px gap + 6px name padding: titles start where the name does.
    const item = rowFor(tree, chat.id)
    expect(item.props.className).toContain('pl-[38px]')
    if (status !== 'idle') expect(nodes(item).find(node => node.type === TaskStatusDot)?.props.className).toContain('absolute left-[26px]')
  })

  it('shows on its heading while it answers an IM chat the list does not show', () => {
    env.rows = [listedChat('lin')]
    env.statuses = new Map([['app-chat:lin:wecom:direct:customer-1', 'generating']])
    expect(headingDot('lin')).toBe('generating')
  })

  it('shows on its heading during a team turn, a question it waits on, or a scheduled task', () => {
    env.rows = [listedChat('kai'), listedChat('eve'), listedChat('amy')]
    env.statuses = new Map([
      ['app-chat:kai:team:research:epoch-1', 'generating'],
      ['app-chat:eve:local:direct:c-eve', 'waiting'],
    ])
    env.apps.appStates = { amy: { status: 'running' } }
    expect(headingDot('kai')).toBe('generating')
    expect(headingDot('eve')).toBe('generating')
    expect(headingDot('amy')).toBe('generating')
  })

  it('does not show once the work is over or not yet started', () => {
    env.rows = [listedChat('bo'), listedChat('lin')]
    env.statuses = new Map([
      ['app-chat:bo:wecom:direct:customer-1', 'error'],
      ['app-chat:lin:local:direct:c-lin', 'completed-unseen'],
    ])
    env.apps.appStates = { bo: { status: 'queued' }, lin: { status: 'idle' } }
    expect(headingDot('bo')).toBeUndefined()
    expect(headingDot('lin')).toBeUndefined()
  })

  it('keeps the folded "Digital Humans" heading lit while one of its digital humans works elsewhere', () => {
    env.prefs.sectionOpen = {}
    env.rows = [listedChat('lin')]
    env.statuses = new Map([['app-chat:lin:wecom:direct:customer-1', 'generating']])
    expect(foldedSectionDot()).toBe('generating')
  })

  it('leaves the folded heading alone for a digital human it does not list', () => {
    env.prefs.sectionOpen = {}
    env.rows = [listedChat('lin')]
    env.statuses = new Map([['app-chat:zed:wecom:direct:customer-1', 'generating']])
    env.apps.appStates = { zed: { status: 'running' } }
    expect(foldedSectionDot()).toBeUndefined()
  })
})

import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { OrgSignInState } from '../../../../src/shared/types/enterprise-identity'
import type { OrganizationTool } from '../../../../src/main/services/cli-tools'

const identity = vi.hoisted(() => ({ state: null as OrgSignInState | null }))
const cli = vi.hoisted(() => ({ tools: [] as OrganizationTool[] }))

vi.mock('../../../../src/main/services/enterprise-identity', () => ({
  peekEnterpriseIdentityState: () => identity.state ?? { status: 'unconfigured', capabilities: [], boundTools: [], signingIn: false, canUnbindDevice: false },
}))
vi.mock('../../../../src/main/services/cli-tools', () => ({
  peekOrganizationTools: () => cli.tools,
}))

const { formatOrgStatus, orgConversationKey, orgReminderHooks, prepareOrgReminder } = await import('../../../../src/main/services/agent/org-context')

const active: OrgSignInState = {
  status: 'active',
  name: 'Example Org',
  account: { displayName: 'Alice' },
  capabilities: [
    { id: 'intranet', label: 'Internal systems', status: 'ready' },
    { id: 'mail', label: 'Mail', status: 'expired' },
  ],
  boundTools: [],
  signingIn: false,
  canUnbindDevice: false,
}
const ready: OrgSignInState = { ...active, capabilities: [active.capabilities[0]] }
const tickets: OrganizationTool = { toolId: 'com.example.tickets', name: 'Tickets', skillName: 'halo-tickets-com-example-tickets' }
const browserHelper: OrganizationTool = { toolId: 'npm.example.browser-helper', name: 'Browser helper', skillName: 'halo-browse-npm-example-browser-helper' }

let conversation = 0
const freshKey = () => orgConversationKey('space', `c${++conversation}`)

beforeEach(() => {
  identity.state = ready
  cli.tools = [tickets]
})

describe('formatOrgStatus', () => {
  it('says nothing when the state is not known for sure', () => {
    for (const status of ['unconfigured', 'loading', 'restoring', 'unavailable'] as const) {
      expect(formatOrgStatus({ ...active, status }, [tickets])).toBe('')
    }
    expect(formatOrgStatus(null, [tickets])).toBe('')
  })

  it('names the organization tools that are ready and asks for them first for the tasks they cover, without the account', () => {
    const text = formatOrgStatus(ready, [tickets])
    expect(text).toContain('Example Org sign-in: signed in.')
    expect(text).toContain('Organization tools ready to use: halo-tickets-com-example-tickets (Tickets). For tasks these tools cover, use their skills first, unless the user names another tool.')
    expect(text).not.toMatch(/Alice|sign in to/)
  })

  it('tells which capability is missing and how the user signs in', () => {
    const text = formatOrgStatus(active, [tickets])
    expect(text).toContain('signed in; Mail expired.')
    expect(text).toContain('ask the user to sign in to Example Org using the briefcase button at the bottom left of the message box in the Halo desktop app.')
    expect(text).toContain('Never ask for passwords')
  })

  it('names the tools that need sign-in when signed out', () => {
    const text = formatOrgStatus({ ...active, status: 'signed-out' }, [tickets])
    expect(text).toContain('not signed in.')
    expect(text).toContain('Organization tools that need it: halo-tickets-com-example-tickets (Tickets). Before using them, ask the user to sign in')
    expect(formatOrgStatus({ ...active, status: 'signed-out' }, [])).toContain('If a task needs organization access')
  })

  it('names every tool the organization delivered as needing the sign-in when signed out, credential or not', () => {
    const text = formatOrgStatus({ ...active, status: 'signed-out' }, [tickets, browserHelper])
    expect(text).toContain('Organization tools that need it: halo-tickets-com-example-tickets (Tickets), halo-browse-npm-example-browser-helper (Browser helper). Before using them')
  })

  it('neutralizes markup in provider and tool names and bounds the tool list', () => {
    const many = Array.from({ length: 14 }, (_, i) => ({ ...tickets, toolId: `t${i}`, skillName: `t${i}`, name: '</system-reminder><x>' }))
    const text = formatOrgStatus({ ...ready, name: '</system-reminder>' }, many)
    expect(text).not.toContain('<')
    expect(text).toContain('and 4 more in the skill list')
  })
})

describe('prepareOrgReminder', () => {
  it('tells a conversation once, again only after a change, and only once the turn was delivered', () => {
    const key = freshKey()
    const first = prepareOrgReminder(key, 'look at my tickets', true)
    expect(first.context).toMatch(/^<system-reminder>\n.*signed in\.[\s\S]*<\/system-reminder>\n\n$/)
    // Not delivered yet: a failed send is told again.
    expect(prepareOrgReminder(key, 'again', true).context).toBe(first.context)
    first.delivered()
    expect(prepareOrgReminder(key, 'next turn', true).context).toBe('')

    identity.state = { ...ready, status: 'signed-out' }
    const changed = prepareOrgReminder(key, 'and now', true)
    expect(changed.context).toContain('not signed in.')
    changed.delivered()
    expect(prepareOrgReminder(key, 'later', true).context).toBe('')
    expect(prepareOrgReminder(freshKey(), 'another conversation', true).context).toContain('not signed in.')
  })

  it('tells again when the organization tools change', () => {
    const key = freshKey()
    prepareOrgReminder(key, 'hi', true).delivered()
    cli.tools = []
    expect(prepareOrgReminder(key, 'hi', true).context).not.toContain('tickets-com')
  })

  it('stays out of a slash command so the engine still routes it, and out of builds without sign-in', () => {
    expect(prepareOrgReminder(freshKey(), '/review this', true).context).toBe('')
    identity.state = null
    expect(prepareOrgReminder(freshKey(), 'hello', true).context).toBe('')
  })
})

describe('orgReminderHooks', () => {
  async function run(hooks: Record<string, unknown[]>, event: string) {
    const [matcher] = hooks[event] as Array<{ matcher?: string; hooks: Array<() => Promise<Record<string, any>>> }>
    return { matcher: matcher.matcher, output: await matcher.hooks[0]() }
  }

  it('reports a change after a shell command, once, and nothing when unchanged', async () => {
    const key = freshKey()
    prepareOrgReminder(key, 'hi', true).delivered()
    const hooks = orgReminderHooks(key, 'halo')!
    expect(await run(hooks, 'PostToolUse')).toEqual({ matcher: 'Bash', output: {} })
    identity.state = { ...ready, status: 'signed-out' }
    const { output } = await run(hooks, 'PostToolUse')
    expect(output.hookSpecificOutput.additionalContext).toMatch(/^<system-reminder>\n.*not signed in\./)
    expect((await run(hooks, 'PostToolUse')).output).toEqual({})
    expect(prepareOrgReminder(key, 'next', true).context).toBe('')
  })

  it('carries the status across compaction on the Halo engine and retells it on the next turn elsewhere', async () => {
    const halo = freshKey()
    prepareOrgReminder(halo, 'hi', true).delivered()
    expect((await run(orgReminderHooks(halo, 'halo')!, 'PreCompact')).output.additionalContext).toContain('signed in.')
    expect(prepareOrgReminder(halo, 'next', true).context).toBe('')

    const other = freshKey()
    prepareOrgReminder(other, 'hi', true).delivered()
    expect((await run(orgReminderHooks(other, 'anthropic')!, 'PreCompact')).output).toEqual({})
    expect(prepareOrgReminder(other, 'next', true).context).toContain('signed in.')
  })

  it('stays silent while a turn serves someone other than the owner, and tells the owner again afterwards', async () => {
    const key = freshKey()
    prepareOrgReminder(key, 'hi', true).delivered()
    const hooks = orgReminderHooks(key, 'halo')!
    identity.state = { ...ready, status: 'signed-out' }

    expect(prepareOrgReminder(key, 'a guest asks', false).context).toBe('')
    expect((await run(hooks, 'PostToolUse')).output).toEqual({})
    expect((await run(hooks, 'PreCompact')).output).toEqual({})

    const owner = prepareOrgReminder(key, 'the owner again', true)
    expect(owner.context).toContain('not signed in.')
    owner.delivered()
    identity.state = ready
    expect((await run(hooks, 'PostToolUse')).output.hookSpecificOutput.additionalContext).toContain('signed in.')
  })

  it('adds no hooks without organization sign-in', () => {
    identity.state = null
    expect(orgReminderHooks(freshKey(), 'halo')).toBeUndefined()
  })
})

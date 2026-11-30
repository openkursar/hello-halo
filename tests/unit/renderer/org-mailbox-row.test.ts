/**
 * The work mailbox row in the Email settings card: removing a saved client
 * password asks for the current one in place at once, and a ready mailbox
 * says notifications still go through the card's own account.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import type { OrgSignInState } from '../../../src/shared/types/enterprise-identity'

const env = vi.hoisted(() => ({ values: [] as any[], index: 0 }))
const api = vi.hoisted(() => ({
  enterpriseIdentityMailboxForgetPassword: vi.fn(),
  enterpriseIdentityMailboxSavePassword: vi.fn(),
  enterpriseIdentityMailboxReconnect: vi.fn(),
  openExternal: vi.fn(),
}))

vi.mock('react', async original => {
  const react = await original<typeof import('react')>()
  return {
    ...react,
    useState: (initial: any) => {
      const index = env.index++
      if (!(index in env.values)) env.values[index] = typeof initial === 'function' ? initial() : initial
      return [env.values[index], (update: any) => { env.values[index] = typeof update === 'function' ? update(env.values[index]) : update }]
    },
    useEffect: () => {},
    useRef: (initial: unknown) => ({ current: initial }),
    useId: () => 'mailbox-input',
  }
})
vi.mock('../../../src/renderer/api', () => ({ api }))
vi.mock('../../../src/renderer/i18n', () => ({
  useTranslation: () => ({ t: (text: string, values?: Record<string, unknown>) => text.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(values?.[name] ?? '')) }),
  getCurrentLanguage: () => 'en',
}))

const { OrgMailboxRow } = await import('../../../src/renderer/components/org-sign-in/OrgMailboxRow')
// The row and the AI say the same sentence.
const { DEFAULT_MAIL_REFUSAL_TEXT } = await import('../../../src/shared/types/enterprise-identity')

type Mailbox = NonNullable<OrgSignInState['mailbox']>
const mailbox = (status: Mailbox['status']): Mailbox => ({ address: 'person@example.com', capability: 'mail', status } as Mailbox)

function render(props: { status: Mailbox['status']; usesClientPassword: boolean; onChanged?: () => void }) {
  env.index = 0
  return OrgMailboxRow({ mailbox: mailbox(props.status), source: 'Example', usesClientPassword: props.usesClientPassword, desktop: true, onChanged: props.onChanged ?? vi.fn() })
}
function nodes(tree: any): any[] {
  if (!tree || typeof tree !== 'object') return []
  return Array.isArray(tree) ? tree.flatMap(nodes) : [tree, ...nodes(tree.props?.children)]
}
function text(node: any): string {
  if (typeof node === 'string') return node
  if (Array.isArray(node)) return node.map(text).join('')
  return node && typeof node === 'object' ? text(node.props?.children) : ''
}
const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve() }

afterEach(() => { env.values = []; vi.clearAllMocks() })

describe('the work mailbox row', () => {
  it('asks for the current client password as soon as the saved one is removed', async () => {
    api.enterpriseIdentityMailboxForgetPassword.mockResolvedValue({ success: true, data: { ok: true } })
    const onChanged = vi.fn()
    const before = nodes(render({ status: 'ready', usesClientPassword: true, onChanged }))
    expect(before.some(node => node.type === 'input')).toBe(false)
    before.find(node => node.type === 'button' && text(node) === 'Remove').props.onClick()
    await flush()
    expect(onChanged).toHaveBeenCalled()

    // The settings without the password have arrived; the mailbox state may not have yet.
    const html = renderToStaticMarkup(render({ status: 'ready', usesClientPassword: false }) as never)
    expect(html).toContain('data-status="needs-setup"')
    expect(html).toContain('type="password"')
    expect(html).not.toContain('The AI can read and send email')
  })

  it('says what the AI is told when the mail server does not accept the sign-in, and offers the password and a retry', () => {
    const html = renderToStaticMarkup(render({ status: 'refused', usesClientPassword: false }) as never)
    expect(html).toContain(DEFAULT_MAIL_REFUSAL_TEXT)
    expect(html).toContain('Password for mail clients')
    expect(html).toContain('Try again')
    expect(html).not.toMatch(/client password turned on|web mailbox|I removed it/)
  })

  it('shows the build\'s own explanation and link in place of the generic sentence', () => {
    const refusal = {
      description: { en: 'Your mailbox uses a client-only password. Enter it here.', 'zh-CN': '你的邮箱开启了客户端专用密码，请在这里填写。' },
      docs: { url: 'https://help.example.com/client-password', label: { en: 'How to get it' } },
    }
    env.index = 0
    const tree = OrgMailboxRow({ mailbox: { ...mailbox('refused'), refusal }, source: 'Example', usesClientPassword: false, desktop: true, onChanged: vi.fn() })
    const html = renderToStaticMarkup(tree as never)
    expect(html).toContain('Your mailbox uses a client-only password. Enter it here.')
    expect(html).not.toContain(DEFAULT_MAIL_REFUSAL_TEXT)
    const link = nodes(tree).find(node => node.type === 'button' && text(node).includes('How to get it'))
    link.props.onClick()
    expect(api.openExternal).toHaveBeenCalledWith('https://help.example.com/client-password')
  })

  it('says a ready mailbox is for the AI and notifications keep the account above', () => {
    const html = renderToStaticMarkup(render({ status: 'ready', usesClientPassword: false }) as never)
    expect(html).toContain('The AI can read and send email with it while you are signed in; notifications still use the account above.')
    expect(html).not.toContain('type="password"')
  })
})

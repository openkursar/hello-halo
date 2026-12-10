/**
 * The confirmation keeps the decision in the card rather than closing its popover.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const env = vi.hoisted(() => ({
  runner: null as any,
  switchSignIn: vi.fn(),
}))

vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useState: (value: any) => env.runner.state(value),
  useRef: (value: any) => env.runner.ref(value),
  useEffect: () => {},
  useId: () => 'confirm-message',
}))
vi.mock('../../../src/renderer/i18n', () => ({
  useTranslation: () => ({ t: (text: string) => text }),
}))
vi.mock('../../../src/renderer/stores/org-sign-in.store', () => ({
  useOrgSignInStore: (select: (value: { switchSignIn: typeof env.switchSignIn }) => unknown) => select({ switchSignIn: env.switchSignIn }),
}))

const { OrgSwitchConfirm } = await import('../../../src/renderer/components/org-sign-in/OrgSwitchConfirm')

class ComponentRunner {
  values: any[] = []
  index = 0
  state(initial: any) {
    const index = this.index++
    if (!(index in this.values)) this.values[index] = typeof initial === 'function' ? initial() : initial
    return [this.values[index], (update: any) => { this.values[index] = typeof update === 'function' ? update(this.values[index]) : update }]
  }
  ref(initial: any) { const index = this.index++; this.values[index] ??= { current: initial }; return this.values[index] }
  render(component: () => any) { this.index = 0; env.runner = this; return component() }
}

function nodes(tree: any): any[] {
  if (!tree || typeof tree !== 'object') return []
  if (typeof tree.type === 'function') return nodes(tree.type(tree.props))
  return [tree, ...[tree.props?.children].flat(Infinity).flatMap(nodes)]
}
function textOf(node: any): string {
  return [node?.props?.children].flat(Infinity).map(child => typeof child === 'string' ? child : child && typeof child === 'object' ? textOf(child) : '').join('')
}
const button = (tree: any, label: string) => nodes(tree).find(node => node.type === 'button' && textOf(node) === label)

describe('asking before switching the sign-in method', () => {
  let runner: ComponentRunner
  const onCancel = vi.fn()
  const onComplete = vi.fn()
  const draw = () => runner.render(() => OrgSwitchConfirm({ onCancel, onComplete }))

  beforeEach(() => {
    vi.clearAllMocks()
    runner = new ComponentRunner()
  })

  it('says what pauses and offers Cancel and Sign out and switch', () => {
    const tree = draw()
    expect(textOf(tree)).toContain('Switching sign-in signs you out first.')
    expect(button(tree, 'Cancel')).toBeTruthy()
    expect(button(tree, 'Sign out and switch')).toBeTruthy()
  })

  it('changes nothing on Cancel', () => {
    button(draw(), 'Cancel').props.onClick()
    expect(onCancel).toHaveBeenCalledOnce()
    expect(onComplete).not.toHaveBeenCalled()
    expect(env.switchSignIn).not.toHaveBeenCalled()
  })

  it('switches only on confirmation and dismisses the question when the attempt ends', async () => {
    let finish!: () => void
    env.switchSignIn.mockReturnValue(new Promise<void>(resolve => { finish = resolve }))
    button(draw(), 'Sign out and switch').props.onClick()
    expect(env.switchSignIn).toHaveBeenCalledOnce()
    expect(button(draw(), 'Cancel').props.disabled).toBe(true)
    expect(onComplete).not.toHaveBeenCalled()
    finish()
    await vi.waitFor(() => expect(onComplete).toHaveBeenCalledOnce())
    expect(onCancel).not.toHaveBeenCalled()
  })
})

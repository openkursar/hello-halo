import { afterEach, describe, expect, it, vi } from 'vitest'

const screen = vi.hoisted(() => ({
  values: [] as unknown[], index: 0, unmount: () => {}, scan: (_text: string) => {},
}))
vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useState: (initial: unknown) => {
    const index = screen.index++
    if (!(index in screen.values)) screen.values[index] = typeof initial === 'function' ? initial() : initial
    return [screen.values[index], (value: unknown) => { screen.values[index] = value }]
  },
  useRef: (current: unknown) => screen.values[screen.index++] ??= { current },
  useCallback: (fn: unknown) => fn,
  useLayoutEffect: (effect: () => () => void) => { screen.unmount = effect() },
}))
vi.mock('html5-qrcode', () => ({ Html5Qrcode: class {
  start(_camera: unknown, _options: unknown, scan: (text: string) => void) { screen.scan = scan }
  async stop() {}
  clear() {}
} }))
vi.mock('../../../src/renderer/api', async () => ({ api: (await import('../../../src/renderer/api/auth.api')).authApi }))
vi.mock('../../../src/renderer/i18n', () => ({ default: { t: (text: string) => text }, useTranslation: () => ({ t: (text: string) => text }) }))
vi.mock('../../../src/renderer/components/brand/HaloLogo', () => ({ HaloLogo: () => null }))

import { ServerConnect } from '../../../src/renderer/components/setup/ServerConnect'

function nodes(tree: any): any[] {
  if (!tree || typeof tree !== 'object') return []
  return [tree, ...[tree.props?.children].flat(Infinity).flatMap(nodes)]
}

afterEach(() => {
  screen.unmount()
  screen.values = []
  vi.unstubAllGlobals()
})

describe.each(['manual', 'qr'])('adding a device via %s', mode => {
  it.each(['accept', 'change', 'back', 'unmount'])('only activates a confirmed, uncancelled device (%s)', async action => {
    const onServerAdded = vi.fn()
    const render = () => {
      screen.index = 0
      return nodes(ServerConnect({ onServerAdded, onBack: vi.fn() }))
    }
    const click = (label: string) => {
      const button = render().find(node => node.type === 'button' && [node.props.children].flat().includes(label))
      expect(button, label).toBeDefined()
      expect(button.props.disabled, label).not.toBe(true)
      return button.props.onClick()
    }
    const fill = (value: string) => render().find(node => node.type === 'input').props.onChange({ target: { value } })
    let finish!: (response: Response) => void
    const pending = new Promise<Response>(resolve => { finish = resolve })
    const fetcher = vi.fn((url: string, _init: RequestInit) => url.endsWith('/status') ? Promise.resolve(Response.json({ success: true })) : pending)
    vi.stubGlobal('fetch', fetcher)
    if (mode === 'manual') {
      fill(' https://b.test/mount/ ')
      await click('Connect')
      fill('12345678')
      click('Continue')
    } else {
      const scanning = click('Scan QR Code')
      render().find(node => node.props.id === 'qr-scanner-container').ref.current = {}
      await scanning
      screen.scan('https://b.test/mount/?code=12345678')
    }
    const [url, init] = fetcher.mock.calls.at(-1)!
    expect(url).toBe('https://b.test/mount/api/remote/login')
    expect(JSON.parse(String(init.body))).toEqual({ token: '12345678' })
    expect(onServerAdded).not.toHaveBeenCalled()
    if (action === 'change') click('Change')
    if (action === 'back') click('Back')
    if (action === 'unmount') screen.unmount()
    expect(init.signal?.aborted).toBe(action !== 'accept')
    // A transport may still resolve a response whose cancellation crossed its arrival.
    finish(Response.json({ success: true }))
    await new Promise(resolve => setImmediate(resolve))
    if (action === 'accept') {
      expect(onServerAdded).toHaveBeenCalledOnce()
      expect(onServerAdded).toHaveBeenCalledWith({ url: 'https://b.test/mount', name: 'b.test', token: '12345678' })
    } else expect(onServerAdded).not.toHaveBeenCalled()
  })
})

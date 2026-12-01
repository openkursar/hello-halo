/**
 * Using an image in an AI reply: clicking it opens the full-screen viewer
 * that images people send already use, an image inside a link follows the
 * link, the hover action saves a web image or shows a local file in its
 * folder, and an image that cannot load turns into its text.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

const env = vi.hoisted(() => ({
  runner: null as any,
  desktop: true,
  showInFolder: vi.fn(),
}))

vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useState: (value: any) => env.runner.state(value),
}))
vi.mock('../../../src/renderer/i18n', () => ({
  useTranslation: () => ({ t: (text: string) => text }),
}))
vi.mock('../../../src/renderer/api', () => ({ api: { showArtifactInFolder: env.showInFolder } }))
vi.mock('../../../src/renderer/api/transport', () => ({ isElectron: () => env.desktop }))
vi.mock('../../../src/renderer/components/chat/ImageViewer', () => ({ ImageViewer: () => null }))

import { MarkdownImage } from '../../../src/renderer/components/chat/MarkdownImage'
import { ImageViewer } from '../../../src/renderer/components/chat/ImageViewer'

class ComponentRunner {
  values: any[] = []
  index = 0
  state(initial: any) {
    const index = this.index++
    if (!(index in this.values)) this.values[index] = typeof initial === 'function' ? initial() : initial
    return [this.values[index], (update: any) => { this.values[index] = typeof update === 'function' ? update(this.values[index]) : update }]
  }
  render(component: () => any) { this.index = 0; env.runner = this; return component() }
}

function nodes(tree: any): any[] {
  if (!tree || typeof tree !== 'object') return []
  return [tree, ...[tree.props?.children].flat(Infinity).flatMap(nodes)]
}

function mount(src: string, alt = 'Chart') {
  const runner = new ComponentRunner()
  const draw = () => runner.render(() => MarkdownImage({ src, alt }))
  return { draw }
}

const image = (tree: any) => nodes(tree).find(node => node.type === 'img')
const action = (tree: any) => nodes(tree).find(node => node.type === 'button')
const viewer = (tree: any) => nodes(tree).find(node => node.type === ImageViewer)
const click = (insideLink = false) => ({
  currentTarget: { parentElement: { closest: () => (insideLink ? {} : null) } },
  preventDefault: vi.fn(),
  stopPropagation: vi.fn(),
})

beforeEach(() => {
  env.desktop = true
  env.showInFolder.mockReset()
})

describe('clicking an image in a reply', () => {
  it('opens a local image full screen in the shared viewer, and closes it again', () => {
    const view = mount('C:\\Users\\me\\shot.png')
    expect(viewer(view.draw())).toBeUndefined()
    image(view.draw()).props.onClick(click())
    const opened = viewer(view.draw())
    expect(opened.props.images).toEqual([expect.objectContaining({ url: 'halo-file:///C%3A/Users/me/shot.png', name: 'Chart', data: '' })])
    opened.props.onClose()
    expect(viewer(view.draw())).toBeUndefined()
  })

  it('opens a web image full screen too', () => {
    const view = mount('https://example.com/web.png')
    image(view.draw()).props.onClick(click())
    expect(viewer(view.draw()).props.images[0].url).toBe('https://example.com/web.png')
  })

  it('follows the link instead when the image sits inside one', () => {
    const view = mount('https://example.com/badge.png')
    image(view.draw()).props.onClick(click(true))
    expect(viewer(view.draw())).toBeUndefined()
  })
})

describe('the hover action', () => {
  it('shows a local image in its folder without opening the viewer', () => {
    const view = mount('file:///tmp/shots/chart.png')
    const event = click()
    action(view.draw()).props.onClick(event)
    expect(env.showInFolder).toHaveBeenCalledWith('/tmp/shots/chart.png')
    expect(event.stopPropagation).toHaveBeenCalled()
    expect(viewer(view.draw())).toBeUndefined()
  })

  it('saves a web image, and opens it in the browser when it cannot be read', async () => {
    const created: any[] = []
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:saved')
    vi.spyOn(URL, 'revokeObjectURL').mockReturnValue(undefined)
    vi.spyOn(console, 'warn').mockReturnValue(undefined)
    vi.stubGlobal('document', { createElement: () => { const link = { click: vi.fn() } as any; created.push(link); return link } })
    const open = vi.fn()
    vi.stubGlobal('window', { open })
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, blob: async () => ({ type: 'image/webp' }) })))

    const view = mount('https://example.com/assets/chart')
    action(view.draw()).props.onClick(click())
    await vi.waitFor(() => expect(created[0]?.click).toHaveBeenCalled())
    expect(created[0].download).toBe('chart.webp')

    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch') }))
    action(view.draw()).props.onClick(click())
    await vi.waitFor(() => expect(open).toHaveBeenCalledWith('https://example.com/assets/chart', '_blank'))
    expect(env.showInFolder).not.toHaveBeenCalled()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })
})

describe('an image that cannot be shown', () => {
  it('turns into its text when it fails to load, never a broken image', () => {
    const view = mount('http://example.com/blocked.png', 'Blocked chart')
    image(view.draw()).props.onError()
    const tree = view.draw()
    expect(image(tree)).toBeUndefined()
    expect(tree.props.children).toBe('Blocked chart')
  })

  it('is its text on remote web and mobile, where this computer\u2019s files cannot be read', () => {
    env.desktop = false
    const tree = mount('/tmp/shots/chart.png').draw()
    expect(image(tree)).toBeUndefined()
    expect(tree.props.children).toBe('Chart')
  })

  it('shows nothing when it has no text either', () => {
    env.desktop = false
    expect(mount('/tmp/shots/chart.png', '').draw()).toBeNull()
  })
})

/**
 * A tool result whose images were saved as files: the desktop app shows the
 * image from its file; remote web and mobile show one line naming it and its
 * size. Other outputs, older base64 ones included, render as before.
 */

import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it } from 'vitest'
import { ToolResultViewer } from '../../../src/renderer/components/chat/tool-result/ToolResultViewer'
import '../../../src/renderer/i18n'

const saved = JSON.stringify([{ type: 'image_file', path: '/data/space/conv.images/0123456789abcdef.png', media_type: 'image/png', bytes: 1536 }])

function render(output: string, toolInput?: Record<string, unknown>) {
  return renderToStaticMarkup(createElement(ToolResultViewer, { toolName: 'Read', toolInput, output }))
}

afterEach(() => {
  delete (globalThis as { window?: unknown }).window
})

describe('tool result images', () => {
  it('shows the saved image from its file on the desktop', () => {
    (globalThis as { window?: unknown }).window = { halo: {} }
    const html = render(saved, { file_path: '/Users/me/shot.png' })
    expect(html).toContain('data-testid="tool-result-images"')
    expect(html).toContain('src="halo-file:///data/space/conv.images/0123456789abcdef.png"')
    expect(html).not.toContain('image_file')
  })

  it('names the image and its size on one line where files cannot be read', () => {
    const html = render(saved, { file_path: '/Users/me/shot.png' })
    expect(html).toContain('shot.png')
    expect(html).toContain('1.5 KB')
    expect(html).not.toContain('<img')
  })

  it('keeps the text of a result that has a caption', () => {
    const html = render(JSON.stringify([{ type: 'text', text: 'Page captured' }, JSON.parse(saved)[0]]))
    expect(html).toContain('Page captured')
    expect(html).toContain('1.5 KB')
    expect(html).not.toContain('image_file')
  })

  it('keeps text and images in the order the tool returned them', () => {
    (globalThis as { window?: unknown }).window = { halo: {} }
    const image = (hash: string) => ({ type: 'image_file', path: `/data/space/conv.images/${hash}.png`, media_type: 'image/png', bytes: 10 })
    const html = render(JSON.stringify([
      { type: 'text', text: 'Caption A' }, image('aaaaaaaaaaaaaaaa'),
      { type: 'text', text: 'Caption B' }, image('bbbbbbbbbbbbbbbb'),
    ]))
    expect(html.match(/<img\b/g)).toHaveLength(2)
    const order = [
      'Caption A', 'src="halo-file:///data/space/conv.images/aaaaaaaaaaaaaaaa.png"',
      'Caption B', 'src="halo-file:///data/space/conv.images/bbbbbbbbbbbbbbbb.png"',
    ].map(marker => html.indexOf(marker))
    expect(order.every(at => at >= 0)).toBe(true)
    expect([...order].sort((a, b) => a - b)).toEqual(order)
  })

  it.each([true, false])('keeps audio in place without loading media or displaying paths (desktop: %s)', desktop => {
    if (desktop) (globalThis as { window?: unknown }).window = { halo: {} }
    const html = render(JSON.stringify([
      { type: 'text', text: 'First caption' },
      { type: 'audio_file', path: '/data/chat.images/0123456789abcdef.wav', media_type: 'audio/wav', bytes: 2048 },
      JSON.parse(saved)[0], { type: 'text', text: 'Last caption' },
    ]))
    const positions = ['First caption', 'tool-result-audio', '2 KB', desktop ? '<img' : '1.5 KB', 'Last caption'].map(marker => html.indexOf(marker))
    expect(positions.every((at, index) => at >= 0 && (!index || at > positions[index - 1]))).toBe(true)
    expect(html).not.toContain('.wav')
    expect(html).not.toContain('<audio')
    expect(render(JSON.stringify([{ type: 'audio', data: 'c2VjcmV0', mimeType: 'audio/mpeg' }]))).not.toContain('c2VjcmV0')
  })

  it('shows nested track and named file metadata without treating them as recordings', () => {
    for (const track of [{ type: 'audio', data: { codec: 'aac', track: 1, duration: 12 } }, { type: 'audio_file', name: 'meeting', duration: 12 }]) {
      const html = render(JSON.stringify([track]))
      expect(html).toContain('duration')
      expect(html).not.toContain('tool-result-audio')
    }
  })

  it('shows a track inventory as ordinary output, even alongside actual audio', () => {
    const track = { type: 'audio', codec: 'aac', track: 1, duration: 12 }
    const plain = render(JSON.stringify([track]))
    expect(plain).toContain('aac')
    expect(plain).not.toContain('tool-result-audio')
    const mixed = render(`  ${JSON.stringify([track, { type: 'audio', source: { type: 'base64', data: 'c2VjcmV0' } },
      { type: 'text', text: 'End of inventory' }], null, 2)}`)
    expect(mixed).toContain('aac')
    expect(mixed).toContain('tool-result-audio')
    expect(mixed).toContain('End of inventory')
    expect(mixed).not.toContain('c2VjcmV0')
  })

  it('reads as text a reference outside the folders Halo saves images in', () => {
    (globalThis as { window?: unknown }).window = { halo: {} }
    const elsewhere = JSON.stringify([{ type: 'image_file', path: '/Users/me/0123456789abcdef.png', media_type: 'image/png', bytes: 10 }])
    const html = render(elsewhere)
    expect(html).toContain('/Users/me/0123456789abcdef.png')
    expect(html).not.toContain('data-testid="tool-result-images"')
    expect(html).not.toMatch(/<img\b|halo-file:/)
  })

  it('renders an older base64 output as it always did', () => {
    const old = JSON.stringify([{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' } }])
    const html = render(old)
    expect(html).not.toContain('data-testid="tool-result-images"')
    expect(html).toContain('aGVsbG8=')
  })
})

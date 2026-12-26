/**
 * Images written in an AI reply: which ones are shown and where they load
 * from. A web image loads as written; a file on this computer loads through
 * `halo-file://` on the desktop and is shown as its text where files cannot
 * be read; everything else is shown as its text, never as a broken image.
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const env = vi.hoisted(() => ({ desktop: true, fileLinks: false }))

vi.mock('../../../src/renderer/i18n', () => ({
  default: { t: (text: string) => text },
  useTranslation: () => ({ t: (text: string) => text, i18n: { language: 'en' } }),
}))
vi.mock('../../../src/renderer/api', () => ({ api: { isRemoteMode: () => !env.desktop, showArtifactInFolder: vi.fn() } }))
vi.mock('../../../src/renderer/api/transport', () => ({ isElectron: () => env.desktop }))
vi.mock('../../../src/renderer/components/chat/cross-conversation', () => ({ ConversationReferenceLink: () => null }))
vi.mock('../../../src/renderer/components/references', async () => {
  const marking = await vi.importActual<typeof import('../../../src/renderer/components/references/file-mentions')>('../../../src/renderer/components/references/file-mentions')
  return {
    fileLinkHandlers: () => ({}),
    rehypeFileMentions: marking.rehypeFileMentions,
    rehypeLocalFileLinks: marking.rehypeLocalFileLinks,
    rehypeRestoreFileLinks: marking.rehypeRestoreFileLinks,
    useFileLinkOptions: () => (env.fileLinks ? { spaceId: 'space-1' } : null),
    useFileMentionLinks: () => undefined,
  }
})

import { localImagePath, replyImageSource } from '../../../src/renderer/lib/markdown-images'
import { MarkdownRenderer } from '../../../src/renderer/components/chat/MarkdownRenderer'

function render(content: string, mode: 'static' | 'streaming' = 'static'): string {
  return renderToStaticMarkup(createElement(MarkdownRenderer, { content, mode }))
}

const imageSources = (html: string) => [...html.matchAll(/<img [^>]*src="([^"]*)"/g)].map(match => match[1].replace(/&amp;/g, '&'))

beforeEach(() => {
  env.desktop = true
  env.fileLinks = false
})

describe('where a reply image loads from', () => {
  const cases: Array<[string, string, string | null]> = [
    ['a web image', 'https://example.com/chart.png', 'https://example.com/chart.png'],
    ['a plain-http web image (left to the window policy)', 'http://example.com/chart.png', 'http://example.com/chart.png'],
    ['a Mac absolute path', '/tmp/shots/chart.png', 'halo-file:///tmp/shots/chart.png'],
    ['a Mac path with an encoded space and CJK name', '/Users/me/Desktop/%E6%88%AA%E5%9B%BE%20one.png', 'halo-file:///Users/me/Desktop/%E6%88%AA%E5%9B%BE%20one.png'],
    ['a Windows path', 'C:\\Users\\me\\shot.png', 'halo-file:///C%3A/Users/me/shot.png'],
    ['a Windows path with forward slashes', 'C:/Users/me/shot.png', 'halo-file:///C%3A/Users/me/shot.png'],
    ['a Windows path as Markdown encodes it', 'C:%5CUsers%5Cme%5Cshot.png', 'halo-file:///C%3A/Users/me/shot.png'],
    ['a local file URL', 'file:///tmp/chart.png', 'halo-file:///tmp/chart.png'],
    ['a localhost file URL', 'file://localhost/tmp/chart.png', 'halo-file:///tmp/chart.png'],
    ['a Windows file URL', 'file:///C:/Users/me/shot.png', 'halo-file:///C%3A/Users/me/shot.png'],
    ['a file URL on another host', 'file://server/share/shot.png', null],
    ['a Windows network share', '\\\\server\\share\\shot.png', null],
    ['a network share with forward slashes', '//server/share/shot.png', null],
    ['a network share hidden by encoding', '/%2Fserver/share/shot.png', null],
    ['a relative path', 'shots/chart.png', null],
    ['a home-relative path', '~/Pictures/chart.png', null],
    ['an inline data image', 'data:image/png;base64,AAAA', null],
    ['a script URL', 'javascript:alert(1)', null],
  ]
  for (const [name, src, expected] of cases) {
    it(`desktop: ${name}`, () => {
      expect(replyImageSource(src, true)?.url ?? null).toBe(expected)
    })
  }

  it('loads a local file only when it is plainly an image file', () => {
    for (const ext of ['png', 'jpg', 'JPEG', 'gif', 'webp', 'svg', 'bmp', 'ico', 'avif']) {
      expect(localImagePath(`/tmp/chart.${ext}`)).toBe(`/tmp/chart.${ext}`)
    }
    const refused = [
      '/dev/zero',
      '/dev/random',
      '/tmp/report.pdf',
      '/tmp/chart.png.txt',
      '/dev/zero#.png',
      '/dev/zero?.png',
      '/tmp/chart.png?v=1',
      '/tmp/chart.png#top',
      'file:///dev/zero#.png',
      'file:///tmp/chart.png?x=1',
      '/dev/zero%23.png',
      '/dev/zero%3F.png',
      '/%252F%252Fserver/share/chart.png',
      '/%255C%255Cserver/share/chart.png',
      'C:%255Cshare%255Cchart.png',
      `/${'a'.repeat(400)}.png`,
      `/tmp/${'%41'.repeat(401)}.png`,
    ]
    for (const src of refused) expect([src, localImagePath(src)]).toEqual([src, null])
    const longPath = `/${'a'.repeat(390)}.png`
    expect(localImagePath(longPath)).toBe(longPath)
  })

  it('shows a local image whose file name holds a literal % as its text, since another file would be opened', () => {
    // `chart%20one.png` on disk, written correctly in every form a reply may use.
    for (const src of ['file:///tmp/chart%2520one.png', '/tmp/chart%2520one.png', '/tmp/100%25.png', 'C:%5Ctmp%5Cchart%2520one.png']) {
      expect([src, localImagePath(src)]).toEqual([src, null])
      expect(replyImageSource(src, true)).toBeNull()
    }
    // A plain space, encoded, is an ordinary file name.
    expect(localImagePath('file:///tmp/chart%20one.png')).toBe('/tmp/chart one.png')
    expect(replyImageSource('/tmp/chart%20one.png', true)).toEqual({ url: 'halo-file:///tmp/chart%20one.png', path: '/tmp/chart one.png' })
    expect(localImagePath('/tmp/chart one.png')).toBe('/tmp/chart one.png')
  })

  it('keeps the file path of a local image for showing it in its folder', () => {
    expect(replyImageSource('C:\\Users\\me\\shot.png', true)).toEqual({ url: 'halo-file:///C%3A/Users/me/shot.png', path: 'C:\\Users\\me\\shot.png' })
    expect(localImagePath('file:///tmp/a%20b.png')).toBe('/tmp/a b.png')
  })

  it('remote web and mobile: a local image is shown as its text, a web image still loads', () => {
    for (const src of ['/tmp/chart.png', 'C:\\Users\\me\\shot.png', 'file:///tmp/chart.png']) {
      expect(replyImageSource(src, false)).toBeNull()
    }
    expect(replyImageSource('https://example.com/chart.png', false)).toEqual({ url: 'https://example.com/chart.png' })
  })

  it('leaves the window image policy as it was: plain-http images stay blocked', () => {
    const html = readFileSync(join(__dirname, '../../../src/renderer/index.html'), 'utf8')
    const imgSrc = /img-src ([^;"]*)/.exec(html)?.[1].split(/\s+/) ?? []
    expect(imgSrc).toEqual(["'self'", 'data:', 'blob:', 'halo-file:', 'https:'])
  })
})

describe('reply images in chat Markdown', () => {
  const reply = [
    '![Chart](/tmp/shots/chart.png)',
    '![Windows](<C:\\Users\\me\\shot.png>)',
    '![File URL](file:///tmp/shots/file.png)',
    '<img src="D:\\shots\\raw.png" alt="Raw HTML">',
    '![Web](https://example.com/web.png)',
    '![Inline](data:image/png;base64,AAAA)',
    '![Relative](shots/relative.png)',
    '![Share](//server/share/s.png)',
  ].join('\n\n')

  const desktopSources = [
    'halo-file:///tmp/shots/chart.png',
    'halo-file:///C%3A/Users/me/shot.png',
    'halo-file:///tmp/shots/file.png',
    'halo-file:///D%3A/shots/raw.png',
    'https://example.com/web.png',
  ]

  it('desktop: shows local images through halo-file and web images as written; the rest as text', () => {
    const html = render(reply)
    expect(imageSources(html)).toEqual(desktopSources)
    for (const text of ['Inline', 'Relative', 'Share']) expect(html).toContain(text)
    expect(html).not.toMatch(/src="(file:|data:|[A-Za-z]:|\/\/|shots\/)/)
  })

  it('remote web and mobile: local images are shown as their text, never loaded', () => {
    env.desktop = false
    const html = render(reply)
    expect(imageSources(html)).toEqual(['https://example.com/web.png'])
    for (const text of ['Chart', 'Windows', 'File URL', 'Raw HTML']) expect(html).toContain(text)
    expect(html).not.toContain('halo-file:')
  })

  it('does the same while the reply streams and where file mentions become links', () => {
    expect(imageSources(render(reply, 'streaming'))).toEqual(desktopSources)
    env.fileLinks = true
    expect(imageSources(render(reply))).toEqual(desktopSources)
    expect(imageSources(render(reply, 'streaming'))).toEqual(desktopSources)
  })

  it('adds no action button before an image has loaded (its label and size rules are in reply-image-viewer)', () => {
    const html = render('![Web](https://example.com/web.png)\n\n![Chart](/tmp/shots/chart.png)')
    expect(imageSources(html)).toEqual(['https://example.com/web.png', 'halo-file:///tmp/shots/chart.png'])
    expect(html).not.toContain('<button')
  })

  it('keeps the size and title a reply gives an image, as before', () => {
    const sized = render('<img src="https://example.com/logo.png" width="120" height="40" alt="Logo">')
    expect(sized).toMatch(/<img [^>]*width="120"/)
    expect(sized).toMatch(/<img [^>]*height="40"/)
    const titled = render('![Chart](/tmp/shots/chart.png "Weekly chart")')
    expect(titled).toMatch(/<img [^>]*title="Weekly chart"/)
    expect(titled).toMatch(/<img [^>]*src="halo-file:\/\/\/tmp\/shots\/chart.png"/)
  })

  it('shows a local file that is not plainly an image as its text', () => {
    const html = render('![Zero](/dev/zero#.png)\n\n![Device](/dev/zero)\n\n![Doc](/tmp/report.pdf)\n\n![Percent](file:///tmp/chart%2520one.png)')
    expect(imageSources(html)).toEqual([])
    for (const text of ['Zero', 'Device', 'Doc', 'Percent']) expect(html).toContain(text)
    expect(imageSources(render('![Space](file:///tmp/chart%20one.png)'))).toEqual(['halo-file:///tmp/chart%20one.png'])
  })
})

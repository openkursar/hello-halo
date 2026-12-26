import { beforeEach, describe, it, expect, vi } from 'vitest'
import { homedir } from 'os'
import { mkdirSync, writeFileSync } from 'fs'
import { join, parse } from 'path'
import type { RpcResponse } from '../../../src/shared/rpc/define'

type Handler = (event: unknown, ...args: unknown[]) => Promise<RpcResponse<{ host: string; url: string }>>
const handlers = new Map<string, Handler>()
const clearStorageData = vi.fn(async () => {})
const siteDirs: string[] = []
vi.mock('electron', () => ({
  app: { isPackaged: true, getAppPath: () => join(homedir(), 'app'), getPath: () => join(homedir(), 'app-data') },
  ipcMain: { handle: (channel: string, fn: Handler) => handlers.set(channel, fn), on: vi.fn() },
  protocol: { handle: vi.fn(), registerSchemesAsPrivileged: vi.fn() },
  net: { fetch: vi.fn() },
  session: { defaultSession: { clearStorageData } },
}))
vi.mock('../../../src/main/foundation/config.service', () => ({ getHaloDir: () => join(homedir(), '.halo') }))
vi.mock('../../../src/main/services/space.service', () => ({ getAllSpacePaths: () => siteDirs }))

const { registerCanvasPreviewHandlers } = await import('../../../src/main/ipc/canvas-preview')
registerCanvasPreviewHandlers()
const open = (path: string) => handlers.get('canvas-preview:open')!({}, path)

beforeEach(() => { siteDirs.length = 0 })

describe('canvas-preview:open', () => {
  it.each(['.', '.halo', 'app-data'])('refuses a protected folder (%s) even when registered as a workspace', async name => {
    const dir = join(homedir(), name)
    mkdirSync(dir, { recursive: true })
    siteDirs.push(dir)
    const file = join(dir, 'report.html')
    writeFileSync(file, '<p>')
    expect(await open(file)).toMatchObject({ success: false, error: expect.stringMatching(/preview site/) })
  })

  it('refuses the filesystem root', async () => {
    const root = parse(homedir()).root
    siteDirs.push(root)
    expect(await open(join(root, 'report.html'))).toMatchObject({ success: false, error: expect.stringMatching(/preview site/) })
  })

  it('refuses a relative path before resolving a site', async () => {
    expect(await open('report.html')).toMatchObject({ success: false, error: expect.stringMatching(/absolute file path/) })
  })

  it('serves a workspace file under its own origin and releases only that origin on close', async () => {
    const dir = join(homedir(), 'project')
    mkdirSync(dir)
    siteDirs.push(dir)
    const file = join(dir, 'my report.html')
    writeFileSync(file, '<p>')
    const result = await open(file)
    expect(result).toMatchObject({ success: true, data: { host: expect.stringMatching(/^[a-z0-9]+$/) } })
    const { host, url } = result.data!
    expect(url).toBe(`halo-preview://${host}/my%20report.html`)
    expect(clearStorageData).not.toHaveBeenCalled()
    expect(await handlers.get('canvas-preview:close')!({}, host)).toMatchObject({ success: true })
    expect(clearStorageData).toHaveBeenCalledWith(expect.objectContaining({ origin: `halo-preview://${host}` }))
  })

  it('refuses a file beside a workspace, such as a download', async () => {
    const dir = join(homedir(), 'downloads')
    mkdirSync(dir)
    siteDirs.push(join(homedir(), 'project'))
    writeFileSync(join(dir, 'report.html'), '<p>')
    expect(await open(join(dir, 'report.html'))).toMatchObject({ success: false, error: expect.stringMatching(/preview site/) })
  })
})

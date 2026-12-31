import { randomBytes } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { writeFileSync, existsSync, readdirSync, readFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import express from 'express'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { utilityProcess } from 'electron'
import { registerUsageRoutes } from '../../../../src/main/http/routes/usage.routes'
import { createCsvExports } from '../../../../src/main/services/usage/export'
import { planUsageCsv } from '../../../../src/main/services/usage/query/csv'
import type { CsvJob } from '../../../../src/main/services/usage/query/csv-worker'

vi.mock('electron', () => ({ utilityProcess: { fork: vi.fn() } }))
vi.mock('../../../../src/main/services/usage/query/csv-worker.ts?modulePath', () => ({ default: 'csv-worker' }))

const { write } = vi.hoisted(() => ({ write: vi.fn() }))
vi.mock('../../../../src/main/controllers/usage.controller', () => ({
  planUsageExport: () => plan, writeUsageExport: write, usageReadHandlers: {},
}))
vi.mock('../../../../src/main/http/auth', () => {
  const token = randomBytes(32).toString('hex')
  return { getAccessToken: () => token, validateToken: (candidate: string) => candidate === token }
})

const plan = planUsageCsv({ period: 'month', offset: 0, timezone: 'UTC' })
const deliver = async () => {}

function worker(write: (job: CsvJob, finish: (code: string) => void) => void) {
  const emitter = new EventEmitter()
  const process = Object.assign(emitter, {
    kill: () => { queueMicrotask(() => emitter.emit('exit', 0)); return true },
    postMessage: (job: CsvJob) => write(job, code => emitter.emit('message', code)),
  })
  vi.mocked(utilityProcess.fork).mockImplementationOnce(() => {
    queueMicrotask(() => emitter.emit('spawn'))
    return process as unknown as Electron.UtilityProcess
  })
}

describe('usage CSV export lifetime', () => {
  const exports = createCsvExports(async () => ({ database: 'fixture.db', ledgerId: 'fixture' }))
  beforeEach(() => { vi.clearAllMocks() })

  it.each(['ok', 'USAGE_EXPORT_TOO_LARGE', 'cancel'])('replaces a file only after a complete export (%s)', async outcome => {
    const controller = new AbortController()
    const target = join(globalThis.__HALO_TEST_DIR__, 'existing.csv')
    writeFileSync(target, 'old file')
    worker((job, finish) => {
      writeFileSync(job.output, outcome === 'ok' ? 'new file' : 'partial')
      expect(readFileSync(target, 'utf8')).toBe('old file')
      if (outcome === 'cancel') controller.abort()
      else finish(outcome)
    })
    const result = exports.write(plan, controller.signal, target, deliver)
    if (outcome === 'ok') await result
    else await expect(result).rejects.toThrow(outcome === 'cancel' ? /abort/i : outcome)
    expect(readFileSync(target, 'utf8')).toBe(outcome === 'ok' ? 'new file' : 'old file')
    expect(readdirSync(globalThis.__HALO_TEST_DIR__).filter(file => file.startsWith('.halo-usage-export-'))).toEqual([])
  })

  it('bounds outstanding mobile downloads and removes staged files on expiry or clear', async () => {
    const files: string[] = []
    const snapshot = (job: CsvJob, finish: (code: string) => void) => {
      files.push(job.output)
      writeFileSync(job.output, 'contents')
      finish('ok')
    }
    worker(snapshot)
    worker(snapshot)
    worker(snapshot)
    write.mockImplementation(exports.write)
    const app = express()
    registerUsageRoutes(app, {})
    const server = app.listen(0, '127.0.0.1')
    try {
      await once(server, 'listening')
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/usage`
      const issue = async () => (await fetch(`${base}/export-ticket`, { method: 'POST' })).json()
      const download = (ticket: string) => fetch(`${base}/export-file?ticket=${ticket}`)
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
      const first = await issue()
      const second = await issue()
      expect(await issue()).toEqual({ success: false, error: 'USAGE_EXPORT_BUSY' })
      expect(files.map(file => existsSync(file))).toEqual([true, true])
      await vi.advanceTimersByTimeAsync(120_000)
      vi.useRealTimers()
      await Promise.all(write.mock.results.slice(0, 2).map(result => result.value))
      expect(files.some(file => existsSync(file))).toBe(false)
      expect((await download(first.data.ticket)).status).toBe(401)
      expect((await download(second.data.ticket)).status).toBe(401)
      const next = await issue()
      expect(await (await download(next.data.ticket)).text()).toBe('contents')
      await exports.cancelAll()
      expect((await download(next.data.ticket)).status).toBe(401)
      expect(existsSync(files[2])).toBe(false)
    } finally {
      vi.useRealTimers()
      await exports.cancelAll()
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it('removes the remote staging file even when a transfer breaks after encoding', async () => {
    let file = ''
    worker((job, finish) => { file = job.output; writeFileSync(file, 'contents'); finish('ok') })
    await expect(exports.write(plan, new AbortController().signal, null, async staging => {
      expect(readFileSync(staging, 'utf8')).toBe('contents')
      throw new Error('connection closed')
    })).rejects.toThrow('connection closed')
    expect(existsSync(file)).toBe(false)
  })
})

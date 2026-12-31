import { fork } from 'node:child_process'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { writeFileSync } from 'node:fs'
import { buildSync } from 'esbuild'
import type { WriterJob, WriterReply } from '../../../../src/main/services/usage/ledger/writer-protocol'

const require = createRequire(import.meta.url)
const workers = { writer: 'ledger/write-worker.ts', reader: 'query/read-worker.ts', csv: 'query/csv-worker.ts' }
type WorkerKind = keyof typeof workers
type Fault = 'low-disk' | 'before' | 'after' | 'clear' | 'stall' | 'delete-before' | 'delete-after'
interface Options {
  fault?: Fault
  delay?: number
  observed?: (data: WriterJob) => void
  response?: (reply: WriterReply & { rss: number; cpu: number; elapsed: number }) => void
}

// Electron's parentPort transport is the only substituted API. The production entry, SQLite driver and files are real.
export function prepareWorker(dir: string, kind: WorkerKind) {
  const entry = resolve(__dirname, '../../../../src/main/services/usage', workers[kind])
  const file = join(dir, `${kind}.cjs`)
  const bundle = buildSync({ entryPoints: [entry], platform: 'node', format: 'cjs', bundle: true, write: false,
    external: ['better-sqlite3'], logLevel: 'silent', metafile: true })
  for (const resource of Object.keys(bundle.metafile.inputs)) {
    if (resource.endsWith('foundation/config.service.ts')) throw new Error('Worker depends on desktop configuration')
  }
  writeFileSync(file, bundle.outputFiles[0].contents)
  return file
}

export function forkWorker(dir: string, kind: WorkerKind, options: Options = {}, file = prepareWorker(dir, kind)) {
  const child = fork(join(__dirname, 'worker-port.cjs'), [file, options.fault ?? '', String(options.delay ?? 0)], {
    env: { ...process.env, HOME: dir, USERPROFILE: dir, HALO_DATA_DIR: dir,
      NODE_PATH: resolve(require.resolve('better-sqlite3/package.json'), '../..') },
    serialization: 'advanced', execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  })
  if (options.response) child.on('message', options.response)
  return Object.assign(child, { postMessage(data: WriterJob) {
    options.observed?.(data)
    child.send(data)
  } }) as unknown as Electron.UtilityProcess
}

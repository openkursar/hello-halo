// Check the full test project, including files outside the diff. Existing
// diagnostics on the PR base must not mask a new one with the same TS code.
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'

const compiler = resolve('node_modules/typescript/bin/tsc')
const base = process.argv[2]
if (!base) throw new Error('Expected the base checkout path')

function diagnostics(cwd) {
  const result = spawnSync(process.execPath, [compiler, '-p', 'tsconfig.test.json', '--noEmit', '--pretty', 'false'], {
    cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'inherit'],
  })
  if (result.error) throw result.error
  if (result.status === 0) return []
  const messages = result.stdout.trim().split(/\r?\n(?=\S)/)
  if (result.status !== 2 || messages.some(message => !/^.+\(\d+,\d+\): error TS\d+:/.test(message))) {
    throw new Error(`TypeScript failed in ${cwd} (${result.status ?? result.signal}): ${result.stdout}`)
  }
  return messages.map(message => message.replaceAll(resolve(cwd), '<root>').replaceAll(process.cwd(), '<root>'))
}

const current = diagnostics(process.cwd())
const existing = current.length ? diagnostics(base) : []
console.log(`Full test project: ${current.length} diagnostics on this revision, ${existing.length} compared from the base`)
const key = message => message.replace(/\(\d+,\d+\): error TS/, ': error TS')
const remaining = existing.map(key)
for (const message of current) {
  const index = remaining.indexOf(key(message))
  if (index >= 0) remaining.splice(index, 1)
  else {
    console.error(message)
    process.exitCode = 1
  }
}

/**
 * pi is an experimental engine carried beside the main line: nothing outside
 * its adapter may depend on it, so it can fail, go missing from a build, or be
 * deleted without touching any other feature. The main line reaches it at
 * three registration points only, and the two that run at startup load it
 * lazily so an unselected pi costs nothing (there is no bundled runtime to
 * miss — the engine runs the user's local install, so removal is pure code).
 */

import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync } from 'fs'
import path from 'path'

const ROOT = path.resolve(__dirname, '../../../../..')
const SRC = path.join(ROOT, 'src')
const PI_ADAPTER = path.join(SRC, 'main', 'services', 'agent', 'pi')

/** File (relative to src/) → how it may import the adapter. */
const ALLOWED: Record<string, { specifier: string; dynamic: boolean }[]> = {
  'main/services/agent/capabilities.ts': [{ specifier: './pi/capabilities', dynamic: false }],
  'main/services/agent/resolved-sdk.ts': [{ specifier: './pi', dynamic: true }],
  'main/services/agent/engine-availability.ts': [{ specifier: './pi/resolve', dynamic: true }],
}

const IMPORT_PATTERN = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)['"]([^'"]+)['"]/g

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) return full === PI_ADAPTER ? [] : sourceFiles(full)
    return /\.(ts|tsx)$/.test(entry.name) ? [full] : []
  })
}

/** Whether an import specifier references the pi adapter (path-boundary match). */
function isPiImport(specifier: string): boolean {
  return specifier === './pi'
    || specifier.startsWith('./pi/')
    || specifier.endsWith('/pi')
    || specifier.includes('/pi/')
}

interface PiImport {
  file: string
  specifier: string
  dynamic: boolean
}

function findPiImports(): PiImport[] {
  const found: PiImport[] = []
  const seen = new Set<string>()
  for (const file of sourceFiles(SRC)) {
    const text = readFileSync(file, 'utf-8')
    for (const match of text.matchAll(IMPORT_PATTERN)) {
      const specifier = match[1]
      if (!isPiImport(specifier)) continue
      // The match text carries the keyword (`import(` vs `from`), which is
      // what distinguishes a dynamic import from a static one. A file may
      // import the adapter twice (re-export + local use); the boundary is
      // about which files and how, so duplicates collapse.
      const dynamic = /\bimport\s*\(|\brequire\s*\(/.test(match[0])
      const relative = path.relative(SRC, file).split(path.sep).join('/')
      const key = `${relative} :: ${specifier} :: ${dynamic ? 'dynamic' : 'static'}`
      if (seen.has(key)) continue
      seen.add(key)
      found.push({
        file: relative,
        specifier,
        dynamic,
      })
    }
  }
  return found
}

describe('pi adapter boundary', () => {
  it('the adapter subtree contains its vocabulary', () => {
    expect(readdirSync(PI_ADAPTER).sort()).toEqual([
      'capabilities.ts',
      'event-normalizer.ts',
      'index.ts',
      'module.ts',
      'options.ts',
      'resolve.ts',
      'routing.ts',
      'session-adapter.ts',
      'tools.ts',
      'transport',
      'types.ts',
    ])
  })

  it('only the registration points import the adapter', () => {
    const imports = findPiImports()
    const violations = imports.filter(entry => {
      const allowed = ALLOWED[entry.file] ?? []
      return !allowed.some(
        rule => rule.specifier === entry.specifier && rule.dynamic === entry.dynamic
      )
    })
    expect(violations).toEqual([])
  })

  it('the registration points import exactly what is allowed (footprint is current)', () => {
    const imports = findPiImports()
    const actual = imports
      .map(entry => `${entry.file} :: ${entry.specifier} :: ${entry.dynamic ? 'dynamic' : 'static'}`)
      .sort()
    const expected = Object.entries(ALLOWED)
      .flatMap(([file, rules]) => rules.map(rule => `${file} :: ${rule.specifier} :: ${rule.dynamic ? 'dynamic' : 'static'}`))
      .sort()
    expect(actual).toEqual(expected)
  })

  it('pi is never a fallback engine', () => {
    const text = readFileSync(path.join(SRC, 'main', 'services', 'agent', 'resolved-sdk.ts'), 'utf-8')
    const order = /const FALLBACK_ORDER: EngineId\[\] = \[([^\]]*)\]/.exec(text)
    expect(order).not.toBeNull()
    const engines = order![1].split(',').map((entry) => entry.trim().replace(/['"]/g, '')).filter(Boolean)
    expect(engines).not.toContain('pi')
  })
})

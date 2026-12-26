/**
 * Guards for main-process resource rules:
 *
 * - Resource numbers come from the health sampler only: no other module reads
 *   process/system memory to decide anything.
 * - User transcripts (JSONL) are never read whole with readFileSync.
 * - Streaming agent events reach clients only through the shared visibility
 *   rule (shared/agent-event-visibility), on IPC and WebSocket alike.
 * - Engine sessions are created under the session budget: resident ones by the
 *   engine's limit, transient automation ones after admitTransientSession.
 */

import ts from 'typescript'
import { describe, it, expect } from 'vitest'
import { findMatches, formatMatches, listSourceFiles, readSource } from './lib/source-scan'

const MAIN_FILES = listSourceFiles('src/main')

/** Code lines only: drop line and block comment lines. */
function codeMatches(files: readonly string[], pattern: RegExp) {
  return findMatches(files, pattern).filter((m) => !/^(\/\/|\*|\/\*)/.test(m.text))
}

describe('health sampling is the single resource truth', () => {
  const ALLOWED: Record<string, string> = {
    // Developer-mode performance monitor (DevTools panel); displays numbers, decides nothing.
    'src/main/services/perf/perf.service.ts': 'developer display only',
  }

  it('reads process/system memory only inside services/health', () => {
    const offenders = codeMatches(MAIN_FILES, /process\.memoryUsage\(|\.getAppMetrics\(|\bfreemem\(|getSystemMemoryInfo\(/)
      .filter((m) => !m.file.startsWith('src/main/services/health/') && !(m.file in ALLOWED))
    expect(offenders, formatMatches(offenders)).toEqual([])
  })
})

describe('transcripts are never read whole', () => {
  function constCall(statement: ts.Statement, name: string): ts.CallExpression | undefined {
    if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) return
    const [declaration] = statement.declarationList.declarations
    if (!ts.isIdentifier(declaration.name) || declaration.name.text !== name) return
    const value = declaration.initializer
    if (value && ts.isCallExpression(value)) return value
  }

  // A registration is two hex digests and a colon. Check the size of the same
  // registry entry before the read; a nearby check on another path proves nothing.
  function readsFixedRegistration(call: ts.CallExpression): boolean {
    const [path] = call.arguments
    const statement = call.parent
    if (!path || !ts.isIdentifier(path) || !ts.isReturnStatement(statement) || !ts.isBlock(statement.parent)) return false
    const body = statement.parent.statements
    const index = body.indexOf(statement)
    if (index < 3) return false
    const guard = body[index - 1]
    if (!ts.isIfStatement(guard) || !ts.isThrowStatement(guard.thenStatement)) return false
    const check = guard.expression
    const size = ts.isBinaryExpression(check) && check.operatorToken.kind === ts.SyntaxKind.BarBarToken ? check.right : check
    if (!ts.isBinaryExpression(size) || size.operatorToken.kind !== ts.SyntaxKind.ExclamationEqualsEqualsToken
      || size.right.getText() !== '129n' || !ts.isPropertyAccessExpression(size.left) || size.left.name.text !== 'size') return false

    const prior = body.slice(0, index - 1)
    const info = size.left.expression.getText()
    const stat = prior.map(s => constCall(s, info)).find(Boolean)
    const entry = prior.map(s => constCall(s, path.text)).find(Boolean)
    return stat?.expression.getText() === 'stat' && stat.arguments[0]?.getText() === path.text
      && entry?.expression.getText() === 'join' && entry.arguments.length === 2
      && entry.arguments[0].getText() === 'registry()' && ts.isIdentifier(entry.arguments[1])
  }

  function uncheckedReads(file: string, source = readSource(file)): string[] {
    if (!source.includes('.jsonl') || !source.includes('readFileSync')) return []
    const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
    const offenders: string[] = []
    function visit(node: ts.Node) {
      if (ts.isCallExpression(node) && /\breadFileSync$/.test(node.expression.getText())) {
        const sessionMap = file === 'src/main/apps/runtime/session-store.ts'
          && node.parent.getText() === "raw = readFileSync(filePath, 'utf8')"
        if (!sessionMap && !readsFixedRegistration(node)) {
          const line = tree.getLineAndCharacterOfPosition(node.getStart()).line + 1
          offenders.push(`${file}:${line} ${node.getText()}`)
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(tree)
    return offenders
  }

  it('rejects unbounded synchronous reads in modules that handle transcripts', () => {
    expect(MAIN_FILES.flatMap(file => uncheckedReads(file))).toEqual([])
  })

  it('does not let a registration check cover another path or an unbounded read', () => {
    const scan = (target: string, condition: string) => uncheckedReads('fixture.ts', `
      const journal = 'session.jsonl'
      function read(id: string) {
        const entry = join(registry(), id)
        const metadata = stat(entry)
        if (${condition}) throw new Error()
        return fs.readFileSync (${target}, 'utf8')
      }
    `)
    expect(scan('entry', 'metadata.size !== 129n')).toEqual([])
    expect(scan('journal', 'metadata.size !== 129n')).toHaveLength(1)
    expect(scan('entry', 'metadata.size < 129n')).toHaveLength(1)
    expect(scan('entry', 'other.size !== 129n')).toHaveLength(1)
  })
})

describe('streaming agent events go through the visibility rule', () => {
  it('only ipc/agent.ts forwards engine events to the renderer, and it applies the rule first', () => {
    const forwarders = codeMatches(MAIN_FILES, /\bonAgentEvent\(/)
      .filter((m) => m.file.startsWith('src/main/ipc/') || m.file.startsWith('src/main/http/'))
    expect(forwarders.map((m) => m.file)).toEqual(['src/main/ipc/agent.ts'])

    const source = readSource('src/main/ipc/agent.ts')
    const body = source.slice(source.indexOf('onAgentEvent((e)'), source.indexOf('onAgentBroadcast((e)'))
    expect(body.indexOf('shouldDeliverAgentEvent(')).toBeGreaterThan(-1)
    expect(body.indexOf('shouldDeliverAgentEvent(')).toBeLessThan(body.indexOf('webContents.send('))
  })

  it('the WebSocket conversation broadcast applies the same rule', () => {
    const source = readSource('src/main/http/websocket.ts')
    const body = source.slice(source.indexOf('export function broadcastToWebSocket'), source.indexOf('export function broadcastToAll'))
    expect(body).toContain('shouldDeliverAgentEvent(')
    // The only subscription-only path is office peers (joiner nodes), which consume no status events.
    const bare = body.match(/subscriptions\.has\(/g) ?? []
    expect(bare.length).toBeLessThanOrEqual(1)
    if (bare.length) expect(body).toMatch(/credential\?\.type === 'office-member'\s*\?\s*client\.subscriptions\.has\(conversationId\)/)
  })

  it('nothing sends agent:* events to the renderer directly', () => {
    const offenders = codeMatches(MAIN_FILES, /sendToRenderer\(\s*['"`]agent:/)
    expect(offenders, formatMatches(offenders)).toEqual([])
  })
})

describe('engine sessions are created under the session budget', () => {
  const ALLOWED: Record<string, string> = {
    'src/main/services/agent/session-manager.ts': 'resident sessions: enforces the resident limit before creating',
    'src/main/services/api-validator.service.ts': 'one-shot credential validation session, closed immediately',
    'src/main/services/agent/dsh/module.ts': 'engine adapter: its one-shot query() runs over its own session',
  }

  it('a transient automation session is admitted first', () => {
    const creators = codeMatches(MAIN_FILES, /await createSession\(/)
      .filter((m) => !(m.file in ALLOWED))
    expect(creators.map((m) => m.file)).toEqual(['src/main/apps/runtime/execute.ts'])

    const execute = readSource('src/main/apps/runtime/execute.ts')
    const at = execute.indexOf('await createSession(')
    expect(execute.lastIndexOf('admitTransientSession(', at)).toBeGreaterThan(execute.lastIndexOf('\n    } else {', at))
  })

  it('the engine enforces the resident limit right before creating a new session', () => {
    const manager = readSource('src/main/services/agent/session-manager.ts')
    const create = manager.indexOf('// Create new session')
    expect(manager.indexOf('enforceResidentSessionLimit(conversationId)', create)).toBeGreaterThan(create)
    expect(manager.indexOf('enforceResidentSessionLimit(conversationId)', create))
      .toBeLessThan(manager.indexOf('createSession(sdkOptions)', create))
  })
})

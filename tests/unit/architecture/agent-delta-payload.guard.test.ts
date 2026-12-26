/**
 * Shipping the accumulated content with every increment makes IPC and WebSocket
 * traffic quadratic. A separate completion event can carry the full text.
 */

import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { listSourceFiles, readSource } from './lib/source-scan'

const channels = ['agent:thought-delta', 'agent:message']

function deltaPayloads(file: string) {
  const source = readSource(file)
  const payloads: Array<{ location: string; channel: string; keys: Set<string> }> = []
  if (!source.includes('emitAgentEvent')) return payloads

  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest)
  function visit(node: ts.Node) {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'emitAgentEvent') {
      const [channel, , , payload] = node.arguments
      if (channel && ts.isStringLiteralLike(channel) && channels.includes(channel.text)) {
        const location = `${file}:${tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1}`
        if (!payload || !ts.isObjectLiteralExpression(payload)) throw new Error(`Cannot inspect event payload at ${location}`)
        const keys = new Set<string>()
        for (const property of payload.properties) {
          const name = property.name
          if (!name || !(ts.isIdentifier(name) || ts.isStringLiteralLike(name))) {
            throw new Error(`Cannot inspect event property at ${location}: ${property.getText(tree)}`)
          }
          keys.add(name.text)
        }
        payloads.push({ location, channel: channel.text, keys })
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
  return payloads
}

describe('agent delta payload guard', () => {
  const events = listSourceFiles('src/main').flatMap(deltaPayloads)
  const increments = events.filter(event => event.keys.has('delta'))

  it('no delta event also sends accumulated content', () => {
    expect(increments.filter(event => event.keys.has('content')).map(event => event.location)).toEqual([])
  })

  it('finds actual increments on both channels', () => {
    expect(new Set(increments.map(event => event.channel))).toEqual(new Set(channels))
  })
})

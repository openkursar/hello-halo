import { parse } from 'yaml'
import { expect } from 'vitest'

/** Treat Cordis expressions as inert scalars. The runtime, not the test, evaluates them. */
export function cordisPlugins(text: string): Array<{ id: string; name: string }> {
  const rows = parse(text, { customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (value: string) => value }] })
  expect(rows).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: 'agent', name: 'cordis:dsh-agent' }),
    expect.objectContaining({ id: 'sdk-jsonrpc-server', name: 'cordis:halo-sdk-jsonrpc-server' }),
  ]))
  return rows
}

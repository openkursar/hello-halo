/**
 * Collapsing a folder drops its loaded subtree, so the tree's data (rebuilt by
 * react-arborist on every revision) tracks what is open rather than every
 * directory ever expanded in the session. The helpers here also keep a row
 * being named alive through updates and turn it into an ordinary row once the
 * disk has it.
 */

import { describe, it, expect } from 'vitest'
import {
  detachNode,
  fillFolder,
  indexNodes,
  isPendingCreate,
  loadedOrOpenFolderPaths,
  mergeChildren,
  sameListing,
  settleCreated,
  unloadSubtree,
} from '../../../src/renderer/components/artifact/tree-index'
import type { ArtifactTreeNode } from '../../../src/renderer/types'

function node(path: string, type: 'file' | 'folder' = 'file', children?: ArtifactTreeNode[]): ArtifactTreeNode {
  return {
    id: `id:${path}`, name: path.split('/').pop()!, path, relativePath: path, type, extension: '', icon: '',
    depth: 0, children: type === 'folder' ? (children ?? []) : undefined, childrenLoaded: !!children,
  } as ArtifactTreeNode
}

/** A row whose name is still being typed, as the tree makes it. */
function pending(dir: string, type: 'file' | 'folder' = 'file'): ArtifactTreeNode {
  return {
    ...node(`${dir}/temp-1`, type, type === 'folder' ? [] : undefined),
    id: 'temp-1', name: '', relativePath: 'temp-1',
  }
}

describe('unloadSubtree', () => {
  it('drops a loaded subtree from the node and the index', () => {
    const inner = node('/r/a/inner', 'folder', [node('/r/a/inner/x')])
    const a = node('/r/a', 'folder', [inner, node('/r/a/f')])
    const index = new Map<string, ArtifactTreeNode>()
    indexNodes([a], index)
    indexNodes(a.children!, index)
    indexNodes(inner.children!, index)

    expect(unloadSubtree(a, index)).toBe(true)
    expect(a.children).toEqual([])
    expect(a.childrenLoaded).toBe(false)
    expect(Array.from(index.keys())).toEqual(['/r/a'])
  })

  it('forgets an empty listing too, so the next expand lists the folder again', () => {
    const a = node('/r/a', 'folder', [])
    expect(unloadSubtree(a, new Map())).toBe(true)
    expect(a.childrenLoaded).toBe(false)
  })

  it('keeps a subtree with an inline create in progress', () => {
    const a = node('/r/a', 'folder', [pending('/r/a')])
    expect(unloadSubtree(a, new Map())).toBe(false)
    expect(a.children).toHaveLength(1)
  })

  it('is a no-op for a folder that was never loaded', () => {
    expect(unloadSubtree(node('/r/a', 'folder'), new Map())).toBe(false)
  })
})

describe('mergeChildren', () => {
  it('keeps ids and loaded children of folders that survive an update', () => {
    const kept = node('/r/a', 'folder', [node('/r/a/x')])
    const index = new Map<string, ArtifactTreeNode>()
    const merged = mergeChildren([{ ...node('/r/a', 'folder'), id: 'fresh' }, node('/r/b')], [kept, node('/r/gone')], index)

    expect(merged[0].id).toBe('id:/r/a')
    expect(merged[0].children).toBe(kept.children)
    expect(index.has('/r/gone')).toBe(false)
  })

  it('keeps a row still being named in its place and in the index', () => {
    const typing = pending('/r')
    const index = new Map<string, ArtifactTreeNode>([[typing.path, typing]])
    const merged = mergeChildren([node('/r/a'), node('/r/b'), node('/r/new')], [node('/r/a'), typing, node('/r/b')], index)

    expect(merged.map(n => n.name)).toEqual(['a', '', 'b', 'new'])
    expect(merged[1]).toBe(typing)
    expect(index.get(typing.path)).toBe(typing)
  })
})

describe('fillFolder', () => {
  // Stands in for main's cache: the same node objects (and ids) on every fetch.
  function listing(tree: Record<string, ArtifactTreeNode[]>) {
    const calls: string[] = []
    const fetchChildren = async (path: string) => {
      calls.push(path)
      return (tree[path] ?? []).map(n => ({ ...n, children: n.type === 'folder' ? [] : undefined, childrenLoaded: false }))
    }
    return { calls, fetchChildren }
  }

  it('refills a subfolder that stayed open while its parent was collapsed', async () => {
    const a = node('/r/a', 'folder')
    const b = node('/r/a/b', 'folder')
    const { calls, fetchChildren } = listing({ '/r/a': [b, node('/r/a/f')], '/r/a/b': [node('/r/a/b/x')] })
    const open = new Set<string>()
    const isOpen = (id: string) => open.has(id)
    const index = new Map<string, ArtifactTreeNode>([[a.path, a]])

    // Expand A, expand A/B
    await fillFolder('/r/a', fetchChildren, isOpen, index)
    open.add(a.id)
    await fillFolder('/r/a/b', fetchChildren, isOpen, index)
    open.add(b.id)

    // Collapse A: only A closes in the tree's state, B stays open
    open.delete(a.id)
    unloadSubtree(a, index)

    // Expand A again
    calls.length = 0
    await fillFolder('/r/a', fetchChildren, isOpen, index)

    const bAgain = a.children!.find(n => n.path === '/r/a/b')!
    expect(bAgain.childrenLoaded).toBe(true)
    expect(bAgain.children!.map(n => n.path)).toEqual(['/r/a/b/x'])
    expect(index.has('/r/a/b/x')).toBe(true)
    expect(calls).toEqual(['/r/a', '/r/a/b'])
  })

  it('leaves closed subfolders unloaded and the folder untouched when listing fails', async () => {
    const a = node('/r/a', 'folder')
    const { calls, fetchChildren } = listing({ '/r/a': [node('/r/a/b', 'folder')] })
    expect(await fillFolder('/r/a', fetchChildren, () => false, new Map([[a.path, a]]))).toBe(true)
    expect(calls).toEqual(['/r/a'])
    expect(a.children![0].childrenLoaded).toBe(false)

    const c = node('/r/c', 'folder')
    expect(await fillFolder('/r/c', async () => null, () => true, new Map([[c.path, c]]))).toBe(false)
    expect(c.childrenLoaded).toBe(false)
  })

  it('fills the folder the tree holds when the listing arrives, after an update replaced it', async () => {
    const before = node('/r/a', 'folder')
    const index = new Map<string, ArtifactTreeNode>([[before.path, before]])
    const after = node('/r/a', 'folder')
    const filled = await fillFolder('/r/a', async () => {
      index.set(after.path, after)
      return [node('/r/a/x')]
    }, () => false, index)

    expect(filled).toBe(true)
    expect(after.children!.map(n => n.name)).toEqual(['x'])
    expect(before.childrenLoaded).toBe(false)
  })

  it('keeps a listing that reached the folder while it was being fetched', async () => {
    const a = node('/r/a', 'folder')
    const index = new Map<string, ArtifactTreeNode>([[a.path, a]])
    const filled = await fillFolder('/r/a', async () => {
      a.children = [node('/r/a/newer')]
      a.childrenLoaded = true
      return [node('/r/a/older')]
    }, () => false, index)

    expect(filled).toBe(false)
    expect(a.children!.map(n => n.name)).toEqual(['newer'])
  })

  it('still lists an open subfolder of a folder an update filled during the fetch', async () => {
    const a = node('/r/a', 'folder')
    const index = new Map<string, ArtifactTreeNode>([[a.path, a]])
    const tree: Record<string, ArtifactTreeNode[]> = { '/r/a': [node('/r/a/b', 'folder')], '/r/a/b': [node('/r/a/b/x')] }
    const listed = (path: string) => tree[path].map(n => ({ ...n, children: n.type === 'folder' ? [] : undefined, childrenLoaded: false }))
    const filled = await fillFolder('/r/a', async path => {
      if (path === '/r/a') {
        a.children = mergeChildren(listed(path), [], index)
        a.childrenLoaded = true
      }
      return listed(path)
    }, id => id === 'id:/r/a/b', index)

    expect(filled).toBe(true)
    expect(index.get('/r/a/b')!.children!.map(n => n.name)).toEqual(['x'])
  })
})

describe('loadedOrOpenFolderPaths', () => {
  it('lists loaded folders and open ones whose listing failed, parents before children, never closed ones', () => {
    const inner = node('/r/a/inner', 'folder', [node('/r/a/inner/x')])
    const a = node('/r/a', 'folder', [inner, node('/r/a/closed', 'folder'), node('/r/a/failed', 'folder')])
    const index = new Map<string, ArtifactTreeNode>()
    indexNodes([inner, a, ...a.children!], index)
    const isOpen = (id: string) => id === 'id:/r/a/failed'
    expect(loadedOrOpenFolderPaths(index, isOpen)).toEqual(['/r/a', '/r/a/inner', '/r/a/failed'])
  })

  it('leaves out a folder still being named', () => {
    const typing = pending('/r', 'folder')
    expect(loadedOrOpenFolderPaths(new Map([[typing.path, typing]]), () => true)).toEqual([])
  })
})

describe('sameListing', () => {
  const held = [node('/r/a', 'folder'), node('/r/b')]

  it('matches the same entries in any order, ignoring a row still being named', () => {
    expect(sameListing([...held, pending('/r')], [node('/r/b'), node('/r/a', 'folder')])).toBe(true)
    expect(sameListing([], [])).toBe(true)
  })

  it('differs on an added, removed or retyped entry', () => {
    expect(sameListing(held, [...held, node('/r/c')])).toBe(false)
    expect(sameListing(held, [node('/r/a', 'folder')])).toBe(false)
    expect(sameListing(held, [node('/r/a', 'folder'), node('/r/b', 'folder')])).toBe(false)
    expect(sameListing([], [node('/r/a')])).toBe(false)
  })
})

describe('settleCreated', () => {
  it('turns a created folder into an ordinary row that is listed on its first expand', () => {
    const typing = pending('/r', 'folder')
    const siblings = [node('/r/a'), typing]
    const index = new Map<string, ArtifactTreeNode>([[typing.path, typing]])

    settleCreated(typing, '/r/协同管理台 3.0', '/r', siblings, index)

    expect(isPendingCreate(typing)).toBe(false)
    expect(typing).toMatchObject({ path: '/r/协同管理台 3.0', name: '协同管理台 3.0', relativePath: '协同管理台 3.0', childrenLoaded: false, children: [] })
    expect(siblings[1]).toBe(typing)
    expect(index.get('/r/协同管理台 3.0')).toBe(typing)
    expect(index.has('/r/temp-1')).toBe(false)
  })

  it('gives a created file its extension and its path below the space folder, with either separator', () => {
    const typing = { ...pending('C:\\r\\docs'), path: 'C:\\r\\docs/temp-1' }
    settleCreated(typing, 'C:\\r\\docs\\a.md', 'C:\\r', [typing], new Map())
    expect(typing).toMatchObject({ name: 'a.md', extension: 'md', relativePath: 'docs\\a.md' })
  })

  it('only leaves when an update already brought the real row', () => {
    const typing = pending('/r')
    const real = node('/r/a.md')
    const siblings = [typing, real]
    const index = new Map<string, ArtifactTreeNode>([[typing.path, typing], [real.path, real]])

    settleCreated(typing, '/r/a.md', '/r', siblings, index)

    expect(siblings).toEqual([real])
    expect(index.get('/r/a.md')).toBe(real)
    expect(index.has(typing.path)).toBe(false)
  })

  it('does not index a placeholder the tree no longer shows', () => {
    const typing = pending('/r')
    const index = new Map<string, ArtifactTreeNode>([[typing.path, typing]])
    settleCreated(typing, '/r/a.md', '/r', [node('/r/b')], index)
    expect(index.size).toBe(0)
  })
})

describe('detachNode', () => {
  it('takes the row out of its children and the index, leaving another row at its path alone', () => {
    const typing = pending('/r')
    const siblings = [node('/r/a'), typing]
    const index = new Map<string, ArtifactTreeNode>([[typing.path, typing]])
    detachNode(typing, siblings, index)
    expect(siblings.map(n => n.name)).toEqual(['a'])
    expect(index.size).toBe(0)

    const other = node('/r/x')
    const shown = new Map<string, ArtifactTreeNode>([[other.path, other]])
    detachNode({ ...other }, undefined, shown)
    expect(shown.get('/r/x')).toBe(other)
  })
})

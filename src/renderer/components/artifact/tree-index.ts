/**
 * Path index over the file tree's loaded nodes, and in-place operations that
 * keep it consistent. The tree mutates node objects and bumps a revision
 * instead of copying the data.
 */

import type { ArtifactTreeNode } from '../../types'

/** Id prefix of a row whose name is still being typed; nothing is on disk yet. */
export const PENDING_CREATE_PREFIX = 'temp-'
const CREATED_ID_PREFIX = 'created-'

export function isPendingCreate(node: ArtifactTreeNode): boolean {
  return node.id.startsWith(PENDING_CREATE_PREFIX)
}

/** Add direct children to the index (non-recursive — deeper nodes indexed on expand) */
export function indexNodes(nodes: ArtifactTreeNode[], index: Map<string, ArtifactTreeNode>): void {
  for (const node of nodes) {
    index.set(node.path, node)
  }
}

/** Remove a node and its entire expanded subtree from the index */
export function removeSubtreeFromIndex(node: ArtifactTreeNode, index: Map<string, ArtifactTreeNode>): void {
  index.delete(node.path)
  if (node.children) {
    for (const child of node.children) {
      removeSubtreeFromIndex(child, index)
    }
  }
}

function hasPendingCreate(node: ArtifactTreeNode): boolean {
  return (node.children ?? []).some(child => isPendingCreate(child) || hasPendingCreate(child))
}

/** Take a row out of the children it sits in and out of the index. */
export function detachNode(node: ArtifactTreeNode, siblings: ArtifactTreeNode[] | undefined, index: Map<string, ArtifactTreeNode>): void {
  const at = siblings?.indexOf(node) ?? -1
  if (at !== -1) siblings!.splice(at, 1)
  if (index.get(node.path) === node) index.delete(node.path)
}

/**
 * Drop a collapsed folder's listing, empty or not (it is fetched again on
 * expand). Kept when an inline create is still pending inside it. Returns
 * whether anything was dropped.
 */
export function unloadSubtree(node: ArtifactTreeNode, index: Map<string, ArtifactTreeNode>): boolean {
  if (!node.childrenLoaded || hasPendingCreate(node)) return false
  for (const child of node.children ?? []) removeSubtreeFromIndex(child, index)
  node.children = []
  node.childrenLoaded = false
  return true
}

/**
 * Fill the folder at `path` with its fetched children, then fill every
 * returned folder the tree still has open. The tree keeps openness per node
 * id and a re-fetch of a collapsed folder returns the same ids, so a subfolder
 * that was open before its parent collapsed comes back open and must get its
 * children again.
 *
 * The folder filled is the one the index holds when the listing arrives: an
 * update during the fetch may have replaced its node, and one that already
 * filled it carried a newer listing, which is kept — its open subfolders are
 * still filled. `fetchChildren` resolves null when the folder could not be
 * listed. Returns whether the folder or any subfolder was filled.
 */
export async function fillFolder(
  path: string,
  fetchChildren: (path: string) => Promise<ArtifactTreeNode[] | null>,
  isOpen: (id: string) => boolean,
  index: Map<string, ArtifactTreeNode>
): Promise<boolean> {
  const children = await fetchChildren(path)
  if (!children) return false
  const folder = index.get(path)
  if (!folder || folder.type !== 'folder') return false
  let filled = false
  if (!folder.childrenLoaded) {
    folder.children = children
    folder.childrenLoaded = true
    indexNodes(children, index)
    filled = true
  }
  const subfolders = await Promise.all((folder.children ?? [])
    .filter(child => child.type === 'folder' && !child.childrenLoaded && isOpen(child.id))
    .map(child => fillFolder(child.path, fetchChildren, isOpen, index)))
  return filled || subfolders.some(Boolean)
}

/**
 * Folders whose children the tree holds or shows open (an open folder whose
 * listing failed holds none), parents before children, so their listings can
 * be re-fetched and merged top-down.
 */
export function loadedOrOpenFolderPaths(index: Map<string, ArtifactTreeNode>, isOpen: (id: string) => boolean): string[] {
  const paths: string[] = []
  for (const node of index.values()) {
    if (node.type === 'folder' && !isPendingCreate(node) && (node.childrenLoaded || isOpen(node.id))) paths.push(node.path)
  }
  return paths.sort((a, b) => a.length - b.length)
}

/** Whether the tree's children for a folder list the same entries as a fresh listing. */
export function sameListing(held: ArtifactTreeNode[], fresh: ArtifactTreeNode[]): boolean {
  let shown = 0
  const types = new Map<string, ArtifactTreeNode['type']>()
  for (const node of held) {
    if (isPendingCreate(node)) continue
    shown++
    types.set(node.path, node.type)
  }
  return shown === fresh.length && fresh.every(node => types.get(node.path) === node.type)
}

/**
 * Merge incoming children (from watcher or IPC) with existing children.
 * Preserves react-arborist node id (key stability) and expanded folder state.
 * A row still being named is not in any listing and keeps its place.
 * Maintains the path→node index as a side effect.
 */
export function mergeChildren(
  incoming: ArtifactTreeNode[],
  existing: ArtifactTreeNode[],
  index: Map<string, ArtifactTreeNode>
): ArtifactTreeNode[] {
  const existingByPath = new Map(existing.map(n => [n.path, n]))

  // Remove deleted nodes from index
  const incomingPaths = new Set(incoming.map(n => n.path))
  for (const node of existing) {
    if (!incomingPaths.has(node.path) && !isPendingCreate(node)) {
      removeSubtreeFromIndex(node, index)
    }
  }

  const merged = incoming.map(node => {
    const prev = existingByPath.get(node.path)
    if (prev) {
      // Preserve react-arborist key
      node.id = prev.id
      // Preserve expanded state: keep children the user already loaded
      if (prev.childrenLoaded && prev.children) {
        node.children = prev.children
        node.childrenLoaded = prev.childrenLoaded
      }
    }
    index.set(node.path, node)
    return node
  })

  existing.forEach((node, i) => {
    if (isPendingCreate(node)) merged.splice(Math.min(i, merged.length), 0, node)
  })
  return merged
}

/** `path` relative to `root`, or null when it is not below it. */
function relativeTo(root: string, path: string): string | null {
  if (!root || !path.startsWith(root)) return null
  const rest = path.slice(root.length)
  return /^[\\/]/.test(rest) ? rest.slice(1) : null
}

/**
 * An inline create the disk accepted becomes an ordinary row: its real path,
 * name and relative path, not loaded (its first expand lists it) and no longer
 * pending, so a rename renames it and a delete moves it to the Trash. When an
 * update already brought the real row, or the placeholder is no longer shown,
 * the placeholder just leaves.
 */
export function settleCreated(
  placeholder: ArtifactTreeNode,
  createdPath: string,
  workspaceRoot: string,
  siblings: ArtifactTreeNode[] | undefined,
  index: Map<string, ArtifactTreeNode>
): void {
  const shown = index.get(createdPath)
  if (!siblings?.includes(placeholder) || (shown && shown !== placeholder)) {
    detachNode(placeholder, siblings, index)
    return
  }
  if (index.get(placeholder.path) === placeholder) index.delete(placeholder.path)

  const name = createdPath.slice(Math.max(createdPath.lastIndexOf('/'), createdPath.lastIndexOf('\\')) + 1)
  const dot = name.lastIndexOf('.')
  placeholder.id = CREATED_ID_PREFIX + placeholder.id.slice(PENDING_CREATE_PREFIX.length)
  placeholder.path = createdPath
  placeholder.name = name
  placeholder.relativePath = relativeTo(workspaceRoot, createdPath) ?? name
  placeholder.extension = dot > 0 ? name.slice(dot + 1) : ''
  if (placeholder.type === 'folder') {
    placeholder.children = []
    placeholder.childrenLoaded = false
  }
  index.set(createdPath, placeholder)
}

/**
 * Relay UI asset endpoints: `GET /api/remote/ui/manifest` and
 * `GET /api/remote/ui/asset?path=...`.
 *
 * When Halo is reached through a relay, the relay — not the desktop — serves
 * the renderer build to the browser (see relay/PROTOCOL.md, "UI hosting").
 * These read-only endpoints let the relay mirror the build over the tunnel:
 * the manifest lists every file with a SHA-256 and a build version, and the
 * asset endpoint returns one file. Only files the remote surface itself
 * would serve (the built renderer under `root`) are reachable — the same
 * bytes that are already public to remote browsers, so no extra secret is
 * exposed and neither endpoint requires a login token.
 */

import { createHash } from 'crypto'
import { readFile, readdir } from 'fs/promises'
import { extname, join, relative } from 'path'
import type { Request, Response } from 'express'

import { resolveAssetPath } from './renderer-assets'

/** One entry of the manifest: a file inside the renderer build. */
export interface UiManifestEntry {
  path: string
  size: number
  sha256: string
}

/** Full manifest: the build version plus every servable file. */
export interface UiManifest {
  version: string
  files: UiManifestEntry[]
}

async function walk(root: string, dir: string, out: string[]): Promise<void> {
  for (const entry of await readdir(join(root, dir), { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue
    const rel = dir ? `${dir}/${entry.name}` : entry.name
    if (entry.isDirectory()) await walk(root, rel, out)
    else out.push(rel)
  }
}

/** Directory listing may race with a rebuild; callers treat ENOENT as "no manifest yet". */
function isMissing(error: unknown): error is NodeJS.ErrnoException {
  return typeof error === 'object' && error !== null && 'code' in error &&
    (error as NodeJS.ErrnoException).code === 'ENOENT'
}

let cached: { manifest: UiManifest; root: string } | null = null

/**
 * The manifest of the renderer build under `root`. Cached for the process
 * lifetime: the build only changes across app updates. `version` is a digest
 * of all file digests, so the relay can compare with one string.
 */
export async function getUiManifest(root: string): Promise<UiManifest | null> {
  if (cached && cached.root === root) return cached.manifest
  const files: string[] = []
  try {
    await walk(root, '', files)
  } catch (error) {
    if (isMissing(error)) return null
    throw error
  }
  files.sort()
  const entries: UiManifestEntry[] = []
  const digest = createHash('sha256')
  for (const rel of files) {
    const body = await readFile(join(root, rel))
    const sha256 = createHash('sha256').update(body).digest('hex')
    digest.update(sha256)
    entries.push({ path: rel, size: body.length, sha256 })
  }
  const manifest: UiManifest = { version: digest.digest('hex').slice(0, 16), files: entries }
  cached = { manifest, root }
  return manifest
}

/** `GET /api/remote/ui/manifest` — the build version and file list. */
export function serveUiManifest(root: string) {
  return async (_req: Request, res: Response): Promise<void> => {
    try {
      const manifest = await getUiManifest(root)
      if (!manifest) {
        res.status(503).json({ success: false, error: 'Renderer build not available' })
        return
      }
      res.json({ success: true, data: manifest })
    } catch (error) {
      console.error('[HTTP] UI manifest could not be built', { error })
      res.status(500).json({ success: false, error: 'Manifest failed' })
    }
  }
}

/** `GET /api/remote/ui/asset?path=...` — one file of the renderer build. */
export function serveUiAsset(root: string) {
  return async (req: Request, res: Response): Promise<void> => {
    const path = typeof req.query.path === 'string' ? req.query.path : ''
    // resolveAssetPath rejects dot segments, null bytes and traversal, and
    // maps "" to index.html — the same rules the remote static surface uses.
    const file = resolveAssetPath(root, path)
    if (!file || relative(root, file).startsWith('..')) {
      res.status(400).json({ success: false, error: 'Invalid path' })
      return
    }
    try {
      const body = await readFile(file)
      // The build is content-addressed per version as far as the relay is
      // concerned; browsers get their caching from the relay, not here.
      res.setHeader('Cache-Control', 'no-store')
      res.type(extname(file) || 'application/octet-stream')
      res.setHeader('Content-Length', body.length)
      res.end(body)
    } catch (error) {
      if (isMissing(error)) res.status(404).json({ success: false, error: 'No such asset' })
      else {
        console.error('[HTTP] UI asset could not be read', { path, error })
        res.status(500).json({ success: false, error: 'Asset read failed' })
      }
    }
  }
}

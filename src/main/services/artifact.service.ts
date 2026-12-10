/**
 * Artifact Service - Scans and manages files created by the agent
 * Provides real-time artifact discovery and file information
 *
 * PERFORMANCE OPTIMIZED:
 * - Async functions for non-blocking I/O
 * - Lazy loading support for tree view
 * - Integration with artifact-cache.service for file watching
 */

import { statSync, existsSync, realpathSync, readFileSync, writeFileSync, openSync, readSync, closeSync } from 'fs'
import { promises as fsAsync, type Stats } from 'fs'
import { join, extname, basename, dirname, sep, isAbsolute, resolve as resolvePath } from 'path'
import { shell } from 'electron'
import { getTempSpacePath } from '../foundation/config.service'
import { MAX_PREVIEW_DOCUMENT_SIZE, formatPreviewSize } from '../../shared/constants/artifact-preview'
import { getSpace, getSpaceDir } from './space.service'
import { queryFilesViaWorker } from './watcher-host.service'
import type { FileQueryItem, FileQueryResult, ResolvedArtifactPath } from '../../shared/types/artifact'
import {
  listArtifactsTree as listArtifactsTreeCached,
  loadDirectoryChildren,
  ensureSpaceCache,
  retainSpaceCache,
  releaseSpaceCache,
  onArtifactChange,
  reconcileLoadedDirs,
  type CachedArtifact,
  type CachedTreeNode,
  type ArtifactChangeEvent
} from './artifact-cache.service'

export interface Artifact {
  id: string
  spaceId: string
  conversationId: string
  name: string
  type: 'file' | 'folder'
  path: string
  relativePath: string
  extension: string
  icon: string
  createdAt: string
  preview?: string
  size?: number
}

// Get working directory for a space
function getWorkingDir(spaceId: string): string {
  if (spaceId === 'halo-temp') {
    const artifactsDir = join(getTempSpacePath(), 'artifacts')
    return artifactsDir
  }

  const space = getSpace(spaceId)
  if (space) {
    return space.workingDir || space.path
  }

  return getTempSpacePath()
}

/** Largest result a file query may ask for. */
export const MAX_FILE_QUERY_LIMIT = 200
/** Largest flat listing `listArtifacts` returns. */
const MAX_LISTED_ARTIFACTS = 20_000
const LIST_INDEX_WAIT_MS = 3000

/**
 * Best matches for a typed file query (the @ menu), answered from the
 * watcher's background path index; only `limit` items cross processes.
 * Watches the space if nothing did yet — the first query of a large space
 * may report `indexing` with partial results.
 */
export async function queryFiles(spaceId: string, query: string, limit: number): Promise<FileQueryResult> {
  const boundedLimit = Math.max(0, Math.min(Math.floor(limit) || 0, MAX_FILE_QUERY_LIMIT))
  return queryPathIndex(spaceId, typeof query === 'string' ? query : '', boundedLimit)
}

async function queryPathIndex(
  spaceId: string,
  query: string,
  limit: number,
  maxDepth?: number
): Promise<FileQueryResult> {
  const workDir = getWorkingDir(spaceId)
  if (!existsSync(workDir)) return { items: [], truncated: false, indexing: false, hasPaths: false }

  await ensureSpaceCache(spaceId, workDir)
  const result = await queryFilesViaWorker(spaceId, query, limit, maxDepth)
  if (!result) return { items: [], truncated: false, indexing: false, hasPaths: false }

  const items: FileQueryItem[] = result.items.map(({ relativePath, isFolder }) => ({
    path: join(result.rootPath, relativePath),
    relativePath,
    name: basename(relativePath),
    type: isFolder ? 'folder' : 'file',
  }))
  return { items, truncated: result.truncated, indexing: result.indexing, hasPaths: result.hasPaths }
}

/** Most paths one `resolveArtifactPaths` call answers; the rest are not looked at. */
export const MAX_RESOLVED_PATHS = 200
const MAX_RESOLVED_PATH_CHARS = 4096
/** Filesystem lookups in flight at once, well inside libuv's thread pool. */
const RESOLVE_CONCURRENCY = 16

const foldCase = process.platform === 'darwin' || process.platform === 'win32'
  ? (p: string) => p.toLowerCase()
  : (p: string) => p

/** Whether `child` is `root` or below it, compared as strings (both already resolved). */
function isLiterallyWithin(child: string, root: string): boolean {
  const c = foldCase(child)
  const r = foldCase(root)
  return c === r || c.startsWith(r.endsWith(sep) ? r : r + sep)
}

/**
 * A path that can only name a file on this machine's own disks: not a network
 * share (`\\host\share`, `//host/share`), not a Win32 device or extended path
 * (`\\.\`, `\\?\`), not drive-relative (`C:foo`, which follows that drive's
 * own current directory). Merely stat-ing a share makes Windows connect to the
 * host and offer the user's credentials.
 */
function isPlainLocalPath(path: string): boolean {
  return !/^[\\/]{2}/.test(path) && !/^[A-Za-z]:(?![\\/])/.test(path)
}

async function mapWithLimit<T, R>(items: T[], limit: number, map: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const index = next++
      results[index] = await map(items[index])
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return results
}

/**
 * Which of `paths` name an existing file or folder inside the space —
 * relative ones resolved against `baseDir` when that lies inside the space,
 * else against its working directory.
 *
 * The paths come from AI replies, so nothing outside the space is ever
 * touched: each one must lie inside the space as written before the
 * filesystem is asked about it, and again once links are resolved. An unknown
 * space answers nothing. One lookup per path, never a scan.
 */
export async function resolveArtifactPaths(spaceId: string, paths: string[], baseDir?: string): Promise<ResolvedArtifactPath[]> {
  const asked = paths.slice(0, MAX_RESOLVED_PATHS).filter((path): path is string => typeof path === 'string')
  const missing = (path: string): ResolvedArtifactPath => ({ path, absolutePath: null, isDirectory: false })
  const workDir = getSpaceDir(spaceId)
  if (!workDir) return asked.map(missing)

  const root = resolvePath(workDir)
  const realRoot = await fsAsync.realpath(root).catch(() => null)
  if (!realRoot) return asked.map(missing)
  const base = baseDir && isAbsolute(baseDir) && isPlainLocalPath(baseDir) && isLiterallyWithin(resolvePath(baseDir), root)
    ? resolvePath(baseDir)
    : root

  return mapWithLimit(asked, RESOLVE_CONCURRENCY, async (path) => {
    if (!path || path.length > MAX_RESOLVED_PATH_CHARS || !isPlainLocalPath(path)) return missing(path)
    const candidate = resolvePath(base, path)
    if (!isLiterallyWithin(candidate, root)) return missing(path)
    try {
      const real = await fsAsync.realpath(candidate)
      if (!isLiterallyWithin(real, realRoot)) return missing(path)
      const stats = await fsAsync.stat(real)
      return { path, absolutePath: candidate, isDirectory: stats.isDirectory() }
    } catch {
      return missing(path)
    }
  })
}

/**
 * Flat listing of a space down to `maxDepth` path segments, folders first,
 * capped at MAX_LISTED_ARTIFACTS. Served from the path index; waits briefly
 * for a space whose index is still being built.
 */
export async function listArtifacts(spaceId: string, maxDepth: number = 2): Promise<Artifact[]> {
  const deadline = Date.now() + LIST_INDEX_WAIT_MS
  let result = await queryPathIndex(spaceId, '', MAX_LISTED_ARTIFACTS, maxDepth)
  while (result.indexing && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 100))
    result = await queryPathIndex(spaceId, '', MAX_LISTED_ARTIFACTS, maxDepth)
  }

  return result.items.map(item => {
    const extension = item.type === 'file' ? extname(item.name).replace('.', '') : ''
    return {
      id: item.path,
      spaceId,
      conversationId: 'all',
      name: item.name,
      type: item.type,
      path: item.path,
      relativePath: item.relativePath,
      extension,
      icon: item.type === 'folder' ? 'folder' : extension,
      createdAt: '',
    }
  })
}

// Get artifact by ID
export function getArtifact(artifactId: string): Artifact | null {
  // This would typically query a database or cache
  // For now, we don't have persistent artifact storage
  return null
}

// Watch for file changes
// Note: File watching is implemented in artifact-cache.service.ts using @parcel/watcher.
// This function is kept for API compatibility but delegates to the cache service.
export function watchArtifacts(
  spaceId: string,
  callback: (artifacts: Artifact[]) => void
): () => void {
  // File watching is handled by artifact-cache.service.ts via IPC events
  // Callers should use api.onArtifactChangedBatch() instead
  return () => {}
}

/**
 * List artifacts as tree structure (lazy loading)
 * Only loads root level initially, children are loaded on demand
 */
export async function listArtifactsTree(spaceId: string): Promise<{ workspaceRoot: string; nodes: CachedTreeNode[] }> {
  const workDir = getWorkingDir(spaceId)

  if (!existsSync(workDir)) {
    console.log(`[Artifact] Directory does not exist: ${workDir}`)
    return { workspaceRoot: workDir, nodes: [] }
  }

  const nodes = await listArtifactsTreeCached(spaceId, workDir)

  console.log(`[Artifact] listArtifactsTree: spaceId=${spaceId} workDir=${workDir} rootNodes=${nodes.length}`)
  return { workspaceRoot: workDir, nodes }
}

/**
 * Load children of a directory (lazy loading for tree view)
 */
export async function loadTreeChildren(
  spaceId: string,
  dirPath: string
): Promise<CachedTreeNode[]> {
  const workDir = getWorkingDir(spaceId)

  if (!existsSync(dirPath)) {
    console.log(`[Artifact] Directory does not exist: ${dirPath}`)
    return []
  }

  // Security: Validate path is within workspace to prevent path traversal
  try {
    const realPath = realpathSync(dirPath)
    const realWorkDir = realpathSync(workDir)
    // Must use sep suffix to prevent /workspace_tmp matching /workspace
    const realWorkDirWithSep = realWorkDir.endsWith(sep) ? realWorkDir : realWorkDir + sep
    if (realPath !== realWorkDir && !realPath.startsWith(realWorkDirWithSep)) {
      console.warn(`[Artifact] Path traversal blocked: ${dirPath} (realPath=${realPath}, workDir=${realWorkDir})`)
      return []
    }
  } catch {
    console.warn(`[Artifact] Failed to resolve path: ${dirPath}`)
    return []
  }

  try {
    const result = await loadDirectoryChildren(spaceId, dirPath, workDir)
    // Per request (the tree re-lists every open folder on refresh and window focus).
    console.debug(`[Artifact] loadTreeChildren result: ${result.length} children for ${dirPath} (space ${spaceId})`)
    return result
  } catch (error) {
    console.error(`[Artifact] loadTreeChildren error:`, error)
    // A folder that cannot be read is not an empty one: the tree would replace
    // what it shows with no children.
    throw error
  }
}

/**
 * A client (renderer instance or remote tab, identified by `clientId`) starts
 * or keeps showing a space. `recreated`: the client held nothing here, so on a
 * renewal its view may have missed changes and should be reloaded.
 */
export async function retainArtifactSpace(spaceId: string, clientId: string): Promise<{ recreated: boolean }> {
  const workDir = getWorkingDir(spaceId)
  if (!existsSync(workDir)) {
    console.log(`[Artifact] Cannot retain space, directory does not exist: ${workDir}`)
    return { recreated: false }
  }
  return { recreated: await retainSpaceCache(spaceId, workDir, clientId) }
}

/** The client stopped showing the space; its cache and watcher may be released. */
export async function releaseArtifactSpace(spaceId: string, clientId: string): Promise<void> {
  await releaseSpaceCache(spaceId, clientId)
}

/**
 * Reconcile artifact cache against filesystem for a space.
 * Re-scans all loaded directories and broadcasts corrections.
 */
export async function reconcileArtifacts(spaceId: string): Promise<void> {
  await reconcileLoadedDirs(spaceId, 'artifact-api')
}

/**
 * Subscribe to artifact change events
 */
export function subscribeToArtifactChanges(
  callback: (event: ArtifactChangeEvent) => void
): () => void {
  return onArtifactChange(callback)
}

// Re-export types for external use
export type { ArtifactChangeEvent }

// ============================================
// Content Canvas Support
// ============================================

// MIME type mapping for common extensions
const MIME_TYPES: Record<string, string> = {
  // Text
  txt: 'text/plain',
  log: 'text/plain',
  // Code
  js: 'text/javascript',
  jsx: 'text/javascript',
  ts: 'text/typescript',
  tsx: 'text/typescript',
  py: 'text/x-python',
  rb: 'text/x-ruby',
  go: 'text/x-go',
  rs: 'text/x-rust',
  java: 'text/x-java',
  c: 'text/x-c',
  cpp: 'text/x-c++',
  h: 'text/x-c',
  hpp: 'text/x-c++',
  cs: 'text/x-csharp',
  swift: 'text/x-swift',
  kt: 'text/x-kotlin',
  php: 'text/x-php',
  sh: 'text/x-shellscript',
  bash: 'text/x-shellscript',
  zsh: 'text/x-shellscript',
  sql: 'text/x-sql',
  // Markup
  html: 'text/html',
  htm: 'text/html',
  css: 'text/css',
  scss: 'text/x-scss',
  less: 'text/x-less',
  xml: 'text/xml',
  svg: 'image/svg+xml',
  // Data
  json: 'application/json',
  yaml: 'text/yaml',
  yml: 'text/yaml',
  md: 'text/markdown',
  markdown: 'text/markdown',
  // Config
  env: 'text/plain',
  gitignore: 'text/plain',
  dockerignore: 'text/plain',
  // Images
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  ico: 'image/x-icon',
  bmp: 'image/bmp',
  // Documents
  pdf: 'application/pdf',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  xls: 'application/vnd.ms-excel',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
}

/**
 * Get MIME type for a file extension
 */
function getMimeType(ext: string): string {
  const normalized = ext.toLowerCase().replace('.', '')
  return MIME_TYPES[normalized] || 'text/plain'
}

/**
 * Check if file is binary (image, etc.)
 */
function isBinaryFile(ext: string): boolean {
  const binaryExtensions = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'ico', 'bmp', 'pdf', 'zip', 'tar', 'gz', 'rar', 'xlsx', 'xls', 'docx', 'pptx']
  return binaryExtensions.includes(ext.toLowerCase().replace('.', ''))
}

/**
 * Read file content for Content Canvas
 * Returns content as string (for text files) or base64 (for binary files)
 */
export interface ArtifactContent {
  content: string
  mimeType: string
  encoding: 'utf-8' | 'base64'
  size: number
}

const MAX_TEXT_SIZE = 10 * 1024 * 1024
const MAX_BINARY_SIZE = 50 * 1024 * 1024

/**
 * Documents get a tighter ceiling than other binaries — see
 * MAX_PREVIEW_DOCUMENT_SIZE for why, and note that the remote transport enforces
 * the same number from the renderer side.
 */
const PREVIEW_DOCUMENT_EXTENSIONS = new Set(['xlsx', 'xls', 'docx', 'pptx', 'pdf'])

function maxReadSize(ext: string): number {
  const bare = ext.toLowerCase().replace('.', '')
  if (PREVIEW_DOCUMENT_EXTENSIONS.has(bare)) return MAX_PREVIEW_DOCUMENT_SIZE
  return isBinaryFile(ext) ? MAX_BINARY_SIZE : MAX_TEXT_SIZE
}

/**
 * Shared entry gate for both read paths, so the two can never drift on which
 * files they will open or how large those may be.
 */
async function statForRead(filePath: string): Promise<Stats> {
  let stats: Stats
  try {
    stats = await fsAsync.stat(filePath)
  } catch {
    throw new Error(`File not found: ${filePath}`)
  }
  if (stats.isDirectory()) {
    throw new Error(`Cannot read directory content: ${filePath}`)
  }
  const maxSize = maxReadSize(extname(filePath))
  if (stats.size > maxSize) {
    throw new Error(
      `File too large to preview: ${formatPreviewSize(stats.size)} ` +
      `(limit ${formatPreviewSize(maxSize)})`
    )
  }
  return stats
}

/**
 * Read a file as raw bytes for the Canvas document viewers.
 *
 * Kept separate from readArtifactContent (contract: `content: string`) rather
 * than an encoding flag: base64 there would cost a string, a second copy in
 * the IPC clone, and a decode loop on the renderer's main thread — with no
 * cheaper option available (isolated renderer has no Buffer; Chromium has no
 * one-shot base64 primitive). A Buffer crosses structured clone as a
 * Uint8Array, avoiding all of that.
 *
 * Same paths and size limits as readArtifactContent; only the encoding differs.
 */
export async function readArtifactBytes(filePath: string): Promise<Buffer> {
  console.log(`[Artifact] Reading bytes: ${filePath}`)
  await statForRead(filePath)

  try {
    return await fsAsync.readFile(filePath)
  } catch (error) {
    console.error(`[Artifact] Failed to read file: ${filePath}`, error)
    throw new Error(`Failed to read file: ${(error as Error).message}`)
  }
}

export async function readArtifactContent(filePath: string): Promise<ArtifactContent> {
  console.log(`[Artifact] Reading content: ${filePath}`)
  const stats = await statForRead(filePath)

  const ext = extname(filePath)
  const mimeType = getMimeType(ext)

  try {
    // Always async: a synchronous read of a multi-megabyte file blocks every
    // other main-process consumer, including the window that is waiting on it.
    if (isBinaryFile(ext)) {
      const buffer = await fsAsync.readFile(filePath)
      return {
        content: buffer.toString('base64'),
        mimeType,
        encoding: 'base64',
        size: stats.size
      }
    }
    return {
      content: await fsAsync.readFile(filePath, 'utf-8'),
      mimeType,
      encoding: 'utf-8',
      size: stats.size
    }
  } catch (error) {
    console.error(`[Artifact] Failed to read file: ${filePath}`, error)
    throw new Error(`Failed to read file: ${(error as Error).message}`)
  }
}

/**
 * Get artifact download info for remote mode
 */
export function getArtifactDownloadInfo(filePath: string): {
  exists: boolean
  name: string
  size: number
  mimeType: string
} | null {
  if (!existsSync(filePath)) {
    return null
  }

  try {
    const stats = statSync(filePath)
    const ext = extname(filePath)
    return {
      exists: true,
      name: basename(filePath),
      size: stats.size,
      mimeType: getMimeType(ext)
    }
  } catch {
    return null
  }
}

// ============================================
// File Type Detection (for Canvas viewability)
// ============================================

/**
 * Content types for Canvas viewing
 */
export type CanvasContentType =
  | 'code'
  | 'markdown'
  | 'html'
  | 'image'
  | 'pdf'
  | 'text'
  | 'json'
  | 'csv'
  | 'xlsx'
  | 'docx'
  | 'pptx'
  | 'binary'

/**
 * File type detection result
 */
export interface FileTypeInfo {
  isText: boolean           // Whether the file is text-based
  canViewInCanvas: boolean  // Whether it can be viewed in Canvas
  contentType: CanvasContentType
  language?: string         // Programming language (for code files)
  mimeType: string          // MIME type
}

// Known binary extensions (will NOT open in Canvas)
const BINARY_EXTENSIONS = new Set([
  // Executables & Libraries
  'exe', 'dll', 'so', 'dylib', 'bin', 'app', 'msi', 'dmg', 'pkg',
  // Archives
  'zip', 'tar', 'gz', 'bz2', 'xz', '7z', 'rar', 'tgz',
  // Media (non-viewable)
  'mp3', 'mp4', 'avi', 'mov', 'mkv', 'flv', 'wmv', 'wav', 'flac', 'aac', 'ogg',
  // Legacy/OpenDocument office formats (no in-canvas viewer; use external app).
  // Keep in step with the renderer's own list in constants/file-types.ts —
  // docx/xlsx/xls/pptx are deliberately absent, Canvas has viewers for them.
  'doc', 'ppt', 'odt', 'ods', 'odp',
  // Fonts
  'ttf', 'otf', 'woff', 'woff2', 'eot',
  // Database
  'db', 'sqlite', 'sqlite3', 'mdb',
  // Other binary
  'class', 'pyc', 'pyo', 'o', 'obj', 'a', 'lib',
  'iso', 'img', 'vmdk', 'vdi',
])

// OOXML office documents (open in their own Canvas viewer; .xls is read by the
// same SheetJS-backed viewer as .xlsx)
const OFFICE_CONTENT_TYPES: Record<string, CanvasContentType> = {
  xlsx: 'xlsx', xls: 'xlsx', docx: 'docx', pptx: 'pptx',
}

// Known image extensions (open in ImageViewer)
const IMAGE_EXTENSIONS = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'ico', 'bmp', 'tiff', 'tif',
])

// Known code extensions with their languages
const CODE_EXTENSIONS: Record<string, string> = {
  // JavaScript/TypeScript
  js: 'javascript', jsx: 'javascript', ts: 'typescript', tsx: 'typescript',
  mjs: 'javascript', cjs: 'javascript',
  // Web frameworks
  vue: 'vue', svelte: 'svelte',
  // Systems programming
  py: 'python', rb: 'ruby', go: 'go', rs: 'rust',
  java: 'java', c: 'c', cpp: 'cpp', h: 'c', hpp: 'cpp',
  cs: 'csharp', swift: 'swift', kt: 'kotlin', kts: 'kotlin',
  scala: 'scala', dart: 'dart', m: 'objectivec', mm: 'objectivec',
  d: 'd', cr: 'crystal',
  // Scripting
  php: 'php', lua: 'lua', pl: 'perl', pm: 'perl',
  r: 'r', R: 'r', rmd: 'r', hs: 'haskell', tcl: 'tcl',
  // Shell
  sh: 'bash', bash: 'bash', zsh: 'bash',
  ps1: 'powershell', psm1: 'powershell', psd1: 'powershell',
  // Config & Data
  sql: 'sql', yaml: 'yaml', yml: 'yaml', xml: 'xml',
  toml: 'toml', ini: 'ini', conf: 'ini', properties: 'properties',
  proto: 'protobuf',
  // Functional
  clj: 'clojure', cljs: 'clojure', cljc: 'clojure', edn: 'clojure',
  erl: 'erlang', hrl: 'erlang', ex: 'elixir', exs: 'elixir', elm: 'elm',
  fs: 'fsharp', fsi: 'fsharp', fsx: 'fsharp',
  ml: 'ocaml', mli: 'ocaml', sml: 'sml',
  // Scientific
  jl: 'julia', f: 'fortran', f90: 'fortran', f95: 'fortran', for: 'fortran',
  // Legacy
  pas: 'pascal', dpr: 'pascal', vb: 'vb', vbs: 'vbscript', bas: 'vb',
  scm: 'scheme', rkt: 'scheme', lisp: 'lisp', lsp: 'lisp', cl: 'lisp',
  // CSS & Templates
  css: 'css', scss: 'scss', less: 'less', sass: 'sass', styl: 'stylus',
  pug: 'pug', jade: 'pug', coffee: 'coffeescript', groovy: 'groovy',
  // Hardware
  v: 'verilog', sv: 'verilog', vhd: 'vhdl', vhdl: 'vhdl',
  // DevOps
  pp: 'puppet', nsh: 'nsis',
  // Other
  diff: 'diff', patch: 'diff', dockerfile: 'dockerfile',
}

// Special filenames (no extension) that are code
const SPECIAL_FILENAMES: Record<string, string> = {
  dockerfile: 'dockerfile',
  makefile: 'makefile',
  gemfile: 'ruby',
  rakefile: 'ruby',
  podfile: 'ruby',
  vagrantfile: 'ruby',
  jenkinsfile: 'groovy',
  '.gitignore': 'gitignore',
  '.dockerignore': 'gitignore',
  '.editorconfig': 'ini',
  '.env': 'shell',
  '.env.local': 'shell',
  '.env.development': 'shell',
  '.env.production': 'shell',
}

/**
 * Detect if file content is binary by checking for NULL bytes
 * Reads first 8KB of file and checks for binary indicators
 */
function detectBinaryContent(filePath: string): boolean {
  try {
    const fd = openSync(filePath, 'r')
    const buffer = Buffer.alloc(8192) // Read first 8KB
    const bytesRead = readSync(fd, buffer, 0, 8192, 0)
    closeSync(fd)

    // Empty file is considered text
    if (bytesRead === 0) {
      return false
    }

    // Check for NULL bytes (strong indicator of binary)
    for (let i = 0; i < bytesRead; i++) {
      if (buffer[i] === 0) {
        return true
      }
    }

    // Check ratio of non-printable characters
    let nonPrintable = 0
    for (let i = 0; i < bytesRead; i++) {
      const byte = buffer[i]
      // Allow common text characters: printable ASCII, newline, tab, carriage return
      if (byte < 32 && byte !== 9 && byte !== 10 && byte !== 13) {
        nonPrintable++
      }
      // Allow extended ASCII and UTF-8
      // High bytes (> 127) are valid in UTF-8 sequences
    }

    // If more than 10% non-printable, likely binary
    return nonPrintable / bytesRead > 0.1
  } catch {
    // If we can't read the file, assume binary to be safe
    return true
  }
}

/**
 * Detect file type and viewability for Canvas
 * Uses extension first (fast), falls back to content detection for unknown types
 */
export function detectFileType(filePath: string): FileTypeInfo {
  if (!existsSync(filePath)) {
    return {
      isText: false,
      canViewInCanvas: false,
      contentType: 'binary',
      mimeType: 'application/octet-stream',
    }
  }

  const stats = statSync(filePath)
  if (stats.isDirectory()) {
    return {
      isText: false,
      canViewInCanvas: false,
      contentType: 'binary',
      mimeType: 'inode/directory',
    }
  }

  const ext = extname(filePath).toLowerCase().replace('.', '')
  const filename = basename(filePath).toLowerCase()

  // Check special filenames first
  if (SPECIAL_FILENAMES[filename]) {
    return {
      isText: true,
      canViewInCanvas: true,
      contentType: 'code',
      language: SPECIAL_FILENAMES[filename],
      mimeType: 'text/plain',
    }
  }

  // Known binary extensions → cannot view
  if (BINARY_EXTENSIONS.has(ext)) {
    return {
      isText: false,
      canViewInCanvas: false,
      contentType: 'binary',
      mimeType: 'application/octet-stream',
    }
  }

  // Known image extensions → ImageViewer
  if (IMAGE_EXTENSIONS.has(ext)) {
    return {
      isText: false,
      canViewInCanvas: true,
      contentType: 'image',
      mimeType: getMimeType(ext),
    }
  }

  // PDF uses the embedded Chromium viewer.
  if (ext === 'pdf') {
    return {
      isText: false,
      canViewInCanvas: true,
      contentType: 'pdf',
      mimeType: 'application/pdf',
    }
  }

  // OOXML office documents → the dedicated Canvas viewers. Answers must match
  // the renderer's own extension mapping in services/canvas-lifecycle.ts, which
  // short-circuits these locally; this branch is what remote mode and any other
  // caller of detect-type sees.
  if (OFFICE_CONTENT_TYPES[ext]) {
    return {
      isText: false,
      canViewInCanvas: true,
      contentType: OFFICE_CONTENT_TYPES[ext],
      mimeType: getMimeType(ext),
    }
  }

  // Known code extensions → CodeViewer
  if (CODE_EXTENSIONS[ext]) {
    return {
      isText: true,
      canViewInCanvas: true,
      contentType: 'code',
      language: CODE_EXTENSIONS[ext],
      mimeType: getMimeType(ext),
    }
  }

  // Markdown
  if (ext === 'md' || ext === 'markdown') {
    return {
      isText: true,
      canViewInCanvas: true,
      contentType: 'markdown',
      language: 'markdown',
      mimeType: 'text/markdown',
    }
  }

  // HTML
  if (ext === 'html' || ext === 'htm') {
    return {
      isText: true,
      canViewInCanvas: true,
      contentType: 'html',
      language: 'html',
      mimeType: 'text/html',
    }
  }

  // JSON
  if (ext === 'json' || ext === 'lock') {
    return {
      isText: true,
      canViewInCanvas: true,
      contentType: 'json',
      language: 'json',
      mimeType: 'application/json',
    }
  }

  // CSV
  if (ext === 'csv') {
    return {
      isText: true,
      canViewInCanvas: true,
      contentType: 'csv',
      mimeType: 'text/csv',
    }
  }

  // Known text extensions without syntax highlighting
  const textExtensions = ['txt', 'log', 'env', 'gitignore', 'dockerignore']
  if (textExtensions.includes(ext)) {
    return {
      isText: true,
      canViewInCanvas: true,
      contentType: 'text',
      mimeType: 'text/plain',
    }
  }

  // Unknown extension → detect by content
  const isBinary = detectBinaryContent(filePath)

  if (isBinary) {
    return {
      isText: false,
      canViewInCanvas: false,
      contentType: 'binary',
      mimeType: 'application/octet-stream',
    }
  }

  // Unknown but appears to be text → open as plain text (editable)
  return {
    isText: true,
    canViewInCanvas: true,
    contentType: 'text',
    mimeType: 'text/plain',
  }
}

// ============================================
// File Operations (Create, Rename, Delete, Move)
// ============================================

/**
 * Validate that a path is within the workspace of the given space.
 * Uses realpathSync to resolve symlinks and prevent path traversal.
 * For new paths (create), validates the parent directory instead.
 */
function validatePathInWorkspace(spaceId: string, targetPath: string, opts?: { allowNew?: boolean }): void {
  const workDir = getWorkingDir(spaceId)

  // For new paths that don't exist yet, validate the parent directory
  const pathToCheck = opts?.allowNew && !existsSync(targetPath)
    ? dirname(targetPath)
    : targetPath

  // Parent must exist
  if (!existsSync(pathToCheck)) {
    throw new Error(`Path does not exist: ${pathToCheck}`)
  }

  try {
    const realPath = realpathSync(pathToCheck)
    const realWorkDir = realpathSync(workDir)
    const realWorkDirWithSep = realWorkDir.endsWith(sep) ? realWorkDir : realWorkDir + sep
    if (realPath !== realWorkDir && !realPath.startsWith(realWorkDirWithSep)) {
      throw new Error('Access denied: path is outside workspace')
    }
  } catch (error) {
    if ((error as Error).message.includes('Access denied')) throw error
    throw new Error(`Failed to resolve path: ${targetPath}`)
  }
}

/**
 * Create a new file in the workspace.
 * Backend constructs the full path via path.join — frontend never concatenates paths.
 * Returns the resolved absolute path for the frontend to update its tree state.
 */
export async function createFile(spaceId: string, parentPath: string, name: string, content: string = ''): Promise<string> {
  const workDir = getWorkingDir(spaceId)
  const resolvedParent = parentPath || workDir
  const fullPath = join(resolvedParent, name)
  console.log(`[Artifact] createFile: spaceId=${spaceId}, parent=${resolvedParent}, name=${name}, fullPath=${fullPath}`)
  validatePathInWorkspace(spaceId, fullPath, { allowNew: true })
  await fsAsync.mkdir(dirname(fullPath), { recursive: true })
  await fsAsync.writeFile(fullPath, content, 'utf-8')
  console.log(`[Artifact] createFile success: ${fullPath}`)
  return fullPath
}

/**
 * Create a new folder in the workspace.
 * Backend constructs the full path via path.join — frontend never concatenates paths.
 * Returns the resolved absolute path for the frontend to update its tree state.
 */
export async function createFolder(spaceId: string, parentPath: string, name: string): Promise<string> {
  const workDir = getWorkingDir(spaceId)
  const resolvedParent = parentPath || workDir
  const fullPath = join(resolvedParent, name)
  console.log(`[Artifact] createFolder: spaceId=${spaceId}, parent=${resolvedParent}, name=${name}, fullPath=${fullPath}`)
  validatePathInWorkspace(spaceId, fullPath, { allowNew: true })
  await fsAsync.mkdir(fullPath, { recursive: true })
  console.log(`[Artifact] createFolder success: ${fullPath}`)
  return fullPath
}

/**
 * Delete a file or folder by moving to system trash.
 * Uses Electron shell.trashItem for safe, recoverable deletion.
 */
export async function trashArtifact(spaceId: string, targetPath: string): Promise<void> {
  console.log(`[Artifact] trashArtifact: spaceId=${spaceId}, path=${targetPath}`)
  validatePathInWorkspace(spaceId, targetPath)
  await shell.trashItem(targetPath)
  console.log(`[Artifact] trashArtifact success: ${targetPath}`)
}

/**
 * Rename a file or folder in the workspace
 */
export async function renameArtifact(spaceId: string, oldPath: string, newName: string): Promise<void> {
  console.log(`[Artifact] renameArtifact: spaceId=${spaceId}, oldPath=${oldPath}, newName=${newName}`)
  validatePathInWorkspace(spaceId, oldPath)

  const newFullPath = join(dirname(oldPath), newName)
  // Validate new path also stays within workspace
  validatePathInWorkspace(spaceId, newFullPath, { allowNew: true })

  if (existsSync(newFullPath)) {
    throw new Error('File or folder already exists')
  }

  await fsAsync.rename(oldPath, newFullPath)
  console.log(`[Artifact] renameArtifact success: ${oldPath} -> ${newFullPath}`)
}

/**
 * Move a file or folder within the workspace.
 * Backend constructs the destination path via path.join — frontend sends the target parent directory.
 * Returns the resolved new path for the frontend to update its tree state.
 */
export async function moveArtifact(spaceId: string, oldPath: string, newParentPath: string): Promise<string> {
  const workDir = getWorkingDir(spaceId)
  const resolvedParent = newParentPath || workDir
  const newPath = join(resolvedParent, basename(oldPath))
  console.log(`[Artifact] moveArtifact: spaceId=${spaceId}, oldPath=${oldPath}, newParent=${resolvedParent}, newPath=${newPath}`)
  validatePathInWorkspace(spaceId, oldPath)
  validatePathInWorkspace(spaceId, newPath, { allowNew: true })

  await fsAsync.mkdir(dirname(newPath), { recursive: true })

  if (existsSync(newPath)) {
    throw new Error('Target already exists')
  }

  await fsAsync.rename(oldPath, newPath)
  console.log(`[Artifact] moveArtifact success: ${oldPath} -> ${newPath}`)
  return newPath
}

/**
 * Save content to a file
 * Used by CodeViewer edit mode
 */
export function saveArtifactContent(filePath: string, content: string): void {
  console.log(`[Artifact] Saving content to: ${filePath}`)

  if (!filePath) {
    throw new Error('File path is required')
  }

  try {
    writeFileSync(filePath, content, 'utf-8')
    console.log(`[Artifact] File saved successfully: ${filePath}`)
  } catch (error) {
    console.error(`[Artifact] Failed to save file: ${filePath}`, error)
    throw new Error(`Failed to save file: ${(error as Error).message}`)
  }
}

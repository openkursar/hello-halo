/**
 * The `halo.cli/1` package manifest: the only metadata a tool author supplies.
 *
 * The schema is strict — an unknown key is rejected rather than ignored, so a
 * typo never silently changes behavior; additions bump the schema id. Where a
 * tool came from (preset, catalog, user import) is recorded by the host from
 * the import path, never trusted from the package.
 */

import { z } from 'zod'
import { CliToolError } from './errors'
import { isSemver, meetsMinimumVersion } from '../../../../shared/semver'

export const CLI_MANIFEST_SCHEMA = 'halo.cli/1'

/** Reverse-DNS style id, e.g. `com.example.deploy`. */
const ID_PATTERN = /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/
/** A bare command name; never a path. The `halo-` prefix is reserved for conflict aliases. */
const COMMAND_PATTERN = /^(?!halo-)[a-z0-9][a-z0-9._-]{0,63}$/
const PLATFORM_PATTERN = /^(any|(darwin|win32|linux)-(arm64|x64))$/
const NODE_VERSION_PATTERN = /^\d+(?:\.\d+){0,2}$/
/** Subresource-integrity form, as npm and the external runtime manager use. */
const INTEGRITY_PATTERN = /^sha256-[A-Za-z0-9+/]{43}=$/

/**
 * A package-relative path written with `/`. Rejects absolute paths, drive
 * letters, backslashes, empty and dot segments — the archive extractor applies
 * the same rule to entries, so a manifest path can only name a packaged file.
 */
export function isSafeRelativePath(value: string): boolean {
  if (value.length === 0 || value.length > 512) return false
  if (value.includes('\\') || value.includes('\0') || value.startsWith('/')) return false
  if (/^[a-zA-Z]:/.test(value)) return false
  return value.split('/').every(segment => segment !== '' && segment !== '.' && segment !== '..')
}

const relativePath = z.string().refine(isSafeRelativePath, 'must be a safe relative path')

const CommandSchema = z.object({
  name: z.string().regex(COMMAND_PATTERN, 'must be a bare lowercase command name not starting with halo-'),
  entry: relativePath,
}).strict()

export const CliManifestSchema = z.object({
  schema: z.literal(CLI_MANIFEST_SCHEMA),
  id: z.string().max(128).regex(ID_PATTERN, 'must be a lowercase reverse-DNS id'),
  version: z.string().max(64).refine(isSemver, 'must be semver'),
  name: z.string().min(1).max(128).optional(),
  description: z.string().max(1024).optional(),
  commands: z.array(CommandSchema).min(1).max(32),
  runtime: z.object({
    kind: z.enum(['halo-node', 'binary']),
    minNode: z.string().regex(NODE_VERSION_PATTERN).optional(),
  }).strict(),
  platforms: z.array(z.string().regex(PLATFORM_PATTERN)).min(1).max(16),
  /** Digest of the payload file list, see `computePayloadIntegrity`. */
  integrity: z.string().regex(INTEGRITY_PATTERN),
  /** Declares how the tool authenticates; never carries a credential. */
  auth: z.object({
    method: z.enum(['none', 'env-ref', 'external-login']),
  }).strict().optional(),
  nonInteractive: z.boolean().optional(),
  outputFormats: z.array(z.string().max(32)).max(8).optional(),
  sideEffects: z.enum(['read-only', 'writes']).optional(),
  /** Usage guide for the AI, relative to the package root, under `guide/`. */
  guide: relativePath.refine(p => p.startsWith('guide/'), 'must be under guide/').optional(),
}).strict().superRefine((manifest, ctx) => {
  const seen = new Set<string>()
  for (const command of manifest.commands) {
    if (manifest.runtime.kind === 'halo-node' && !/\.(c|m)?js$/.test(command.entry) && command.entry.split('/').pop()!.includes('.')) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'entry must be a .js, .mjs, .cjs or extensionless file' })
    }
    if (seen.has(command.name)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `duplicate command "${command.name}"` })
    }
    seen.add(command.name)
  }
})

export type CliManifest = z.infer<typeof CliManifestSchema>

/** Parse manifest text; every failure is `MANIFEST_INVALID` with the first issues listed. */
export function parseCliManifest(text: string): CliManifest {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    throw new CliToolError('MANIFEST_INVALID', 'manifest.json is not valid JSON')
  }
  const result = CliManifestSchema.safeParse(raw)
  if (!result.success) {
    const issues = result.error.issues
      .slice(0, 5)
      .map(issue => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ')
    throw new CliToolError('MANIFEST_INVALID', `manifest.json is invalid: ${issues}`)
  }
  return result.data
}

/**
 * Host compatibility of a parsed manifest: runtime kind, runtime version and
 * platform. Throws the matching typed error; returns nothing on success.
 */
export function assertManifestSupported(
  manifest: CliManifest,
  host: { platform: string; arch: string; nodeVersion: string },
  nativePlatform?: string,
): void {
  if (nativePlatform !== undefined) {
    if (manifest.runtime.kind !== 'binary' || manifest.runtime.minNode !== undefined || manifest.commands.length !== 1) {
      throw new CliToolError('MANIFEST_INVALID', 'a native delivery requires a single binary command without minNode')
    }
    if (nativePlatform !== `${host.platform}-${host.arch}` || manifest.platforms.length !== 1 || manifest.platforms[0] !== nativePlatform) {
      throw new CliToolError('PLATFORM_UNSUPPORTED', 'native delivery, package and host must target the same platform')
    }
    const { name, entry } = manifest.commands[0]
    if (name.includes('.') || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(name) ||
        entry !== `bin/${name}${host.platform === 'win32' ? '.exe' : ''}`) {
      throw new CliToolError('MANIFEST_INVALID', 'invalid native command name or entry')
    }
    return
  }
  if (manifest.runtime.kind !== 'halo-node') {
    throw new CliToolError(
      'RUNTIME_KIND_UNSUPPORTED',
      `runtime kind "${manifest.runtime.kind}" is not supported; only halo-node packages are accepted`
    )
  }
  if (manifest.runtime.minNode && !meetsMinimumVersion(host.nodeVersion, manifest.runtime.minNode)) {
    throw new CliToolError(
      'RUNTIME_VERSION_UNSUPPORTED',
      `package needs Node ${manifest.runtime.minNode}; bundled runtime is ${host.nodeVersion}`
    )
  }
  const target = `${host.platform}-${host.arch}`
  if (!manifest.platforms.includes('any') && !manifest.platforms.includes(target)) {
    throw new CliToolError('PLATFORM_UNSUPPORTED', `package does not support ${target}`)
  }
}

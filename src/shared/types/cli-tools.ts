/**
 * Local command-line tool management — what the renderer sees of the tools
 * installed on this device. No path to a managed file and no credential is
 * included; a registered program's own path is shown because the user chose it.
 */

export type CliToolSourceKind = 'preset' | 'catalog' | 'user-import' | 'external'

/** Why a tool is not used by new tasks; `available` when it is. */
export type CliToolStatus = 'available' | 'disabled' | 'revoked' | 'delisted' | 'external-changed' | 'no-current'

export interface CliToolVersionView {
  version: string
  source: CliToolSourceKind
  current: boolean
  commands: string[]
  importedAt: string
  minNode?: string
  sideEffects?: 'read-only' | 'writes'
  auth?: 'none' | 'env-ref' | 'external-login'
  /** The catalog no longer lists this version (informational). */
  withdrawn?: boolean
  /** Pinned by a running task; deleting it defers its files. */
  inUse: boolean
  /** Whether a delete action is offered (not current, not shipped with Halo or delivered by the administrator). */
  removable: boolean
  external?: {
    path: string
    interpreter: 'halo-node' | null
    registeredAt: string
    changed?: 'missing' | 'modified'
  }
}

export interface CliToolView {
  id: string
  name: string
  description?: string
  current: string | null
  status: CliToolStatus
  /** The user turned it off; independent of `revoked`. */
  disabled: boolean
  revoked: boolean
  delisted: boolean
  /** Higher approved catalog version this device can install; one click installs it. */
  catalogUpdate?: string
  /** Holds a version shipped with Halo: the tool can be disabled, not removed. */
  hasPreset: boolean
  /** The administrator delivers it to every device and keeps it updated; it can be disabled, not removed. */
  adminManaged: boolean
  /** Commands the current version exposes. */
  commands: string[]
  /** The skill new tasks get for the current version; absent without one. */
  skill?: CliToolSkillView
  /** Newest first; the registered program last. */
  versions: CliToolVersionView[]
}

/**
 * The skill Halo writes for a tool. `source` names where its description came
 * from: the administrator, the package guide, the package description, or a
 * generated fallback.
 */
export interface CliToolSkillView {
  name: string
  description: string
  source: 'admin' | 'package' | 'manifest' | 'default'
}

/** A bundled tool still to be installed while the tool store is prepared at startup. */
export type CliToolPreparationStep = 'waiting' | 'installing'

/** Present while the tool store is being prepared; actions that change tools wait until it settles. */
export interface CliToolsPreparation {
  /** Bundled tools with no installed version on this device yet, by tool id. */
  pending: Record<string, CliToolPreparationStep>
  /** Display names the build gives pending tools, by tool id; a tool without one shows its id. */
  names?: Record<string, string>
  /** Set once bundled tools are being imported, until preparation settles, even when every one of them is already installed. */
  importing?: true
}

/** off: no trust file; on: signatures required; broken: trust file unusable, catalog installs refused. */
export type CliSignatureMode = 'off' | 'on' | 'broken'

export interface CliToolsOverview {
  /** False when this process has no tool store (e.g. remote web without one). */
  available: boolean
  tools: CliToolView[]
  signature: CliSignatureMode
  /** Versions the administrator delivers that this device refused; retried once the administrator replaces them. */
  deliveryFailures: CliDeliveryFailureView[]
  /** Set while the store is still being prepared; `tools` may then be incomplete. */
  preparation?: CliToolsPreparation
}

/** The usage guide a tool's current version brings, as written by its publisher; read when a tool's detail opens. */
export interface CliToolGuide {
  /** Markdown without frontmatter; null when the version brings no guide. */
  guide: string | null
  /** The guide is longer than what is shown. */
  truncated: boolean
}

export interface CliDeliveryFailureView {
  id: string
  /** The catalog's display name; absent when the catalog gives none. */
  name?: string
  version: string
  code: CliToolsErrorCode
}

/** Machine code of a refused action; the renderer maps it to localized text. */
export type CliToolsErrorCode =
  | 'PACKAGE_INVALID' | 'MANIFEST_INVALID' | 'DIGEST_MISMATCH' | 'PATH_UNSAFE' | 'PLATFORM_UNSUPPORTED'
  | 'NATIVE_NOT_ALLOWED' | 'RUNTIME_KIND_UNSUPPORTED' | 'RUNTIME_VERSION_UNSUPPORTED' | 'RUNTIME_MISSING'
  | 'VERSION_CONFLICT' | 'NOT_FOUND' | 'IN_USE' | 'STATE_CORRUPT' | 'PRESET_PROTECTED' | 'ADMIN_MANAGED' | 'EXTERNAL_INVALID'
  | 'SIGNATURE_MISSING' | 'SIGNATURE_INVALID' | 'SUPPORT_FILES_INVALID' | 'EXPIRED' | 'UNEXPECTED'

export type CliToolsResult<T> = { ok: true; data: T } | { ok: false; code: CliToolsErrorCode; message: string }

export interface CliPackagePreviewView {
  previewId: string
  fileName: string
  id: string
  name: string
  description?: string
  version: string
  commands: Array<{ name: string; clash: 'tool' | 'path' | null }>
  platforms: string[]
  minNode?: string
  sideEffects?: 'read-only' | 'writes'
  auth?: 'none' | 'env-ref' | 'external-login'
  archiveBytes: number
  payloadBytes: number
  files: number
  /** The skill the package brings before any administrator text. */
  skill: CliToolSkillView
  /** The tool is installed with a current version from somewhere. */
  existing: { current: string | null; currentSource: CliToolSourceKind | null } | null
  /** `identical`: already installed; `conflict`: same version, different content. */
  sameVersion: 'identical' | 'conflict' | null
}

export interface CliExternalPick {
  pickId: string
  path: string
  fileName: string
  /** Suggested from the extension: scripts run on Halo's Node. */
  interpreter: 'halo-node' | null
  /** Suggested command name derived from the file name. */
  suggestedCommand: string
}

export interface CliRegisterExternalInput {
  pickId: string
  command: string
  name: string
  description?: string
}

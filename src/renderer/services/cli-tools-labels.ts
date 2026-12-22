/** How command-line tools are presented — labels, formatting and display rules — shared by the store tab and the capability library. */

import { getCurrentLanguage } from '../i18n'
import type { CliCatalogErrorCode, CliCatalogTool, CliCatalogVersion } from '../../shared/store/store-types'
import type { CliToolSkillView, CliToolsErrorCode, CliToolSourceKind, CliToolView } from '../../shared/types/cli-tools'

type Translate = (key: string, options?: Record<string, unknown>) => string

/** Never substitute a historical version when the store's target is unavailable. */
export function catalogToolPresentation(tool: CliCatalogTool, local?: CliToolView, preparing = false) {
  const installed = tool.installed !== null
  // During preparation the catalog's revocation may not have reached the installed record yet.
  const revoked = (tool.installed?.revoked ?? tool.revoked) || (preparing && tool.revoked)
  const current = tool.installed?.current
  const target = installed ? undefined : tool.versions.find(v => v.version === tool.latest && v.supported)
  const shown = installed
    ? local?.versions.find(v => v.current && v.version === current) ?? tool.versions.find(v => v.version === current)
    : target
  const version = installed ? current : target?.version
  return { installed, revoked, target, shown, version: version === 'external' ? null : version }
}

/** Localized reason for a refused action. Unknown codes fall back to the server text. */
export function cliToolsErrorText(t: Translate, code: CliToolsErrorCode, message: string): string {
  switch (code) {
    case 'PACKAGE_INVALID': return t('This file is damaged or is not a command-line tool package. Packages with install scripts are not allowed either.')
    case 'MANIFEST_INVALID': return t('The package does not describe itself correctly, or it declares install scripts, which are not allowed.')
    case 'DIGEST_MISMATCH': return t('The package was changed after it was published.')
    case 'PATH_UNSAFE': return t('The package contains a file path that escapes its folder, or a link.')
    case 'PLATFORM_UNSUPPORTED': return t('The package does not support this operating system or processor.')
    case 'NATIVE_NOT_ALLOWED': return t('The package contains native modules or install scripts, which are not allowed.')
    case 'RUNTIME_KIND_UNSUPPORTED': return t('The package needs a runtime Halo does not provide.')
    case 'RUNTIME_VERSION_UNSUPPORTED': return t('The package needs a newer Node.js than the one bundled with Halo.')
    case 'RUNTIME_MISSING': return t('Command-line tools are not available in this window.')
    case 'VERSION_CONFLICT': return t('This conflicts with an installed tool. The installed copy is unchanged.')
    case 'NOT_FOUND': return t('The tool or program file is missing.')
    case 'STATE_CORRUPT': return t('The local tool records could not be read.')
    case 'ADMIN_MANAGED': return t('This tool is delivered by your administrator and cannot be deleted. You can disable it instead.')
    case 'PRESET_PROTECTED': return t('Built-in tools can be disabled but cannot be deleted.')
    case 'EXTERNAL_INVALID': return t('The program could not be registered: {{reason}}', { reason: message })
    case 'SIGNATURE_MISSING': return t('This version is not signed by your organization, and this build requires a signature.')
    case 'SIGNATURE_INVALID': return t('The organization signature of this version is not valid.')
    case 'SUPPORT_FILES_INVALID': return t('The files that come with this version are damaged.')
    case 'EXPIRED': return t('The selection expired. Choose the file again.')
    default: return message || t('Something went wrong. Please try again.')
  }
}

const CATALOG_CODES = new Set<string>([
  'CLI_NOT_OFFERED', 'CLI_INVALID_REQUEST', 'CLI_CATALOG_INVALID', 'CLI_NOT_LISTED', 'CLI_REVOKED',
  'CLI_VERSION_UNAVAILABLE', 'CLI_VERSION_UNSUPPORTED',
] satisfies CliCatalogErrorCode[])

/** Localized reason a store call about command-line tools failed; the server's own text is never shown. */
export function cliCatalogErrorText(t: Translate, code: string | undefined): string {
  if (code && CATALOG_CODES.has(code)) {
    switch (code as CliCatalogErrorCode) {
      case 'CLI_NOT_OFFERED': return t('This store offers no command-line tools.')
      case 'CLI_CATALOG_INVALID': return t('The store\'s list of command-line tools could not be read.')
      case 'CLI_NOT_LISTED': return t('This tool is no longer in the store.')
      case 'CLI_REVOKED': return t('Your administrator revoked this tool.')
      case 'CLI_VERSION_UNAVAILABLE': return t('This version is no longer offered.')
      case 'CLI_VERSION_UNSUPPORTED': return t('This version does not run on this computer.')
      default: return t('Install failed. Please try again.')
    }
  }
  if (!code || code === 'UNEXPECTED') return t('Couldn\'t reach the store. Try again.')
  return cliToolsErrorText(t, code as CliToolsErrorCode, '')
}

export function formatSize(bytes: number): string {
  const units = ['byte', 'kilobyte', 'megabyte'] as const
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  return new Intl.NumberFormat(getCurrentLanguage(), {
    style: 'unit', unit: units[unit], unitDisplay: 'short', maximumFractionDigits: unit === 0 ? 0 : 1,
  }).format(value)
}

export function sideEffectsLabel(t: Translate, value: CliCatalogVersion['sideEffects']): string | null {
  if (value === 'read-only') return t('Read-only')
  if (value === 'writes') return t('Can change data')
  return null
}

export function authLabel(t: Translate, value: CliCatalogVersion['auth']): string | null {
  if (value === 'none') return t('No sign-in needed')
  if (value === 'env-ref') return t('Uses a configured credential')
  if (value === 'external-login') return t('Signs in on its own')
  return null
}

/** Where one installed version came from. */
function sourceLabel(t: Translate, source: CliToolSourceKind): string {
  if (source === 'preset') return t('Built-in')
  if (source === 'catalog') return t('Store')
  if (source === 'user-import') return t('Imported by you')
  return t('Program on this computer')
}

/** A tool that came with Halo, shipped in the build or delivered by the organization, which the user did not install. */
export function isBuiltInTool(tool: Pick<CliToolView, 'hasPreset' | 'adminManaged'>): boolean {
  return tool.hasPreset || tool.adminManaged
}

/** Where a tool came from, in the words the skill and MCP cards use. */
export function toolSourceLabel(t: Translate, tool: CliToolView): string {
  const version = tool.versions.find(v => v.current) ?? tool.versions[0]
  if (isBuiltInTool(tool) && version?.source !== 'user-import') return t('Built-in')
  return version ? sourceLabel(t, version.source) : t('Built-in')
}

/** The version a tool runs, or null when it runs a program on this computer or none. */
export function toolVersionLabel(tool: CliToolView): string | null {
  const version = tool.versions.find(v => v.current)
  return version && version.source !== 'external' ? version.version : null
}

/** What a tool's description reads: what the AI uses it for, else the package's own line. */
export function toolDescription(tool: CliToolView): string | undefined {
  return tool.skill?.description || tool.description
}

/** A tool that cannot run for a reason other than the user's switch; null when nothing is wrong. */
export function toolProblem(t: Translate, tool: CliToolView): { text: string; tone: 'error' | 'warning' | 'muted' } | null {
  switch (tool.status) {
    case 'revoked': return { text: t('Revoked'), tone: 'error' }
    case 'delisted': return { text: t('Removed from the store'), tone: 'error' }
    case 'external-changed': return { text: t('Program changed'), tone: 'warning' }
    case 'no-current': return { text: t('No current version'), tone: 'muted' }
    default: return null
  }
}

export const PROBLEM_TONE_CLASS: Record<'error' | 'warning' | 'muted', string> = {
  error: 'text-halo-error',
  warning: 'text-halo-warning',
  muted: 'text-muted-foreground',
}

/** Where a tool skill's description came from. */
export function skillSourceLabel(t: Translate, source: CliToolSkillView['source']): string {
  if (source === 'admin') return t('Set by your administrator')
  if (source === 'package') return t('From the package guide')
  if (source === 'manifest') return t('From the package description')
  return t('Generated by Halo')
}


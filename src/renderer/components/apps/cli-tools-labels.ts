/** Localized labels and formatting for command-line tools, shared by the store tab and the capability library. */

import { getCurrentLanguage } from '../../i18n'
import type { CliCatalogErrorCode, CliCatalogVersion } from '../../../shared/store/store-types'
import type { CliToolSkillView, CliToolsErrorCode, CliToolSourceKind, CliToolStatus } from '../../../shared/types/cli-tools'

type Translate = (key: string, options?: Record<string, unknown>) => string

/** Localized reason for a refused action. Unknown codes fall back to the server text. */
export function cliToolsErrorText(t: Translate, code: CliToolsErrorCode, message: string): string {
  switch (code) {
    case 'PACKAGE_INVALID': return t('This file is damaged or is not a command-line tool package. Packages with install scripts are not allowed either.')
    case 'MANIFEST_INVALID': return t('The package does not describe itself correctly, or it declares install scripts, which are not allowed.')
    case 'DIGEST_MISMATCH': return t('The package was changed after it was published, so it was not installed.')
    case 'PATH_UNSAFE': return t('The package contains a file path that escapes its folder, or a link. It was rejected.')
    case 'PLATFORM_UNSUPPORTED': return t('The package does not support this operating system or processor.')
    case 'NATIVE_NOT_ALLOWED': return t('The package contains native modules or install scripts, which are not allowed.')
    case 'RUNTIME_KIND_UNSUPPORTED': return t('The package needs a runtime Halo does not provide.')
    case 'RUNTIME_VERSION_UNSUPPORTED': return t('The package needs a newer Node.js than the one bundled with Halo.')
    case 'RUNTIME_MISSING': return t('Command-line tools are not available in this window.')
    case 'VERSION_CONFLICT': return t('This version is already installed with different content. Ask the publisher for a new version, or delete the installed one first.')
    case 'NOT_FOUND': return t('The tool or version no longer exists, or the program file is missing.')
    case 'IN_USE': return t('This is the current version. Choose another version first, or remove the whole tool.')
    case 'STATE_CORRUPT': return t('The local tool records could not be read.')
    case 'ADMIN_MANAGED': return t('This tool is delivered by your administrator and cannot be deleted. You can disable it instead.')
    case 'PRESET_PROTECTED': return t('This version ships with Halo and cannot be deleted. You can disable the tool instead.')
    case 'EXTERNAL_INVALID': return t('The program could not be registered: {{reason}}', { reason: message })
    case 'SIGNATURE_MISSING': return t('This version is not signed by your organization, and this build requires a signature.')
    case 'SIGNATURE_INVALID': return t('The organization signature of this version is not valid. It was not installed.')
    case 'SUPPORT_FILES_INVALID': return t('The files that come with this version are damaged. It was not installed.')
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

export function sourceLabel(t: Translate, source: CliToolSourceKind): string {
  if (source === 'preset') return t('Shipped with Halo')
  if (source === 'catalog') return t('From the store')
  if (source === 'user-import') return t('Imported by you')
  return t('Existing program')
}

/** Where a tool skill's description came from. */
export function skillSourceLabel(t: Translate, source: CliToolSkillView['source']): string {
  if (source === 'admin') return t('Set by your administrator')
  if (source === 'package') return t('From the package guide')
  if (source === 'manifest') return t('From the package description')
  return t('Generated by Halo')
}

export function statusLabel(t: Translate, status: CliToolStatus): string {
  switch (status) {
    case 'available': return t('Available')
    case 'disabled': return t('Disabled')
    case 'revoked': return t('Revoked')
    case 'delisted': return t('Removed from the store')
    case 'external-changed': return t('Program changed')
    default: return t('No current version')
  }
}

export function statusClass(status: CliToolStatus): string {
  if (status === 'available') return 'bg-halo-success/10 text-halo-success'
  if (status === 'disabled' || status === 'no-current') return 'bg-secondary text-muted-foreground'
  if (status === 'external-changed') return 'bg-halo-warning/10 text-halo-warning'
  return 'bg-halo-error/5 text-halo-error'
}

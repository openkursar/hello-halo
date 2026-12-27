/**
 * Product Configuration (product.json) — foundation tier.
 *
 * Reads the build-time `product.json` that drives per-variant behavior
 * (data folder isolation, auth providers, update channel, browser policy,
 * registry overrides, IM defaults, telemetry, security flags).
 *
 * This module is foundation-grade: it depends only on Electron/Node and
 * shared types, and is safe to import from any upper tier. It deliberately
 * holds no domain logic — provider *loading* lives in
 * `services/ai-sources/auth-loader.ts`, security *predicates* in
 * `services/security-policy.ts`; both read their slice from here.
 */

import { dirname, join } from 'path'
import { existsSync } from 'fs'
import { app } from 'electron'
import { type AuthProviderConfig } from '../../shared/types'
import type { CategoryTaxonomy, RegistrySource } from '../../shared/store/store-types'
import type { NotifyChannelsProductConfig } from '../../shared/types/notification-channels'
import type { OrgMailboxRefusalHelp } from '../../shared/types/enterprise-identity'
import type { UpdaterChannel } from '../../shared/types/updater'

// AuthProviderConfig is defined in src/shared/types/ai-sources.ts so the main
// loader and the renderer setup UI share one source of truth. Re-exported here
// for ergonomic local imports from this module.
export { type AuthProviderConfig }

/**
 * How Windows applies an update that has finished downloading.
 *
 * - 'legacy': hand the file to the NSIS installer on exit. Extraction and file
 *   replacement happen after the user clicks, which is the wait they feel.
 * - 'staged': unpack the new version beside the current one while the app is
 *   still running, so applying is a rename and a relaunch.
 */
export type WindowsUpdateMode = 'legacy' | 'staged'

/**
 * Update configuration for auto-updater
 */
export interface UpdateConfig {
  /** Feed provider, or disabled for builds that must never update themselves. */
  provider: 'github' | 'generic' | 'disabled'
  /** URL for generic provider (empty string = disabled) */
  url?: string
  /** GitHub repository owner (for github provider) */
  owner?: string
  /** GitHub repository name (for github provider) */
  repo?: string
  /** Release feed this build belongs to. Omitted → 'stable'. */
  channel?: UpdaterChannel
  /** Windows apply strategy. Omitted or unrecognized → 'legacy'. */
  windowsMode?: WindowsUpdateMode
  /**
   * Base64 Ed25519 public key that staged update descriptions must verify against.
   *
   * A staged update unpacks an archive and then runs it, so the description
   * naming that archive has to be provably ours. The internal feed is plain
   * HTTP, which authenticates nobody — this key is what does. Without it,
   * staged mode is refused and the build stays on the installer.
   */
  manifestPublicKey?: string
}

/**
 * Browser network access policy (enterprise feature).
 *
 * Controls which domains the embedded browser is allowed to navigate to.
 * When not configured, the browser is unrestricted (default for open-source).
 *
 * - "allowlist": only domains matching the patterns are permitted.
 * - "blocklist": all domains except those matching the patterns are permitted.
 * - "unrestricted": no restrictions (explicit opt-out, same as omitting the field).
 */
export interface BrowserPolicy {
  /** Policy mode */
  mode: 'allowlist' | 'blocklist' | 'unrestricted'
  /** Domain patterns for allowlist mode (e.g. "*.weoa.com", "example.com") */
  allowlist?: string[]
  /** Domain patterns for blocklist mode */
  blocklist?: string[]
  /** Default homepage URL for new browser tabs (defaults to about:blank when policy is active) */
  homepage?: string
  /**
   * Allowlist mode only: when true, users may add their own allowlist
   * entries (persisted in config.json `browser.customAllowlist`) via the
   * Settings UI and the blocked-page "allow and retry" action. User entries
   * can only widen the allowlist — mode and built-in patterns stay fixed.
   * Omitted/false → the allowlist is fully locked (default).
   */
  userExtensible?: boolean
}

/**
 * Network routing defaults (enterprise/custom builds only).
 *
 * For a deployment on a split network: an intranet reached directly and a
 * few public services reachable only through an egress proxy.
 */
export interface NetworkPolicy {
  /**
   * Server-side routing for Halo requests (subject to account proxy requirements).
   * Children receive NO_PROXY entries for known endpoints; Chromium uses its own
   * settings. This is not an egress restriction. config.json can override the list.
   */
  proxyOnly?: string[]
  /**
   * Send WeCom bot QR-code sign-in through the IM route (the proxy unless IM
   * is set to connect directly). Off by default: the sign-in connects
   * directly, as WeCom's own CLI does.
   */
  imScanViaProxy?: boolean
}

/**
 * Per-registry override entry in product.json.
 *
 * Allows enterprise/custom builds to override specific built-in registry
 * properties without touching source code. Only declared fields are applied;
 * omitted fields retain their built-in defaults.
 *
 * - `url`        — replace the registry endpoint (e.g. point to an internal mirror)
 * - `name`       — replace the display name shown in the Store UI
 * - `sourceType` — replace the protocol driver. A deployment that redirects a
 *                  built-in source to its own server declares the server's
 *                  protocol here; omitting it leaves the built-in default, so
 *                  the backend surface stays dark.
 * - `enabled` — force-enable or force-disable the registry on every startup;
 *               overrides the user's manual toggle in Settings. The entry
 *               is still visible in the registry list, just locked.
 * - `hidden`  — when true, the registry is removed entirely. The entry will
 *               not appear in the Store UI and any persisted copy from a
 *               previous run is dropped on the next startup. Use this
 *               (instead of `enabled: false`) when the policy forbids the
 *               registry outright — showing a permanently-off toggle for
 *               an immutable built-in is dead UI and misleading.
 *               `hidden: true` takes precedence over `enabled`.
 */
export interface RegistryOverride {
  url?: string
  name?: string
  sourceType?: RegistrySource['sourceType']
  enabled?: boolean
  hidden?: boolean
  /**
   * Publish target for the App detail page's "Publish" button.
   * The user never picks the target — it is determined by product.json.
   *
   *   - 'github-pr':     open a draft PR against an OSS DHP repo (requires `github.owner/repo`)
   *   - 'http-registry': POST a multipart .dhpkg to a private registry with a Bearer token
   *   - 'local-dhpkg':   write a .dhpkg via the system save dialog (no network)
   */
  publish?: {
    target: 'github-pr' | 'http-registry' | 'local-dhpkg'
    /** Required when target === 'github-pr' */
    github?: { owner: string; repo: string; clientId?: string }
    /** Required when target === 'http-registry'; must be replaced at deploy time. */
    token?: string
  }
}

/**
 * Enterprise service defaults — pre-populated configuration for internal services.
 *
 * Each key maps to a service's config type with optional fields. They are
 * seeded into the user's config on first run (`config.service.ts`), so from
 * then on the user owns — and can see and edit — every value. Open-source
 * builds omit this entirely; enterprise builds set values in product.json.
 *
 * Credentials never belong here: product.json ships inside the package and is
 * readable by any user.
 */
export interface ServiceDefaults {
  /** Initial email channel configuration (seeded once; user edits win afterwards) */
  email?: Partial<import('../../shared/types/notification-channels').EmailChannelConfig>
}

// ============================================
// IM Channels product defaults
// ============================================

/**
 * Default permission control settings for new IM channel instances.
 *
 * Injected via product.json at build time. Only affects the INITIAL state
 * when a user creates a new IM channel instance — users can override per-instance.
 *
 * Enterprise builds typically set `defaultEnabled: true` with a restrictive guest policy.
 * Open-source/personal builds omit this entirely (defaults to no restrictions).
 */
export interface ImChannelsPermissionDefaults {
  /** Whether Permission Control toggle is ON by default for new instances */
  defaultEnabled?: boolean
  /** Whether Guest Access toggle is ON by default (within permission control) */
  defaultGuestAccess?: boolean
  /** Default guest policy pre-populated for new instances */
  defaultGuestPolicy?: {
    allowedTools?: string[]
  }
  /** Placeholder hint for the Owner User IDs input (enterprise-customizable) */
  ownerIdHint?: string
  /**
   * Documentation URL appended to the no-owner guide message sent in IM
   * when permission control is on but no owner is bound yet.
   */
  ownerSetupGuideUrl?: string
}

/**
 * IM Channels section of product.json.
 */
export interface ImChannelsProductConfig {
  /** Default permission settings for new IM channel instances */
  permissionControl?: ImChannelsPermissionDefaults
}

/**
 * Official AI-guide hosting section of product.json.
 *
 * The guides are agent-facing raw markdown served as static files by the
 * documentation site; `read_halo_doc` fetches them at runtime so a content fix
 * reaches users without shipping a client. Unlike most product.json sections,
 * omitting this one does NOT disable the feature — it falls back to the public
 * docs host, because the guides are core self-knowledge every build needs.
 * Enterprise builds point it at their own mirror.
 */
export interface OfficialContentProductConfig {
  /** Base URL of the ai-guides directory; document paths are appended to it. */
  baseUrl?: string
}

/**
 * Help links section of product.json: where the app sends people for the
 * user docs and for reporting a problem. A build whose machines cannot reach
 * the public docs site or GitHub points these at its own pages.
 */
export interface HelpLinksProductConfig {
  /** Root of the user docs site; doc page paths are appended to it. */
  docsUrl?: string
  /** Where "Feedback" and the crash screen send people to report a problem. */
  feedbackUrl?: string
}

/**
 * Store section of product.json.
 *
 * `categories` is the no-server scene-category enumeration: a deployment
 * without a store server (which would otherwise own the enum) can
 * still customize categories here without forking. It is the middle tier of
 * the resolution chain `server ?? product.json ?? built-in`; a build that
 * omits it falls back to the built-in community set.
 */
export interface StoreProductConfig {
  categories?: CategoryTaxonomy
}

/** One tool that receives a credential while the user is signed in. */
export interface EnterpriseToolCredentialConfig {
  /** CLI tool id; only versions shipped with the build or from the enterprise catalog are bound. */
  toolId: string
  /** Session capability the tool needs, e.g. "intranet". */
  capability: string
  /** Audience the provider issues the credential for. */
  audience: string
  /** Variable the tool reads the credential from. */
  env: string
  /** Fixed variables set for the tool, such as its server address. No secrets. */
  staticEnv?: Record<string, string>
}

export interface EnterpriseIdentityProductConfig {
  /** Provider module path, relative to product.json (same rule as `authProviders[].path`). */
  provider: string
  /** Display name of the sign-in; string or `{ "en": …, "zh-CN": … }`. */
  name?: string | Record<string, string>
  entryLabel?: string | Record<string, string>
  toolCredentials?: EnterpriseToolCredentialConfig[]
  modelAccounts?: EnterpriseModelAccountConfig[]
  /** The person's mailbox that comes with the sign-in; the provider supplies its address and password. */
  mail?: EnterpriseMailConfig
}

/** The organization's mail servers. No credentials. */
export interface EnterpriseMailConfig {
  /** Session capability that grants the mailbox, e.g. "mail". */
  capability: string
  /** Always TLS. */
  imap: { host: string; port: number }
  smtp: { host: string; port: number; secure: boolean }
  /** CalDAV URL with optional {host} (the SMTP host), {email} and {username}; calendar tools stay off without it. */
  caldavUrl?: string
  tlsCiphers?: string
  /**
   * What the mailbox row and the AI say when the mail server does not accept
   * the sign-in, in place of Halo's generic sentence, and an optional link.
   */
  refusal?: OrgMailboxRefusalHelp
}

/** A model account that comes with the sign-in instead of the provider's own login. */
export interface EnterpriseModelAccountConfig {
  /** `authProviders[].type` whose account the sign-in provides. */
  aiSourceType: string
  /** Session capability that grants the account, e.g. "model". */
  capability: string
  /** Audience the provider issues the account credential for. */
  audience: string
  /** How the sign-in lists the account among what it brings; unlisted without it. */
  label?: string | Record<string, string>
  /** One line under the label; `signedOutDescription` replaces it while signed out. */
  description?: string | Record<string, string>
  signedOutDescription?: string | Record<string, string>
  /** What is needed to access the account, shown only while signed out. */
  requirement?: string | Record<string, string>
  /** A generic icon name, as for the provider's capabilities. */
  icon?: string
  /**
   * People without the organization identity may sign in to this account
   * directly; the sign-in page offers it as another way in.
   */
  directSignIn?: {
    label: string | Record<string, string>
    description?: string | Record<string, string>
  }
}

// ============================================
// Product Configuration
// ============================================

/**
 * Product configuration from product.json
 */
export interface ProductConfig {
  name: string
  /** macOS bundle id, Windows install registry key and the AppUserModelID on the installed shortcuts. */
  appId?: string
  version: string
  /**
   * Data folder name for per-variant isolation (e.g. 'halo', 'halo-enterprise').
   * Controls both the Halo config directory (~/.{dataFolderName}/) and
   * Electron userData directory. Defaults to 'halo' when omitted.
   */
  dataFolderName?: string
  /** Human-readable edition label, independent of the install directory. */
  relayDisplayName?: string
  /** Pin the distribution's tunnel backend. Never fail over between providers. */
  tunnelProvider?: 'halo' | 'cloudflare'
  /** Dedicated HTTPS endpoint; an optional exclusive CA replaces runtime and system roots. */
  relayTrust?: { serverUrl: string; caPem?: string; browserUrl?: string }
  /** OS protocol handler owned by this product; defaults to halo. */
  deepLinkScheme?: string
  authProviders: AuthProviderConfig[]
  /** Update configuration (optional, defaults to GitHub if not specified) */
  updateConfig?: UpdateConfig
  /** Browser network access policy (optional, unrestricted when omitted) */
  browserPolicy?: BrowserPolicy
  /** Network routing defaults (optional; the proxy covers every host when omitted) */
  networkPolicy?: NetworkPolicy
  /**
   * Announcement feed URL (optional; omitted/empty disables the feature).
   *
   * A plain JSON document matching `shared/types/announcement.ts`, served as a
   * static file — deliberately not an API, so publishing is a file upload and
   * retracting is emptying the list. Deployments usually point this at the same
   * static host that serves the update feed.
   *
   * Kept separate from `updateConfig` on purpose: release notes only reach users
   * who are behind on versions, so they cannot carry a message meant for
   * everyone.
   */
  announcementsUrl?: string
  /**
   * Holiday calendar (iCalendar) behind "mainland China working days only"
   * schedules. Omitted: the public calendar. A build whose machines cannot
   * reach it sets its own copy; an empty string provides none, and such
   * schedules then skip their runs and say why.
   */
  workdayCalendarUrl?: string
  /**
   * Where this build installs Claude Code from by default (optional): a mirror
   * with the official release layout. Offered beside the official source and
   * preselected; a source the user picks still wins. Omitted: the official
   * source only.
   */
  claudeCodeDownloadSource?: { name?: string; baseUrl: string }
  /** Default npm-compatible registry for explicitly installing Codex. */
  codexDownloadSource?: { name?: string; baseUrl: string }
  /**
   * Official AI-guide host (optional; falls back to the public docs host).
   */
  officialContent?: OfficialContentProductConfig
  /**
   * User docs and feedback links (optional; falls back to the public docs
   * site and the GitHub issue tracker).
   */
  helpLinks?: HelpLinksProductConfig
  /**
   * Enterprise service defaults (optional).
   * Pre-populates service configurations so internal users don't need manual setup.
   * Open-source builds omit this field entirely.
   */
  serviceDefaults?: ServiceDefaults
  /**
   * Built-in registry overrides (optional, enterprise/custom builds only).
   *
   * Keys are built-in registry IDs ('official', 'mcp-official', 'smithery',
   * 'claude-skills'). Each entry is merged on top of the built-in defaults
   * during `ensureBuiltinRegistries()` on every startup, making the values
   * immutable from the user's perspective (same semantics as `url`/`name`).
   *
   * Example (product.enterprise.json):
   * ```json
   * "registryOverrides": {
   *   "official":      { "url": "http://10.x.x.x:18081", "name": "Enterprise Registry" },
   *   "mcp-official":  { "hidden": true },
   *   "smithery":      { "hidden": true },
   *   "claude-skills": { "hidden": true }
   * }
   * ```
   *
   * Use `hidden: true` to remove a built-in registry entirely from the
   * Store UI. Use `enabled: false` only when the entry should remain
   * visible but locked off (rare; mostly useful for staged rollouts).
   */
  registryOverrides?: Record<string, RegistryOverride>
  /**
   * IM channel defaults (optional, enterprise/custom builds only).
   *
   * Controls default permission settings for new IM channel instances.
   * Open-source builds omit this (no restrictions by default).
   */
  imChannels?: ImChannelsProductConfig

  /**
   * Notification channel customizations (optional, enterprise/custom builds only).
   *
   * Presentation-only (help links). Endpoint defaults live in
   * `serviceDefaults`; open-source builds omit both.
   */
  notifyChannels?: NotifyChannelsProductConfig

  /**
   * Store configuration (optional).
   *
   * Holds the no-server scene-category enumeration. Open-source/community
   * builds omit this and fall back to the built-in category set.
   */
  store?: StoreProductConfig

  /**
   * Store creator-identity provider (optional).
   *
   * Declares which AI-source provider type supplies the authoritative user
   * identity used for publish attribution and "my publications" (e.g.
   * "halo-cloud"). The store reads the signed-in token of this provider
   * and forwards it to an identity-bound store server. Omitted → no account
   * binding; the store falls back to whatever the server advertises ('shared'
   * or 'none'). The generic core references only this field, never a specific
   * provider.
   */
  identityProvider?: string

  /**
   * Organization sign-in (optional, enterprise builds only): credentials for
   * bound command-line tools, and when configured the built-in browser's
   * sign-in, model accounts and the person's mailbox.
   * Unrelated to `identityProvider` above, which names the store's account.
   * See services/enterprise-identity/DESIGN.md; omitted → no such sign-in and
   * no Settings entry.
   */
  enterpriseIdentity?: EnterpriseIdentityProductConfig

  cliTools?: {
    /** Non-secret files shipped with the product and placed alongside managed CLI payloads. */
    supportFiles?: Array<{ source: string; target: string }>
    /**
     * Ids of command-line tools whose programs drive the session's built-in
     * browser through the browser program host. A session gets the host only
     * while one of them is usable; omitted → no session gets it.
     */
    browserHost?: string[]
  }

  /**
   * Identity source for telemetry (optional).
   *
   * A dot-path describing where to read the externally-meaningful user ID
   * (e.g. an enterprise SSO UID) from the current AI source. The path is
   * resolved against the active entry in `aiSources.sources[]`. Example
   * values:
   *   - "user.uid"     — enterprise OAuth UID (default for SSO providers)
   *   - "user.email"   — fall back to email when UID is unavailable
   *
   * When omitted, telemetry falls back to the anonymous per-install UUID
   * generated on first launch. Safe to set in open-source builds — it has
   * no effect unless the telemetry provider is also configured.
   */
  identitySource?: string

  /**
   * Telemetry configuration (optional, enterprise/custom builds only).
   *
   * Whitelists which property keys in the analytics module's SENSITIVE_KEYS
   * set may be forwarded to the self-hosted telemetry backend. The
   * SENSITIVE_KEYS set covers user-authored / user-identifiable fields
   * (spec.name, space name, model name, MCP/skill/im bot names, token
   * counts, error codes). Open-source builds MUST omit this entirely —
   * every SENSITIVE_KEYS property is dropped at sanitize time, in addition
   * to the empty-endpoint provider-disabled safety net. Enterprise builds
   * opt-in per field.
   */
  telemetry?: {
    /**
     * Telemetry backend base URL (client sends POST {endpoint}/v1/events)
     * and its Bearer token. Both ship inside the package and are readable
     * by any user — they are per-variant configuration, not secrets, and
     * live committed in the variant repo. Empty/omitted disables the
     * provider. Real abuse protection belongs server-side.
     */
    endpoint?: string
    apiKey?: string
    allowedSensitiveFields?: string[]
    /**
     * When true, `UserContext.hostIdentity` (OS username/domain, hostname,
     * and all non-internal network interfaces) is collected on every
     * `track()` call and forwarded to the telemetry backend so the
     * anonymous per-install `userId` can be correlated with a real employee
     * via corporate NAC/DHCP records. See `foundation/host-identity.ts`.
     *
     * Unlike `allowedSensitiveFields`, this is NOT filtered by the
     * telemetry provider's sanitize pass — `UserContext` is sent verbatim.
     * Omit/false (open-source default) disables collection entirely; the
     * field must only be set to true for builds operating in an
     * enterprise-managed, real-name-registered network.
     */
    collectHostIdentity?: boolean
  }

  /**
   * Public analytics providers (optional, brand builds only).
   *
   * Identifiers ship inside the package (user-readable) — configuration,
   * not secrets. Open-source builds omit this block entirely, which
   * disables every provider.
   */
  analytics?: {
    ga?: {
      measurementId?: string
      apiSecret?: string
    }
    baidu?: {
      siteId?: string
    }
  }

  /**
   * Tunnel issuer endpoint override (optional).
   *
   * Base URL of the named-tunnel issuer service that grants each device a
   * permanent remote-access hostname. When omitted, the built-in default in
   * `services/tunnel-issuer.client.ts` applies. Enterprise builds may point
   * this at a self-hosted issuer.
   */
  tunnelIssuerUrl?: string

  /**
   * Security policy (optional, enterprise/custom builds only).
   *
   * Each flag is "safe mode ON" — set to true to enable restrictions.
   * Open-source builds omit this entirely and keep permissive defaults.
   * The flag definitions and consumers live in
   * `src/main/services/security-policy.ts` — the only place a new flag
   * needs to be defined.
   *
   * Typed as `unknown` here to keep this foundation module free of any
   * dependency on the security-policy domain module (which itself reads
   * loadProductConfig()). The security-policy module re-narrows the value
   * to its own SecurityPolicy type at access time.
   */
  security?: Record<string, unknown>

  /**
   * Office federation defaults (optional, enterprise/custom builds only).
   *
   * `gatewayUrl` pre-configures the federation gateway used to relay office
   * collaboration across networks. User config (`federation.gatewayUrl` in
   * config.json) takes precedence; omitting both keeps pure-LAN behaviour.
   */
  federation?: {
    gatewayUrl?: string
  }

  /**
   * Custom system tray icon directory (optional), relative to product.json
   * (same resolution rule as `authProviders[].path` — see
   * `resolveProviderPath` in auth-loader.ts). Lets a brand build ship its
   * own tray icon set without the core tray code knowing any vendor names.
   * Omitted → falls back to the built-in `resources/tray`.
   */
  trayIconDir?: string

  /**
   * Path to the macOS (1024px, Apple safe-area) app icon PNG, relative to
   * product.json. Only used to preview the correct Dock icon in unpackaged
   * dev builds — packaged builds get their icon baked in via electron-builder
   * (`mac.icon` in package.json#build / the vendor's electron-builder overlay)
   * and ignore this. Omitted → falls back to the built-in
   * `resources/icon-macos-1024.png`.
   */
  macIcon?: string
}

// ============================================================================
// Product Configuration Loading
// ============================================================================

let productConfig: ProductConfig | null = null
let productConfigPath: string | null = null

/**
 * Get the path to product.json.
 *
 * In development, product.json is in project root; in production it lives
 * inside app.asar. `app.getAppPath()` resolves to the right base in both
 * cases, so a single join handles both.
 *
 * A `product.local.json` next to it takes precedence in unpackaged builds so a
 * developer can point at local services without editing the packaged
 * product.json (which electron-builder generates). It never applies once packaged.
 */
export function getProductConfigPath(): string {
  if (productConfigPath) return productConfigPath
  const base = app.getAppPath()
  const localPath = join(base, 'product.local.json')
  productConfigPath = !app.isPackaged && existsSync(localPath)
    ? localPath
    : join(base, 'product.json')
  return productConfigPath
}

/**
 * Load product.json configuration
 */
export function loadProductConfig(): ProductConfig {
  if (productConfig) return productConfig

  const configPath = getProductConfigPath()

  try {
    if (existsSync(configPath)) {
      // Use require for synchronous loading (config is needed at startup)
      delete require.cache[require.resolve(configPath)]
      productConfig = require(configPath) as ProductConfig
      console.log('[ProductConfig] Loaded product.json from:', configPath)
      console.log('[ProductConfig] Auth providers configured:', productConfig.authProviders.map(p => p.type).join(', '))
    } else {
      console.log('[ProductConfig] product.json not found, using defaults')
      productConfig = getDefaultProductConfig()
    }
  } catch (error) {
    console.error('[ProductConfig] Failed to load product.json:', error)
    productConfig = getDefaultProductConfig()
  }

  return productConfig
}

/** Default data folder name when product.json omits dataFolderName */
export const DEFAULT_DATA_FOLDER_NAME = 'halo'

/**
 * Get the data folder name from product.json configuration.
 * Returns the configured dataFolderName or 'halo' as default.
 * Safe to call at any point after Electron app module is available.
 */
export function getDataFolderName(): string {
  return loadProductConfig().dataFolderName || DEFAULT_DATA_FOLDER_NAME
}

export function getDeepLinkScheme(): string {
  const scheme = loadProductConfig().deepLinkScheme?.trim() || 'halo'
  if (!/^[a-z][a-z0-9+.-]*$/.test(scheme)) {
    throw new Error('[ProductConfig] Invalid deepLinkScheme; refusing to register an ambiguous protocol')
  }
  return scheme
}

/** Default appId when product.json omits it (the open-source build's) */
export const DEFAULT_APP_ID = 'com.halo.app'

/**
 * Windows AppUserModelID. Must equal the id on the installer's shortcuts (the
 * product appId) so taskbar pins match the running window and side-by-side
 * variants stay separate.
 */
export function getAppUserModelId(): string {
  return loadProductConfig().appId || DEFAULT_APP_ID
}

/**
 * Get enterprise service defaults from product.json.
 * Returns undefined when no defaults are configured (open-source builds).
 */
export function getServiceDefaults(): ServiceDefaults | undefined {
  return loadProductConfig().serviceDefaults
}

/**
 * Release feed this build belongs to.
 *
 * Anything other than an explicit 'experience' reads as stable, so a typo in a
 * variant file can only ever move a build toward the more conservative feed.
 */
export function getUpdateChannel(): UpdaterChannel {
  return loadProductConfig().updateConfig?.channel === 'experience' ? 'experience' : 'stable'
}

/**
 * Windows apply strategy for this build, after safety fallbacks.
 *
 * Staged mode is withheld unless it was asked for *and* a verification key
 * shipped with it. A build configured to unpack-and-run archives it cannot
 * authenticate is worse than one that keeps using the installer, so the two
 * settings are resolved together rather than trusted separately.
 */
export function getWindowsUpdateMode(): WindowsUpdateMode {
  const update = loadProductConfig().updateConfig
  if (!update || update.windowsMode === undefined) return 'legacy'

  if (update.windowsMode !== 'staged' && update.windowsMode !== 'legacy') {
    console.error(
      `[ProductConfig] Unrecognized updateConfig.windowsMode "${String(update.windowsMode)}" — using legacy`
    )
    return 'legacy'
  }
  if (update.windowsMode === 'legacy') return 'legacy'

  if (!update.manifestPublicKey?.trim()) {
    console.error(
      '[ProductConfig] updateConfig.windowsMode is "staged" but manifestPublicKey is missing — ' +
        'staged updates cannot be authenticated, falling back to legacy'
    )
    return 'legacy'
  }
  return 'staged'
}

/**
 * Base64 Ed25519 key that staged update descriptions must verify against.
 * Undefined when this build ships no key (and therefore cannot stage).
 */
export function getUpdateManifestPublicKey(): string | undefined {
  return loadProductConfig().updateConfig?.manifestPublicKey?.trim() || undefined
}

/**
 * Get the announcement feed URL from product.json.
 * Returns undefined when the feature is not configured for this build.
 */
export function getAnnouncementsUrl(): string | undefined {
  return loadProductConfig().announcementsUrl?.trim() || undefined
}

/** Public mainland China holiday calendar used when product.json declares no `workdayCalendarUrl`. */
const DEFAULT_WORKDAY_CALENDAR_URL = 'https://calendars.icloud.com/holidays/cn_zh.ics'

/** Where the holiday calendar is downloaded from; undefined when this build provides none. */
export function getWorkdayCalendarUrl(): string | undefined {
  const configured = loadProductConfig().workdayCalendarUrl
  if (configured === undefined) return DEFAULT_WORKDAY_CALENDAR_URL
  return configured.trim() || undefined
}

/** This build's default Claude Code download source; undefined when it has none. */
export function getClaudeCodeDownloadSource(): { name?: string; baseUrl: string } | undefined {
  return runtimeDownloadSource(loadProductConfig().claudeCodeDownloadSource)
}

export function getCodexDownloadSource(): { name?: string; baseUrl: string } | undefined {
  return runtimeDownloadSource(loadProductConfig().codexDownloadSource)
}

function runtimeDownloadSource(source: unknown): { name?: string; baseUrl: string } | undefined {
  if (!source || typeof source !== 'object') return undefined
  const { name, baseUrl } = source as { name?: unknown; baseUrl?: unknown }
  // A value that is not text is an invalid declaration; the source reader reports it.
  const url = typeof baseUrl === 'string' ? baseUrl.trim() : baseUrl === undefined ? '' : String(baseUrl)
  const label = typeof name === 'string' ? name.trim() : ''
  return url ? { ...(label ? { name: label } : {}), baseUrl: url } : undefined
}

/**
 * Public docs host used when product.json declares no `officialContent.baseUrl`.
 * Kept here rather than in the reader so open-source builds work unconfigured.
 */
const DEFAULT_OFFICIAL_CONTENT_BASE_URL = 'https://haloxe.com/docs/ai-guides'

/**
 * Base URL of the official AI guides, never empty and never trailing-slashed.
 * Callers append a document path directly.
 */
export function getOfficialContentBaseUrl(): string {
  const configured = loadProductConfig().officialContent?.baseUrl?.trim()
  const base = configured || DEFAULT_OFFICIAL_CONTENT_BASE_URL
  return base.replace(/\/+$/, '')
}

/**
 * The help links this build declares, each only when it is a usable http(s)
 * address; the docs root always ends with a slash so page paths append
 * directly. Undeclared links are left out and callers keep their public
 * defaults, so open-source builds behave as before.
 */
export function getHelpLinks(): { docsUrl?: string; feedbackUrl?: string } {
  const configured = loadProductConfig().helpLinks
  if (!configured || typeof configured !== 'object') return {}
  const docsUrl = httpUrl(configured.docsUrl)
  const feedbackUrl = httpUrl(configured.feedbackUrl)
  return {
    ...(docsUrl ? { docsUrl: docsUrl.endsWith('/') ? docsUrl : `${docsUrl}/` } : {}),
    ...(feedbackUrl ? { feedbackUrl } : {})
  }
}

function httpUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const url = value.trim()
  if (!url) return undefined
  try {
    const { protocol } = new URL(url)
    if (protocol === 'http:' || protocol === 'https:') return url
  } catch {
    // Not a URL; reported below like any other unusable value.
  }
  console.warn(`[ProductConfig] helpLinks ignores ${JSON.stringify(url)}: not an http(s) address`)
  return undefined
}

/**
 * Get notification-channel customizations from product.json.
 * Returns undefined when not configured (open-source builds) — the settings
 * UI then renders no help links.
 */
export function getNotifyChannelsConfig(): NotifyChannelsProductConfig | undefined {
  return loadProductConfig().notifyChannels
}

/** Network routing defaults from product.json; undefined when not configured. */
export function getNetworkPolicy(): NetworkPolicy | undefined {
  return loadProductConfig().networkPolicy
}

/**
 * Get IM channel permission defaults from product.json.
 * Returns undefined when no defaults are configured (open-source/personal builds).
 */
export function getImChannelsPermissionDefaults(): ImChannelsPermissionDefaults | undefined {
  return loadProductConfig().imChannels?.permissionControl
}

/**
 * Get the identity source dot-path from product.json.
 * Returns undefined when not configured — telemetry should fall back to
 * the anonymous per-install UUID.
 */
export function getIdentitySource(): string | undefined {
  return loadProductConfig().identitySource
}

/**
 * Get the store scene-category enumeration from product.json.
 * Returns undefined when not configured — the taxonomy resolver then falls
 * back to the built-in community set. Shape validation lives with the
 * resolver (store tier), not here.
 */
export function getStoreCategoriesConfig(): CategoryTaxonomy | undefined {
  return loadProductConfig().store?.categories
}

/**
 * Get the declared store identity provider type from product.json.
 * Returns undefined when no identity binding is configured (anonymous builds).
 */
export function getStoreIdentityProvider(): string | undefined {
  return loadProductConfig().identityProvider
}

/** The enterprise identity block from product.json, or undefined when the build has none. */
export function getEnterpriseIdentityConfig(): EnterpriseIdentityProductConfig | undefined {
  const value = loadProductConfig().enterpriseIdentity
  return value && typeof value.provider === 'string' && value.provider ? value : undefined
}

/** Whether this build offers the organization sign-in; the one answer for the desktop window, remote clients and the main process. */
export function offersOrgSignIn(): boolean {
  return !!getEnterpriseIdentityConfig()
}

/** Command-line tools that need the browser program host (`cliTools.browserHost`); empty when none. */
export function getBrowserHostToolIds(): string[] {
  const ids = loadProductConfig().cliTools?.browserHost
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string' && id !== '') : []
}

/** Provider types whose accounts come with the organization sign-in; empty without one. */
export function getOrganizationModelProviderTypes(): string[] {
  const accounts = getEnterpriseIdentityConfig()?.modelAccounts
  if (!Array.isArray(accounts)) return []
  return [...new Set(accounts.flatMap(account => typeof account?.aiSourceType === 'string' && account.aiSourceType ? [account.aiSourceType] : []))]
}

const isServerHost = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9.-]{1,253}$/.test(value)
const isPort = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value > 0 && value < 65536

let invalidMailReported = false
let invalidRefusalReported = false

const isLocalized = (value: unknown): boolean =>
  (typeof value === 'string' && value.trim() !== '') ||
  (!!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length > 0 &&
    Object.values(value).every(text => typeof text === 'string' && text.trim() !== ''))

function validRefusal(refusal: OrgMailboxRefusalHelp): boolean {
  if (!refusal || typeof refusal !== 'object' || !isLocalized(refusal.description)) return false
  if (refusal.docs === undefined) return true
  return typeof refusal.docs?.url === 'string' && /^https:\/\/\S+$/.test(refusal.docs.url) &&
    (refusal.docs.label === undefined || isLocalized(refusal.docs.label))
}

/** The organization's mail servers when the build declares a well-formed `enterpriseIdentity.mail`. */
export function getEnterpriseMailConfig(): EnterpriseMailConfig | undefined {
  const mail = getEnterpriseIdentityConfig()?.mail
  if (!mail) return undefined
  const valid = typeof mail.capability === 'string' && mail.capability !== '' &&
    isServerHost(mail.imap?.host) && isPort(mail.imap?.port) &&
    isServerHost(mail.smtp?.host) && isPort(mail.smtp?.port) && typeof mail.smtp?.secure === 'boolean' &&
    (mail.caldavUrl === undefined || (typeof mail.caldavUrl === 'string' && /^https:\/\//.test(mail.caldavUrl))) &&
    (mail.tlsCiphers === undefined || (typeof mail.tlsCiphers === 'string' && mail.tlsCiphers.length <= 1024))
  if (!valid) {
    if (!invalidMailReported) console.warn('[ProductConfig] Ignored an invalid enterpriseIdentity.mail block')
    invalidMailReported = true
    return undefined
  }
  if (mail.refusal !== undefined && !validRefusal(mail.refusal)) {
    if (!invalidRefusalReported) console.warn('[ProductConfig] Ignored an invalid enterpriseIdentity.mail.refusal; the generic text is used')
    invalidRefusalReported = true
    const { refusal: _invalid, ...rest } = mail
    return rest
  }
  return mail
}

/**
 * Get the telemetry config block from product.json.
 *
 * Returns undefined when not configured (open-source builds). When
 * present, `allowedSensitiveFields` whitelists which SENSITIVE_KEYS may
 * be forwarded to the telemetry backend — see telemetry provider's
 * sanitize pass for the enforcement.
 */
export function getTelemetryConfig(): ProductConfig['telemetry'] | undefined {
  return loadProductConfig().telemetry
}

/**
 * Get the federation gateway default from product.json.
 * Returns undefined when not configured (pure-LAN default).
 */
export function getProductFederationGatewayUrl(): string | undefined {
  return loadProductConfig().federation?.gatewayUrl
}

/**
 * Get the analytics config block from product.json.
 *
 * Returns undefined when not configured (open-source builds) — the
 * analytics service treats missing/empty identifiers as provider-disabled.
 */
export function getAnalyticsConfig(): ProductConfig['analytics'] | undefined {
  return loadProductConfig().analytics
}

/**
 * Resolve the system tray icon directory for the active build.
 *
 * `trayIconDir`, when set, is resolved relative to product.json's own
 * directory (same rule `resolveProviderPath` uses for `authProviders[].path`)
 * so it works both unpacked (dev) and inside app.asar (packaged). Falls back
 * to the built-in `resources/tray` when the field is absent.
 */
export function getTrayIconDir(): string {
  const configured = loadProductConfig().trayIconDir?.trim()
  const configDir = dirname(getProductConfigPath())
  if (!configured) return join(configDir, 'resources', 'tray')
  const cleanPath = configured.startsWith('./') ? configured.slice(2) : configured
  return join(configDir, cleanPath)
}

/**
 * Resolve the macOS app icon path used to preview the Dock icon in
 * unpackaged dev builds (see `macIcon` on ProductConfig). Same resolution
 * rule as `getTrayIconDir`.
 */
export function getMacIconPath(): string {
  const configured = loadProductConfig().macIcon?.trim()
  const configDir = dirname(getProductConfigPath())
  if (!configured) return join(configDir, 'resources', 'icon-macos-1024.png')
  const cleanPath = configured.startsWith('./') ? configured.slice(2) : configured
  return join(configDir, cleanPath)
}

/**
 * Get default product configuration (open-source version)
 */
function getDefaultProductConfig(): ProductConfig {
  return {
    name: 'Halo',
    appId: DEFAULT_APP_ID,
    version: '1.0.0',
    authProviders: [
      {
        type: 'custom',
        displayName: { en: 'Custom API', 'zh-CN': '自定义 API' },
        description: { en: 'Claude / OpenAI compatible', 'zh-CN': '兼容 Claude / OpenAI' },
        icon: 'key',
        iconBgColor: '#da7756',
        recommended: true,
        builtin: true,
        enabled: true
      }
    ]
  }
}

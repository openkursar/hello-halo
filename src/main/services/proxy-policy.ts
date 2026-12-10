/**
 * Proxy Policy
 *
 * Which proxy Halo's traffic takes and which hosts bypass it, decided once for
 * every route: requests the main process makes (proxy-fetch), the AI Browser
 * session while it follows the Settings proxy, and the environment of the
 * processes Halo starts — agent engines and the MCP servers they connect.
 *
 * The bypass list joins the local addresses, the NO_PROXY the app inherited
 * and the hosts the user listed in Settings. Its entries mean what Chromium's
 * bypass rules mean: "*" every host; ".example.com" and "*.example.com" the
 * subdomains, not example.com itself; any other host only itself; "host:port"
 * that port only; "10.0.0.0/8" an IP range. The main process matches requests
 * that way and the AI Browser gets the same rules while it follows the
 * Settings proxy. A child process gets the entries as written and reads them
 * by its own rules, some of which also count example.com for ".example.com" —
 * so ".example.com" plus "example.com" means the same everywhere.
 *
 * While the Settings proxy is on the internet, the private IPv4 ranges (10/8,
 * 172.16/12, 192.168/16) join that list: such a proxy cannot reach an intranet
 * gateway (see proxyIsOnInternet). A proxy on this computer (127.0.0.0/8, ::1,
 * localhost: a local client that applies its own rules, or an SSH tunnel into
 * the intranet) or at a private, link-local or shared 100.64/10 address (it
 * may be the intranet's own proxy, or a node of an overlay network such as
 * Tailscale) keeps receiving them. Names are never resolved, so any
 * other hostname counts as being on the internet. Where the system proxy is the
 * route its own rules decide, and a `proxyOnly` host inside a range still takes
 * the proxy.
 *
 * A server deployment on a split network (an intranet reached directly, a few
 * public services reachable only through an egress proxy) can also name the
 * eligible hosts for main-process requests (`proxyOnly`, same syntax), subject
 * to guarded-account requirements. Chromium does not implement this list.
 * Children get NO_PROXY entries only for known model/MCP endpoint host:ports;
 * other traffic follows the child's own proxy implementation.
 */

import { BlockList, isIP } from 'node:net'
import { getNetworkPolicy } from '../foundation/product-config'
import { isServerMode } from '../foundation/runtime-mode'

/** Reached directly by every route: the loopback router and other local services. */
const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]']

/** Private IPv4 ranges a proxy on the internet cannot route. */
export const PRIVATE_IPV4_RANGES: readonly string[] = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16']

/**
 * Addresses on this computer or a private, link-local or shared (100.64/10:
 * carrier-grade NAT, overlay networks such as Tailscale) network, where a
 * proxy may be the way into a private network.
 */
const NON_PUBLIC_ADDRESSES = new BlockList()
for (const range of [...PRIVATE_IPV4_RANGES, '127.0.0.0/8', '169.254.0.0/16', '0.0.0.0/8', '100.64.0.0/10']) {
  const [address, bits] = range.split('/')
  NON_PUBLIC_ADDRESSES.addSubnet(address, Number(bits), 'ipv4')
}
for (const [address, bits] of [['::', 128], ['::1', 128], ['fe80::', 10], ['fc00::', 7]] as const) {
  NON_PUBLIC_ADDRESSES.addSubnet(address, bits, 'ipv6')
}

const PROXY_URL_KEYS = ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy'] as const

/** Proxy variables whose value must be a URL with a scheme. */
const PROXY_ENV_KEYS = [...PROXY_URL_KEYS, 'ALL_PROXY', 'all_proxy'] as const

/** The network settings this policy reads (config `network`). */
export interface ProxySettings {
  /** Settings proxy URL; unset means the system proxy. */
  proxy?: string
  /** Hosts that bypass the proxy, as the user typed them. */
  noProxy?: string
  /** The only hosts that take the proxy (server mode only); see effectiveProxyOnly. */
  proxyOnly?: string[]
}

const SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i

const DEFAULT_PORTS: Record<string, string> = { 'http:': '80', 'https:': '443', 'ws:': '80', 'wss:': '443' }

/**
 * Entries of a NO_PROXY-style list, separated by commas, semicolons or
 * whitespace. A pasted URL keeps only its host and port; every other entry,
 * an IP range included, is kept as written.
 */
export function parseBypassList(value: string | undefined): string[] {
  const entries: string[] = []
  for (const raw of (value ?? '').split(/[\s,;]+/)) {
    const entry = (SCHEME.test(raw) ? urlHost(raw) : raw).toLowerCase()
    if (entry && !entries.includes(entry)) entries.push(entry)
  }
  return entries
}

function urlHost(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return ''
  }
}

function endpointHostPort(url: string): string {
  try {
    const parsed = new URL(url)
    const port = parsed.port || DEFAULT_PORTS[parsed.protocol]
    return port ? `${parsed.hostname}:${port}` : ''
  } catch {
    return ''
  }
}

/**
 * Whether a proxy is on the internet, so that it cannot reach a private
 * network: a public IP address or any hostname except `localhost`, which is
 * never resolved. Not a proxy on this computer or at a private or link-local
 * address, nor a missing or unreadable one: those keep every host on the proxy.
 */
export function proxyIsOnInternet(proxy: string | null | undefined): boolean {
  if (!proxy) return false
  let hostname: string
  try {
    // Read under http: so a socks5://127.1 host is normalised like any URL host.
    hostname = new URL(`http://${proxy.replace(SCHEME, '')}`).hostname.toLowerCase().replace(/\.$/, '')
  } catch {
    return false
  }
  const address = hostname.replace(/^\[(.*)\]$/, '$1')
  const family = isIP(address)
  if (family !== 0) return !NON_PUBLIC_ADDRESSES.check(address, family === 4 ? 'ipv4' : 'ipv6')
  return hostname !== 'localhost'
}

export interface ProxyBypassOptions {
  /** Include the private IPv4 ranges (default true). */
  privateRanges?: boolean
}

/** Local addresses, the private ranges unless left out, the inherited NO_PROXY, then the hosts listed in Settings. */
export function proxyBypassList(
  settings: ProxySettings | undefined,
  inherited: ReadonlyArray<string | undefined> = [],
  options: ProxyBypassOptions = {}
): string[] {
  const builtIn = options.privateRanges === false ? LOCAL_HOSTS : [...LOCAL_HOSTS, ...PRIVATE_IPV4_RANGES]
  return parseBypassList([...builtIn, ...inherited, settings?.noProxy].filter(Boolean).join(','))
}

type BypassRule =
  | { kind: 'all' }
  | { kind: 'range'; addresses: BlockList }
  | { kind: 'host'; host: string; port?: string }

/**
 * Whether a request goes direct under the list, read as described above.
 * Built once per list; an entry it cannot read (Chromium's "<local>", a range
 * that is not one) is left out.
 */
export function compileBypassList(list: readonly string[]): (url: string | URL) => boolean {
  const rules = list.map(readRule).filter((rule): rule is BypassRule => rule !== null)
  return (url) => {
    let parsed: URL
    try {
      parsed = typeof url === 'string' ? new URL(url) : url
    } catch {
      return false
    }
    const hostname = parsed.hostname.toLowerCase()
    const port = parsed.port || DEFAULT_PORTS[parsed.protocol] || ''
    const address = hostname.replace(/^\[(.*)\]$/, '$1')
    const family = isIP(address)
    return rules.some(rule => {
      if (rule.kind === 'all') return true
      if (rule.kind === 'range') return family !== 0 && rule.addresses.check(address, family === 4 ? 'ipv4' : 'ipv6')
      if (rule.port && rule.port !== port) return false
      if (rule.host.startsWith('*')) return hostname.endsWith(rule.host.slice(1))
      if (rule.host.startsWith('.')) return hostname.endsWith(rule.host)
      return hostname === rule.host
    })
  }
}

function readRule(entry: string): BypassRule | null {
  if (entry === '*') return { kind: 'all' }
  const range = /^\[?([^\]/]+)\]?\/(\d{1,3})$/.exec(entry)
  if (range) {
    const family = isIP(range[1])
    const bits = Number(range[2])
    if (!family || bits > (family === 4 ? 32 : 128)) return null
    const addresses = new BlockList()
    addresses.addSubnet(range[1], bits, family === 4 ? 'ipv4' : 'ipv6')
    return { kind: 'range', addresses }
  }
  if (entry.includes('/') || entry.startsWith('<')) return null
  const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(entry)
  if (bracketed) {
    return isIP(bracketed[1]) === 6 ? { kind: 'host', host: ipv6Hostname(bracketed[1]), port: bracketed[2] } : null
  }
  if (isIP(entry) === 6) return { kind: 'host', host: ipv6Hostname(entry) }
  const withPort = /^(.+):(\d+)$/.exec(entry)
  return withPort ? { kind: 'host', host: withPort[1], port: withPort[2] } : { kind: 'host', host: entry }
}

/** An IPv6 address the way a URL's hostname spells it: bracketed and compressed. */
function ipv6Hostname(address: string): string {
  try {
    return new URL(`http://[${address}]/`).hostname
  } catch {
    return `[${address}]`
  }
}

/** The list in the syntax of Chromium's bypass rules, which needs IPv6 addresses bracketed. */
export function chromiumBypassRules(list: readonly string[]): string {
  return list.map(entry => (isIP(entry) === 6 ? `[${entry}]` : entry)).join(',')
}

/**
 * The hosts that alone take the proxy, empty when every host may. Only a
 * server deployment applies them — the config value, else the product
 * default; on the desktop a non-empty list would silently take everything
 * else, the model API included, off a proxy the user set for all traffic.
 */
export function effectiveProxyOnly(configured: readonly string[] | undefined): string[] {
  if (!isServerMode()) return []
  return [...(configured ?? getNetworkPolicy()?.proxyOnly ?? [])]
}

/** Deployment proxy credentials stay in the process environment, never in config snapshots. */
export function serverProxyUrl(): string | undefined {
  if (!isServerMode()) return undefined
  for (const name of ['HALO_PROXY', 'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy']) {
    const value = process.env[name]?.trim()
    if (value) return value
  }
  return undefined
}

/** The endpoints of the remote servers in an MCP server map; local ones have no URL. */
export function mcpServerUrls(servers: Record<string, unknown> | null | undefined): string[] {
  return Object.values(servers ?? {}).flatMap(server => {
    const url = (server as { url?: unknown } | null)?.url
    return typeof url === 'string' ? [url] : []
  })
}

/**
 * The proxy part of a child process environment: the Settings proxy where the
 * inherited environment names none, the bypass list as NO_PROXY, and a scheme
 * for proxy URLs written without one (the CLI's HTTP client parses them with
 * `new URL()`, which rejects "127.0.0.1:7890").
 *
 * `sessionUrls` are the endpoints the process is known to reach (model API,
 * remote MCP servers). Under `proxyOnly`, the hosts of those it excludes are
 * added to NO_PROXY; without `proxyOnly` they change nothing. The private
 * ranges join NO_PROXY only when the Settings or deployment proxy is on the
 * internet and `proxyOnly` is not set, so a proxied private host still takes
 * the proxy.
 */
export function applyProxyEnv(
  env: Record<string, string | number | undefined>,
  settings: ProxySettings | undefined,
  sessionUrls: ReadonlyArray<string | undefined> = []
): void {
  const deploymentProxy = serverProxyUrl()
  const proxy = deploymentProxy ?? settings?.proxy?.trim()
  if (proxy) {
    for (const key of PROXY_URL_KEYS) {
      if (deploymentProxy || !env[key]) env[key] = proxy
    }
  }

  const proxyOnly = effectiveProxyOnly(settings?.proxyOnly)
  const proxied = proxyOnly.length > 0 ? compileBypassList(proxyOnly) : null
  const excluded = proxied ? sessionUrls.flatMap(url => (url && !proxied(url) ? [endpointHostPort(url)] : [])) : []

  const noProxy = proxyBypassList(
    { noProxy: [settings?.noProxy, ...excluded].filter(Boolean).join(',') },
    [env.NO_PROXY, env.no_proxy].map(value => value?.toString()),
    { privateRanges: proxyIsOnInternet(proxy) && proxyOnly.length === 0 }
  ).join(',')
  env.NO_PROXY = noProxy
  env.no_proxy = noProxy

  for (const key of PROXY_ENV_KEYS) {
    const value = env[key]
    if (typeof value === 'string' && value && !/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
      env[key] = `http://${value}`
    }
  }
}

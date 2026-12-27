/**
 * Guard for `api.getConfig()` responses used to make observability decisions:
 * distinguishes a VERIFIED server config from an unreadable-fallback default
 * config (`configEpoch: -1` / CONFIG_UNREADABLE), which must never be treated
 * as a verified Off state.
 */

export function isVerifiedConfigRead(res: unknown): res is { success: true; data: Record<string, unknown> } {
  if (!res || typeof res !== 'object') return false
  const r = res as Record<string, unknown>
  if (r.success !== true || !r.data || typeof r.data !== 'object') return false
  if (r.code === 'CONFIG_UNREADABLE') return false
  // configEpoch -1 marks a fallback-to-defaults read when config.json could not be read.
  if (r.configEpoch === -1) return false
  return true
}

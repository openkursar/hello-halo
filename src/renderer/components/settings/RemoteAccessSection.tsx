/**
 * Remote Access Section Component
 * Manages remote access and tunnel settings
 */

import { useState, useEffect, useRef } from 'react'
import { RefreshCw } from 'lucide-react'
import { useTranslation } from '../../i18n'
import { Switch, switchRowHover } from '../ui/Switch'
import { api } from '../../api'
import { useSecurityPolicy } from '../../hooks/useSecurityPolicy'
import {
  PASSWORD_MIN_LENGTH,
  PASSWORD_MAX_LENGTH,
  checkPasswordPolicy,
  type PasswordPolicyCode,
} from '../../../shared/auth/password-policy'
import type { RemoteAccessStatus } from './types'
import type { RemoteConnection } from '../../../shared/rpc/contracts/remote.contract'

function ConnectionDetails({ refresh }: { refresh: () => void }) {
  const { t } = useTranslation()
  const [rows, setRows] = useState<RemoteConnection[] | null>([])
  const [revision, reload] = useState(0)
  useEffect(() => {
    let current = true
    const invalidate = () => { current = false; reload(value => value + 1) }
    const off = api.onRemoteClientCount(invalidate)
    void api.getRemoteConnections().then(result => {
      if (current) setRows(result.success ? result.data as RemoteConnection[] : null)
    }).catch(() => { if (current) setRows(null) })
    return () => { current = false; off() }
  }, [revision])

  if (rows?.length === 0) return null
  return <div className="rounded-lg bg-secondary/50 p-4">
    <div className="flex items-center justify-between gap-2">
      <span className="text-sm text-muted-foreground">{t('Active connections')}</span>
      <div className="flex items-center gap-2">
        {rows && <span className="text-sm text-halo-success">{t('{{count}} connections', { count: rows.length })}</span>}
        <button onClick={() => { refresh(); reload(value => value + 1) }} title={t('Refresh')} aria-label={t('Refresh')}
          className="text-muted-foreground hover:text-foreground transition-colors">
          <RefreshCw className="w-3.5 h-3.5" />
        </button>
      </div>
    </div>
    {!rows ? <p role="alert" className="text-sm text-destructive">{t('Could not load connections')}</p> :
      <ul className="mt-2 space-y-1.5">{rows.map(row => {
        const source = row.source === 'relay' ? 'Halo Relay' : row.source === 'local' ? t('Local or proxy connection') : t('Direct connection')
        const time = new Date(row.connectedAt)
        const mobile = /Android|iOS/.test(row.device)
        const computer = /Windows|macOS|Linux/.test(row.device)
        return <li key={row.id} className="flex items-center justify-between gap-2 px-2.5 py-1.5 text-xs">
          <div className="min-w-0 [overflow-wrap:anywhere]">
            <bdi className="font-medium">{row.account || source}</bdi>
            {row.account && <span className="ml-2 text-muted-foreground">{source}</span>}
            {row.address && <span className="ml-2 text-muted-foreground">{row.address}</span>}
            {row.device && <span className="ml-2 text-muted-foreground">{row.device}</span>}
          </div>
          <div className="flex shrink-0 items-center gap-2 text-muted-foreground">
            {(mobile || computer) && <span className="text-primary">{mobile ? t('Phone') : t('Computer')}</span>}
            <time dateTime={time.toISOString()} title={time.toLocaleString()}>{time.toTimeString().slice(0, 5)}</time>
          </div>
        </li>
      })}</ul>}
  </div>
}

type TranslateFn = (text: string, options?: Record<string, unknown>) => string

/**
 * Map a failing policy result to a single, localized message. The
 * structural rules live in `shared/auth/password-policy` so this view
 * never drifts from the main-side enforcement; only the wording is
 * renderer-owned (because it must go through `t()`).
 */
function describePolicyFailure(codes: PasswordPolicyCode[], t: TranslateFn): string {
  const [first] = codes
  if (first === 'NOT_A_STRING') return t('Password is required')
  if (first === 'TOO_SHORT') {
    return t('Password must be at least {{min}} characters', { min: PASSWORD_MIN_LENGTH })
  }
  if (first === 'TOO_LONG') {
    return t('Password must be at most {{max}} characters', { max: PASSWORD_MAX_LENGTH })
  }

  const fragments: string[] = []
  if (codes.includes('MISSING_UPPER')) fragments.push(t('uppercase letter'))
  if (codes.includes('MISSING_LOWER')) fragments.push(t('lowercase letter'))
  if (codes.includes('MISSING_DIGIT')) fragments.push(t('digit'))
  return t('Password must include: {{items}}', { items: fragments.join(', ') })
}

export function RemoteAccessSection({ children }: { children?: React.ReactNode }) {
  const { t } = useTranslation()

  const securityPolicy = useSecurityPolicy()
  const [remoteStatus, setRemoteStatus] = useState<RemoteAccessStatus | null>(null)
  // Manual mode is authoritative even when the cached policy is unavailable.
  const tunnelDisabledByPolicy = remoteStatus?.configuredRelay !== undefined
    ? !remoteStatus.configuredRelay || remoteStatus.tunnel.mode !== 'relay'
    : !securityPolicy || securityPolicy.tunnelSafe === true
  const [isEnablingRemote, setIsEnablingRemote] = useState(false)
  const [isEnablingTunnel, setIsEnablingTunnel] = useState(false)
  const [qrCode, setQrCode] = useState<string | null>(null)
  const [showPassword, setShowPassword] = useState(false)
  const [isEditingPassword, setIsEditingPassword] = useState(false)
  const [customPassword, setCustomPassword] = useState('')
  const [passwordError, setPasswordError] = useState<string | null>(null)
  const [isSavingPassword, setIsSavingPassword] = useState(false)
  // Surfaced when the persisted credential could not be decoded. The
  // backend has already cleared the bad blob and disabled the feature, so
  // re-toggling will succeed with a fresh PIN; the message tells the user
  // why their previously paired devices stopped working.
  const [enableError, setEnableError] = useState<string | null>(null)

  // Change-address flow (revoke + re-issue a new permanent hostname)
  const [showReset, setShowReset] = useState(false)
  const [isResetting, setIsResetting] = useState(false)
  const [resetError, setResetError] = useState<string | null>(null)
  const [tunnelError, setTunnelError] = useState<string | null>(null)

  // A count can arrive while the initial snapshot or a manual refresh is in flight.
  const latestCount = useRef<{ clients: number } | null>(null)
  useEffect(() => {
    const unsubscribeCount = api.onRemoteClientCount(clients => {
      latestCount.current = { clients }
      setRemoteStatus(status => status && status.clients !== clients ? { ...status, clients } : status)
    })
    const unsubscribe = api.onRemoteStatusChange((data) => {
      const status = data as RemoteAccessStatus
      latestCount.current = { clients: status.clients }
      setRemoteStatus(status)
    })
    loadRemoteStatus()

    return () => {
      unsubscribeCount()
      unsubscribe()
    }
  }, [])

  // Load the QR when it encodes something scannable. A relay QR encodes the
  // browser entry and exists from the pairing stage onward; a Cloudflare QR
  // encodes the public URL and needs the live tunnel. LAN-only shows none —
  // scanning it off-network reads as a bug.
  const relayEntryReady = remoteStatus?.tunnel.mode === 'relay' &&
    (remoteStatus.tunnel.status === 'running' || remoteStatus.tunnel.status === 'starting')
  const publicTunnelReady = remoteStatus?.tunnel.mode !== 'relay' && remoteStatus?.tunnel.status === 'running' && !!remoteStatus.tunnel.url
  const qrReady = !!(remoteStatus?.enabled && (relayEntryReady || publicTunnelReady))
  useEffect(() => {
    if (qrReady) {
      loadQRCode()
    } else {
      setQrCode(null)
    }
  }, [qrReady, remoteStatus?.tunnel.url])

  const loadRemoteStatus = async () => {
    try {
      const before = latestCount.current
      const response = await api.getRemoteStatus()
      if (response.success && response.data) {
        const status = response.data as RemoteAccessStatus
        setRemoteStatus(before === latestCount.current ? status : { ...status, ...latestCount.current })
      }
    } catch (error) {
      console.error('[RemoteAccessSection] loadRemoteStatus error:', error)
    }
  }

  const loadQRCode = async () => {
    const response = await api.getRemoteQRCode(false)
    if (response.success && response.data) {
      setQrCode((response.data as any).qrCode)
    }
  }

  const handleToggleRemote = async () => {
    if (remoteStatus?.enabled) {
      const response = await api.disableRemoteAccess()
      if (response.success) {
        setRemoteStatus(null)
        setQrCode(null)
        setEnableError(null)
      }
      return
    }
    setIsEnablingRemote(true)
    setEnableError(null)
    try {
      const before = latestCount.current
      const response = await api.enableRemoteAccess()
      if (response.success && response.data) {
        const status = response.data as RemoteAccessStatus
        setRemoteStatus(before === latestCount.current ? status : { ...status, ...latestCount.current })
      } else if (response.code === 'CREDENTIAL_RESTORE_FAILED') {
        setEnableError(
          t(
            'Stored access credential could not be decoded and has been cleared. Toggle remote access on again to generate a new password, then re-pair your devices.',
          ),
        )
      } else {
        setEnableError(response.error || t('Failed to enable remote access'))
      }
    } catch (error) {
      setEnableError(t('Failed to enable remote access'))
    } finally {
      setIsEnablingRemote(false)
    }
  }

  const relayConnecting = remoteStatus?.tunnel.mode === 'relay' && remoteStatus.tunnel.status === 'starting'
  const canStopTunnel = remoteStatus?.tunnel.status === 'running' || relayConnecting
  const tunnelBusy = isEnablingTunnel || (remoteStatus?.tunnel.status === 'starting' && !relayConnecting)

  const handleToggleTunnel = async () => {
    if (canStopTunnel) {
      await api.disableTunnel()
    } else {
      setIsEnablingTunnel(true)
      setTunnelError(null)
      try {
        const result = await api.enableTunnel()
        if (!result.success) setTunnelError(result.error || 'Connection failed')
      } catch {
        setTunnelError('Connection failed')
      } finally {
        setIsEnablingTunnel(false)
      }
    }
    // Tunnel status and socket count arrive independently; no polling needed.
  }

  const copyToClipboard = (text: string) => {
    navigator.clipboard.writeText(text)
  }

  const handleResetAddress = async () => {
    setIsResetting(true)
    setResetError(null)
    try {
      const response = await api.resetTunnelAddress()
      if (response.success) {
        setShowReset(false)
        loadRemoteStatus()
      } else if (response.code === 'ISSUER_RATE_LIMITED') {
        setResetError(t("Your network reached today's limit for address changes. Try again after the limit resets (within 24 hours)."))
      } else {
        setResetError(response.error || t('Failed to change address'))
      }
    } catch {
      setResetError(t('Failed to change address'))
    } finally {
      setIsResetting(false)
    }
  }

  return (
    <section id="remote" className="bg-card rounded-xl border border-border-faint p-6">
      <h2 className="text-lg font-medium mb-4">{t('Remote Access')}</h2>

      {/* Security Warning */}
      <div className="bg-amber-500/10 border border-amber-500/30 rounded-lg p-4 mb-4">
        <div className="flex items-start gap-3">
          <span className="text-amber-500 text-xl">⚠️</span>
          <div className="text-sm">
            <p className="text-amber-500 font-medium mb-1">{t('Security Warning')}</p>
            <p className="text-amber-500/80">
              {t('After enabling remote access, anyone with the password can fully control your computer (read/write files, execute commands). Do not share the access password with untrusted people.')}
            </p>
          </div>
        </div>
      </div>

      <div className="space-y-4">
        {/* Enable/Disable Toggle */}
        <div className={`flex items-center justify-between py-1.5 ${switchRowHover}`}>
          <div>
            <p className="font-medium">{t('Enable Remote Access')}</p>
            <p className="text-sm text-muted-foreground">
              {t('Allow access to Halo from other devices')}
            </p>
          </div>
          <Switch checked={remoteStatus?.enabled || false} onCheckedChange={() => handleToggleRemote()} disabled={isEnablingRemote || remoteStatus?.relayStopUnsaved === 'all'} />
        </div>

        {enableError && (
          <div className="bg-red-500/10 border border-red-500/30 rounded-lg p-3">
            <p className="text-sm text-red-500">{enableError}</p>
          </div>
        )}

        {/* Remote Access Details */}
        {remoteStatus?.relayStopUnsaved && (
          <div role="alert" className="flex items-center justify-between gap-3 rounded-lg bg-destructive/10 p-3 text-sm text-destructive">
            <span>{remoteStatus.relayStopUnsaved === 'all'
              ? t('LAN access and the relay stopped, but the settings were not saved. Both may restart with the app. Retry saving to keep them off.')
              : t('Relay stopped, but the setting was not saved. It may reconnect on restart. Retry saving to keep it off.')}</span>
            <button
              className="shrink-0 rounded-lg px-3 py-2 hover:bg-destructive/10"
              onClick={() => remoteStatus.relayStopUnsaved === 'all' ? api.disableRemoteAccess() : api.disableTunnel()}
            >
              {t('Retry')}
            </button>
          </div>
        )}

        {remoteStatus?.enabled && (
          <>
            {/* Local Access */}
            <div className="bg-secondary/50 rounded-lg p-4 space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-sm text-muted-foreground">{t('Local Address')}</span>
                <div className="flex items-center gap-2">
                  <code className="text-sm bg-background px-2 py-1 rounded">
                    {remoteStatus.server.localUrl}
                  </code>
                  <button
                    onClick={() => copyToClipboard(remoteStatus.server.localUrl || '')}
                    className="text-xs text-muted-foreground hover:text-foreground"
                  >
                    {t('Copy')}
                  </button>
                </div>
              </div>

              {remoteStatus.server.lanUrl && (
                <div className="flex items-center justify-between">
                  <span className="text-sm text-muted-foreground">{t('LAN Address')}</span>
                  <div className="flex items-center gap-2">
                    <code className="text-sm bg-background px-2 py-1 rounded">
                      {remoteStatus.server.lanUrl}
                    </code>
                    <button
                      onClick={() => copyToClipboard(remoteStatus.server.lanUrl || '')}
                      className="text-xs text-muted-foreground hover:text-foreground"
                    >
                      {t('Copy')}
                    </button>
                  </div>
                </div>
              )}

              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-sm text-muted-foreground">{t('Access Password')}</span>
                  {!isEditingPassword ? (
                    <div className="flex items-center gap-2">
                      <code className="text-sm bg-background px-2 py-1 rounded font-mono tracking-wider">
                        {showPassword ? remoteStatus.server.token : '••••••••'}
                      </code>
                      <button
                        onClick={() => setShowPassword(!showPassword)}
                        className="text-xs text-muted-foreground hover:text-foreground"
                      >
                        {showPassword ? t('Hide') : t('Show')}
                      </button>
                      <button
                        onClick={() => copyToClipboard(remoteStatus.server.token || '')}
                        className="text-xs text-muted-foreground hover:text-foreground"
                      >
                        {t('Copy')}
                      </button>
                      <button
                        onClick={() => {
                          setIsEditingPassword(true)
                          setCustomPassword('')
                          setPasswordError(null)
                        }}
                        className="text-xs text-primary hover:text-primary/80"
                      >
                        {t('Edit')}
                      </button>
                    </div>
                  ) : (
                    <div className="flex items-center gap-2">
                      <input
                        type="password"
                        value={customPassword}
                        onChange={(e) => {
                          setCustomPassword(e.target.value)
                          setPasswordError(null)
                        }}
                        placeholder={t('8-64 chars, mixed case + digit')}
                        maxLength={PASSWORD_MAX_LENGTH}
                        className="w-56 px-2 py-1 text-sm bg-input rounded border border-border focus:border-primary focus:outline-none"
                      />
                      <button
                        onClick={async () => {
                          const policy = checkPasswordPolicy(customPassword)
                          if (!policy.ok) {
                            setPasswordError(describePolicyFailure(policy.codes, t))
                            return
                          }
                          setIsSavingPassword(true)
                          setPasswordError(null)
                          try {
                            const res = await api.setRemotePassword(customPassword)
                            if (res.success) {
                              setIsEditingPassword(false)
                              setCustomPassword('')
                              loadRemoteStatus()
                            } else {
                              setPasswordError(res.error ? t(res.error) : t('Failed to set password'))
                            }
                          } catch (error) {
                            setPasswordError(t('Failed to set password'))
                          } finally {
                            setIsSavingPassword(false)
                          }
                        }}
                        disabled={isSavingPassword || customPassword.length < PASSWORD_MIN_LENGTH}
                        className="text-xs px-2 py-1 bg-primary text-primary-foreground rounded hover:bg-primary/90 disabled:opacity-50"
                      >
                        {isSavingPassword ? t('Saving...') : t('Save')}
                      </button>
                      <button
                        onClick={() => {
                          setIsEditingPassword(false)
                          setCustomPassword('')
                          setPasswordError(null)
                        }}
                        className="text-xs text-muted-foreground hover:text-foreground"
                      >
                        {t('Cancel')}
                      </button>
                    </div>
                  )}
                </div>
                {passwordError && (
                  <p className="text-xs text-red-500">{passwordError}</p>
                )}
              </div>
            </div>

            {remoteStatus.clients > 0 && <ConnectionDetails refresh={loadRemoteStatus} />}

            {!remoteStatus.relayStopUnsaved && !tunnelDisabledByPolicy && (
              <div className="pt-4 border-t border-border space-y-3">
                <div className="flex items-center justify-between">
                  <div>
                    <p className="font-medium">{t('Internet Access')}</p>
                    <p className="text-sm text-muted-foreground">
                      {t('Access this device from anywhere through the relay')}
                    </p>
                  </div>
                  <button
                    onClick={handleToggleTunnel}
                    disabled={tunnelBusy}
                    className={`shrink-0 px-4 py-2 rounded-lg text-sm transition-colors ${
                      canStopTunnel
                        ? 'bg-destructive/20 text-destructive hover:bg-destructive/30'
                        : 'bg-primary/20 text-primary hover:bg-primary/30'
                    }`}
                  >
                    {tunnelBusy ? t('Connecting...') : canStopTunnel ? t('Turn Off') : t('Turn On')}
                  </button>
                </div>

                {(remoteStatus.tunnel.status === 'running' ||
                  remoteStatus.tunnel.status === 'starting') &&
                  remoteStatus.tunnel.url && (
                  <div
                    className={`rounded-lg p-4 space-y-3 border ${
                      remoteStatus.tunnel.status === 'running'
                        ? 'bg-green-500/10 border-green-500/30'
                        : 'bg-secondary/50 border-border'
                    }`}
                  >
                    <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
                      <span
                        className={`text-sm ${
                          remoteStatus.tunnel.status === 'running' ? 'text-green-500' : 'text-muted-foreground'
                        }`}
                      >
                        {remoteStatus.tunnel.mode === 'named'
                          ? t('Permanent Address')
                          : remoteStatus.tunnel.mode === 'relay'
                            ? t('Relay Address')
                            : t('Public Address')}
                        {remoteStatus.tunnel.status === 'starting' && (
                          <span className="ml-2 text-xs text-amber-500 animate-pulse">
                            {t('Connecting...')}
                          </span>
                        )}
                      </span>
                      <div className="flex items-center gap-2 min-w-0">
                        <code
                          className={`text-sm bg-background px-2 py-1 rounded truncate ${
                            remoteStatus.tunnel.status === 'running' ? 'text-green-500' : 'text-foreground'
                          }`}
                        >
                          {remoteStatus.tunnel.url}
                        </code>
                        <button
                          onClick={() => copyToClipboard(remoteStatus.tunnel.url || '')}
                          className="text-xs text-muted-foreground hover:text-foreground shrink-0"
                        >
                          {t('Copy')}
                        </button>
                      </div>
                    </div>
                    {remoteStatus.tunnel.status === 'starting' ? (
                      <p className="text-xs text-muted-foreground">
                        {t('Your address is ready — establishing the connection, usually a few seconds.')}
                      </p>
                    ) : remoteStatus.tunnel.mode === 'relay' ? (
                      <p className="text-xs text-muted-foreground">
                        {t('This address is provided by the relay gateway and stays the same across restarts.')}
                      </p>
                    ) : remoteStatus.tunnel.mode === 'named' ? (
                      <p className="text-xs text-muted-foreground">
                        {t('This address is permanently bound to this device and restores automatically after restarts.')}
                      </p>
                    ) : (
                      <p className="text-xs text-amber-500">
                        {remoteStatus.tunnel.fallbackReason === 'issuer_rate_limited'
                          ? t("Temporary address — your network reached today's limit for permanent-address requests. This is a product limit, not an error. Your permanent address will be restored automatically after the limit resets (within 24 hours).")
                          : remoteStatus.tunnel.fallbackReason === 'issuer_rejected'
                            ? t('Temporary address — this device identity was rejected by the address service.')
                            : t('Temporary address — the issuing service was unreachable, so this link changes on every restart. It will switch back to your permanent address automatically next time.')}
                      </p>
                    )}
                  </div>
                )}

                {(remoteStatus.tunnel.status === 'error' || (tunnelError && remoteStatus.tunnel.status === 'stopped')) && (
                  <div role="alert" className="bg-destructive/10 rounded-lg p-3">
                    <p className="text-sm text-destructive">
                      {t('Tunnel connection failed')}: {t(remoteStatus.tunnel.error || tunnelError || 'Connection failed')}
                    </p>
                  </div>
                )}

                {remoteStatus.tunnel.mode === 'relay' && (
                  <div className="flex items-center justify-between rounded-lg border border-border-faint bg-secondary/50 px-4 py-3">
                    <span className="text-sm text-muted-foreground">
                      {t('Relay tunnel')}
                    </span>
                    <span className={`flex items-center gap-2 text-sm ${remoteStatus.relay?.connected ? '' : 'text-muted-foreground'}`}>
                      <span className={`inline-block h-2 w-2 rounded-full ${remoteStatus.relay?.connected ? 'bg-green-500' : 'bg-muted-foreground/40'}`} />
                      {remoteStatus.relay?.connected ? (
                        <>
                          <span className="font-medium">{remoteStatus.relay.name}</span>
                          <span className="text-muted-foreground">{t('Connected')}</span>
                        </>
                      ) : (
                        remoteStatus.relayPairing ? t('Pairing…') : relayConnecting ? t('Connecting...') : t('Not connected')
                      )}
                    </span>
                  </div>
                )}

                {remoteStatus.tunnel.mode === 'relay' && remoteStatus.relayPairing && (
                  <div className="rounded-lg border border-primary/40 bg-primary/5 p-4">
                    <div className="flex items-center justify-between gap-4">
                      <div className="min-w-0">
                        <p className="text-sm font-medium">
                          {t('Relay pairing code')}
                        </p>
                        <p className="mt-1 text-xs text-muted-foreground">
                          {t(
                            'Enter this code on your phone\'s "My Devices" page to bind this computer. Valid for {{minutes}} minutes.',
                            { minutes: Math.max(1, Math.ceil((remoteStatus.relayPairing.expiresAt - Date.now()) / 60000)) }
                          )}
                        </p>
                      </div>
                      <code
                        className="shrink-0 rounded-lg bg-background border border-border px-4 py-2 text-2xl font-semibold tracking-[0.4em]"
                        style={{ fontFamily: 'ui-monospace, monospace' }}
                      >
                        {remoteStatus.relayPairing.code}
                      </code>
                    </div>
                  </div>
                )}

                {remoteStatus.tunnel.mode !== 'relay' && (
                <div>
                  <button
                    onClick={() => {
                      setShowReset(!showReset)
                      setResetError(null)
                    }}
                    className="text-xs text-muted-foreground hover:text-foreground underline underline-offset-2"
                  >
                    {t('Change address')}
                  </button>

                  {showReset && (
                    <div className="mt-3 bg-amber-500/10 border border-amber-500/30 rounded-lg p-4 space-y-3">
                      <p className="text-sm text-amber-500">
                        {t('Get a new permanent address for this device. The current address stops working immediately and cannot be reclaimed — update any bookmarks or integrations that use it.')}
                      </p>
                      <div className="flex items-center gap-3">
                        <button
                          onClick={handleResetAddress}
                          disabled={isResetting}
                          className="text-xs px-3 py-1.5 bg-amber-500/20 text-amber-500 rounded hover:bg-amber-500/30 disabled:opacity-50"
                        >
                          {isResetting ? t('Changing...') : t('Confirm and change address')}
                        </button>
                        <button
                          onClick={() => setShowReset(false)}
                          className="text-xs text-muted-foreground hover:text-foreground"
                        >
                          {t('Cancel')}
                        </button>
                      </div>
                      {resetError && <p className="text-xs text-red-500">{resetError}</p>}
                    </div>
                  )}
                </div>
                )}
              </div>
            )}

            {/* QR Code */}
            {qrCode && (
              <div className="pt-4 border-t border-border">
                <p className="font-medium mb-3">{t('Scan to Access')}</p>
                <div className="flex flex-col items-center gap-3">
                  <div className="bg-white p-3 rounded-xl">
                    <img src={qrCode} alt="QR Code" className="w-48 h-48" />
                  </div>
                  <div className="text-center text-sm">
                    <p className="text-muted-foreground">
                      {t('Scan with your phone to open your address — works on any network')}
                    </p>
                  </div>
                </div>
              </div>
            )}
          </>
        )}
        {children}
      </div>
    </section>
  )
}

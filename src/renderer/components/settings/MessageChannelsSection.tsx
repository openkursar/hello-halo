/**
 * Message Channels Section Component (消息渠道)
 *
 * Unified settings section that merges:
 * - IM Channels (bidirectional, multi-instance: WeCom Bot, Feishu Bot, etc.)
 * - Notification Channels (one-way push: email, wecom app, dingtalk, feishu, webhook)
 *
 * IM Channels support multiple instances per provider type, each bound to
 * a specific digital human. Instances are rendered as an accordion list
 * inside the provider's card.
 *
 * IM Sessions are NOT shown here — they live in the digital human config.
 */

import { useState, useCallback, useRef, useEffect, useMemo, useId, type ReactNode } from 'react'
import type { TFunction } from 'i18next'
import {
  Mail, MessageSquare, Bell, Webhook, Loader2,
  CheckCircle, XCircle, ChevronDown, RefreshCw,
  Plus, Trash2, MoreVertical, Smartphone, Send,
  QrCode, ExternalLink, UserCheck, Eye, EyeOff,
} from 'lucide-react'
import { useTranslation, getCurrentLanguage } from '../../i18n'
import { Switch, switchRowHover } from '../ui/Switch'
import { api } from '../../api'
import type { ApiResponse } from '../../api/_shared'
import { useAppsStore } from '../../stores/apps.store'
import { useTeamStore } from '../../stores/team.store'
import { useOrgSignInStore } from '../../stores/org-sign-in.store'
import { isElectron } from '../../api/transport'
import { orgSignInOffered } from '../../api/enterprise-identity.api'
import { OrgMailboxRow } from '../org-sign-in/OrgMailboxRow'
import { orgMailboxUsesClientPassword } from '../org-sign-in/org-sign-in-view'
import type { HaloConfig } from '../../types'
import { resolveLocalizedText } from '../../../shared/types'
import { NOTIFICATION_CHANNEL_META } from '../../../shared/types/notification-channels'
import type {
  ChannelDocsLink,
  NotificationChannelType,
  NotificationChannelsConfig,
  NotifyChannelsProductConfig,
} from '../../../shared/types/notification-channels'
import {
  imCredentialId,
  mergeImChannelInstancePatches,
  type ImChannelInstanceConfig,
  type ImChannelInstancePatch,
  type ImChannelInstanceStatus,
} from '../../../shared/types/im-channel'
import { ChannelBackendSelect, ChannelBackendName } from './ChannelBackendSelect'
import { getImBotLabel } from '../apps/im-channel-labels'
import { Disclosure } from '../ui/Disclosure'
import type {
  ChannelBackendApp,
  ChannelBackendTeam,
  ChannelBackendValue,
} from './ChannelBackendSelect'
import { WeixinIlinkInstanceCard } from './WeixinIlinkInstanceCard'
import { WecomScanAuthDialog } from './WecomScanAuthDialog'
import { FeishuInstanceCard } from './FeishuInstanceCard'
import { FeishuScanAuthDialog } from './FeishuScanAuthDialog'
import { ImInstancePermissionSection } from './ImInstancePermissionSection'
import { defaultGuestPolicy } from '../../../shared/apps/capability-policy'
import type { ImPermissionDefaults } from './ImInstancePermissionSection'
import { Popover, PopoverTrigger, PopoverContent } from '../ui/Popover'
import { HelpHint } from '../ui/HelpHint'
import { ImProcessingNoticeRow } from './ImProcessingNoticeRow'
import { ImLinkStatusNotice, imConnectionState, imLinkView, imSectionSummary } from './ImLinkStatus'
import { effectiveSmtpPort, parseSmtpPort, smtpPortAfterSecureChange } from './smtp-port'
import { hasPasteWhitespace, trimPastedValue } from '../../../shared/pasted-value'
import { useNotifyChannelDraft } from './use-notify-channel-draft'
import { useAppStore } from '../../stores/app.store'

// ============================================
// Types
// ============================================

interface MessageChannelsSectionProps {
  config: HaloConfig | null
  setConfig: (config: HaloConfig) => void
}

interface TestResult {
  success: boolean
  error?: string
}

/** Field descriptor for data-driven form rendering */
interface FieldDef {
  key: string
  label: string
  type: 'text' | 'password' | 'number' | 'toggle' | 'select'
  placeholder?: string
  required?: boolean
  whitespace?: 'trim' | 'warn'
  options?: { value: string; label: string }[]
  nested?: string
  /** Optional group for collapsible sections (e.g. 'advanced') */
  group?: string
}

/** Notification channel descriptor */
interface NotifyChannelDef {
  id: string
  notifyType: NotificationChannelType
  icon: typeof Mail
  labelKey: string
  description: string
  fields: FieldDef[]
}

// ============================================
// Notification Channel Definitions
// ============================================

/** Labels and descriptions are literal t() calls so the translation extractor finds them; sample values stay as typed. */
function buildNotifyChannelDefs(t: TFunction): NotifyChannelDef[] {
  return [
    {
      id: 'email',
      notifyType: 'email',
      icon: Mail,
      labelKey: NOTIFICATION_CHANNEL_META.email.labelKey,
      description: t('Send notifications via SMTP email'),
      fields: [
        { key: 'smtp.host', label: t('SMTP Host'), type: 'text', whitespace: 'trim', placeholder: 'smtp.gmail.com', required: true, nested: 'smtp.host' },
        { key: 'smtp.port', label: t('SMTP Port'), type: 'number', required: true, nested: 'smtp.port' },
        { key: 'smtp.secure', label: t('Use SSL/TLS'), type: 'toggle', nested: 'smtp.secure' },
        { key: 'smtp.user', label: t('Username'), type: 'text', whitespace: 'trim', placeholder: 'user@example.com', required: true, nested: 'smtp.user' },
        { key: 'smtp.password', label: t('Password'), type: 'password', whitespace: 'warn', placeholder: t('App password'), required: true, nested: 'smtp.password' },
        { key: 'defaultTo', label: t('Default Recipient'), type: 'text', whitespace: 'trim', placeholder: 'recipient@example.com', required: true },
        { key: 'caldavUrl', label: t('CalDAV URL'), type: 'text', whitespace: 'trim', placeholder: 'https://{host}/dav/users/{email}/calendars/default/', group: 'advanced' },
        { key: 'tlsCiphers', label: t('TLS Ciphers'), type: 'text', whitespace: 'trim', placeholder: t('Auto (system default)'), group: 'advanced' },
      ],
    },
    {
      id: 'wecom',
      notifyType: 'wecom',
      icon: MessageSquare,
      labelKey: NOTIFICATION_CHANNEL_META.wecom.labelKey,
      description: t('Send notifications via WeChat Work (企业微信)'),
      fields: [
        { key: 'corpId', label: t('Corp ID'), type: 'text', whitespace: 'trim', placeholder: 'ww...', required: true },
        { key: 'agentId', label: t('Agent ID'), type: 'number', placeholder: '1000002', required: true },
        { key: 'secret', label: t('Secret'), type: 'password', required: true },
        { key: 'defaultToUser', label: t('Default User ID'), type: 'text', whitespace: 'trim', placeholder: t('userid (optional)') },
        { key: 'defaultToParty', label: t('Default Party ID'), type: 'text', whitespace: 'trim', placeholder: t('party id (optional)') },
      ],
    },
    {
      id: 'dingtalk',
      notifyType: 'dingtalk',
      icon: Bell,
      labelKey: NOTIFICATION_CHANNEL_META.dingtalk.labelKey,
      description: t('Send notifications via DingTalk (钉钉)'),
      fields: [
        { key: 'appKey', label: t('App Key'), type: 'text', whitespace: 'trim', required: true },
        { key: 'appSecret', label: t('App Secret'), type: 'password', required: true },
        { key: 'agentId', label: t('Agent ID'), type: 'number', placeholder: '0', required: true },
        { key: 'robotCode', label: t('Robot Code'), type: 'text', whitespace: 'trim', placeholder: t('Robot code (optional)') },
        { key: 'defaultChatId', label: t('Default Chat ID'), type: 'text', whitespace: 'trim', placeholder: t('Chat ID (optional)') },
      ],
    },
    {
      id: 'feishu',
      notifyType: 'feishu',
      icon: MessageSquare,
      labelKey: NOTIFICATION_CHANNEL_META.feishu.labelKey,
      description: t('Send notifications via Feishu/Lark (飞书)'),
      fields: [
        { key: 'appId', label: t('App ID'), type: 'text', whitespace: 'trim', required: true },
        { key: 'appSecret', label: t('App Secret'), type: 'password', required: true },
        { key: 'defaultChatId', label: t('Default Chat ID'), type: 'text', whitespace: 'trim', placeholder: t('Chat ID (optional)') },
        { key: 'defaultUserId', label: t('Default User ID'), type: 'text', whitespace: 'trim', placeholder: t('User open_id (optional)') },
      ],
    },
    {
      id: 'webhook',
      notifyType: 'webhook',
      icon: Webhook,
      labelKey: NOTIFICATION_CHANNEL_META.webhook.labelKey,
      description: t('Send notifications via HTTP webhook'),
      fields: [
        { key: 'url', label: t('URL'), type: 'text', whitespace: 'trim', placeholder: 'https://example.com/webhook', required: true },
        {
          key: 'method', label: t('Method'), type: 'select',
          options: [{ value: 'POST', label: 'POST' }, { value: 'PUT', label: 'PUT' }],
        },
        { key: 'headers', label: t('Headers (JSON)'), type: 'text', placeholder: '{"Authorization": "Bearer ..."}' },
        { key: 'secret', label: t('HMAC Secret'), type: 'password', placeholder: t('Signing secret (optional)') },
      ],
    },
  ]
}

// ============================================
// Helpers
// ============================================

function getNestedValue(obj: Record<string, unknown>, path: string): unknown {
  const parts = path.split('.')
  let current: unknown = obj
  for (const part of parts) {
    if (current == null || typeof current !== 'object') return undefined
    current = (current as Record<string, unknown>)[part]
  }
  return current
}

function setNestedValue(obj: Record<string, unknown>, path: string, value: unknown): Record<string, unknown> {
  const parts = path.split('.')
  if (parts.length === 1) {
    return { ...obj, [parts[0]]: value }
  }
  const [head, ...rest] = parts
  const child = (obj[head] != null && typeof obj[head] === 'object') ? obj[head] as Record<string, unknown> : {}
  return { ...obj, [head]: setNestedValue(child, rest.join('.'), value) }
}

function generateId(): string {
  return crypto.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

function truncateId(id: string, len = 12): string {
  if (id.length <= len) return id
  return id.slice(0, len) + '...'
}

// ============================================
// Channel Field Renderer
// ============================================

interface ChannelFieldProps {
  field: FieldDef
  value: unknown
  onChange: (value: unknown) => void
  rejectedPaste?: boolean
  onRejectedPasteChange?: (rejected: boolean) => void
  /** Help link rendered under the input (product.json `notifyChannels`) */
  docs?: ChannelDocsLink
}

function ChannelField({ field, value, onChange, rejectedPaste, onRejectedPasteChange, docs }: ChannelFieldProps) {
  const { t } = useTranslation()
  const inputId = useId()
  const [inputDraft, setInputDraft] = useState<string | null>(null)
  const [hasSuspiciousWhitespace, setHasSuspiciousWhitespace] = useState(false)

  if (field.type === 'toggle') {
    const checked = Boolean(value)
    return (
      <div className={`flex items-center justify-between py-1.5 ${switchRowHover}`}>
        <label className="text-sm text-muted-foreground">{field.label}</label>
        <Switch checked={checked} onCheckedChange={onChange} />
      </div>
    )
  }

  if (field.type === 'select') {
    return (
      <div className="space-y-1">
        <label className="text-sm text-muted-foreground">{field.label}</label>
        <select
          value={(value as string) || field.options?.[0]?.value || ''}
          onChange={(e) => onChange(e.target.value)}
          className="w-full bg-secondary border border-transparent rounded-lg px-3 py-2 text-sm focus:outline-none focus:border-primary"
        >
          {field.options?.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>
      </div>
    )
  }

  const inputType = field.type === 'number' ? 'number' : field.type === 'password' ? 'password' : 'text'

  const displayValue = inputDraft ?? (field.key === 'headers' && typeof value === 'object' && value !== null
    ? JSON.stringify(value)
    : value != null ? String(value) : '')

  const handleChange = (raw: string) => {
    if (field.whitespace === 'trim') {
      setInputDraft(raw)
      onChange(trimPastedValue(raw))
    } else if (field.whitespace === 'warn') {
      setInputDraft(raw)
      setHasSuspiciousWhitespace(hasPasteWhitespace(raw))
      onRejectedPasteChange?.(false)
      onChange(raw)
    } else if (field.type === 'number') {
      onChange(raw === '' ? 0 : Number(raw))
    } else if (field.key === 'headers') {
      onChange(raw === '' ? undefined : raw)
    } else {
      onChange(raw)
    }
  }

  const handleBlur = () => {
    setInputDraft(null)
    if (field.key === 'headers' && typeof value === 'string' && value.trim()) {
      try {
        const parsed = JSON.parse(value)
        onChange(parsed)
      } catch {
        // Keep as raw string
      }
    }
  }

  return (
    <div className="space-y-1">
      <label htmlFor={inputId} className="text-sm text-muted-foreground">
        {field.label}
        {field.required && <span aria-hidden="true" className="text-destructive ml-0.5">*</span>}
      </label>
      <input
        id={inputId}
        type={inputType}
        value={displayValue}
        aria-describedby={rejectedPaste || hasSuspiciousWhitespace ? `${inputId}-whitespace` : undefined}
        onChange={(e) => handleChange(e.target.value)}
        onFocus={(e) => {
          if (field.whitespace === 'warn' && value === '***') e.currentTarget.select()
        }}
        onPaste={field.whitespace === 'warn' ? (e) => {
          const rejected = /[\r\n]/.test(e.clipboardData.getData('text'))
          if (rejected) e.preventDefault()
          onRejectedPasteChange?.(rejected)
        } : undefined}
        onBlur={handleBlur}
        placeholder={field.placeholder}
        className="w-full bg-secondary border border-transparent rounded-lg px-3 py-2 text-sm focus:outline-none focus:border-primary"
      />
      {(rejectedPaste || hasSuspiciousWhitespace) && (
        <p id={`${inputId}-whitespace`} role="status" className="text-xs text-halo-warning">
          {rejectedPaste
            ? t('The pasted password contains a line break. Paste the password on one line.')
            : t('This password contains spaces or invisible characters. Halo will use it as entered.')}
        </p>
      )}
      {docs && (
        <button
          type="button"
          onClick={() => { void api.openExternal(docs.url) }}
          className="inline-flex items-center gap-1 text-xs text-primary hover:underline"
        >
          {docs.label
            ? resolveLocalizedText(docs.label, getCurrentLanguage())
            : t('How to get it? View guide')}
          <ExternalLink className="w-3 h-3" />
        </button>
      )}
    </div>
  )
}

interface SmtpPortFieldProps {
  label: string
  value: string
  invalid: boolean
  onChange: (text: string) => void
  onBlur: () => void
}

/** Shows the text being typed so the field can be cleared; only a usable port is saved. */
function SmtpPortField({ label, value, invalid, onChange, onBlur }: SmtpPortFieldProps) {
  const { t } = useTranslation()
  const inputId = useId()
  return (
    <div className="space-y-1">
      <label htmlFor={inputId} className="text-sm text-muted-foreground">
        {label}
        <span aria-hidden="true" className="text-destructive ml-0.5">*</span>
      </label>
      <input
        id={inputId}
        type="text"
        inputMode="numeric"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onBlur={onBlur}
        aria-invalid={invalid}
        className={`w-full bg-secondary border rounded-lg px-3 py-2 text-sm focus:outline-none focus:border-primary ${
          invalid ? 'border-red-500' : 'border-transparent'
        }`}
      />
      {invalid && <p className="text-xs text-red-500">{t('Please enter the SMTP port')}</p>}
    </div>
  )
}

// ============================================
// Name Resolution Field (WeCom anonymized-ID -> real name, optional)
// ============================================

interface NameResolutionFieldProps {
  value: string
  onChange: (value: string) => void
  onBlur: (value: string) => void
  status?: ImChannelInstanceStatus['identityResolution']
}

function NameResolutionField({ value, onChange, onBlur, status }: NameResolutionFieldProps) {
  const { t } = useTranslation()
  const [revealed, setRevealed] = useState(false)
  const configured = value.trim().length > 0

  const statusLabel = !configured
    ? undefined
    : status?.status === 'ok'
      ? t('Active — sender names are being resolved')
      : status?.status === 'expired'
        ? t('Authorization expired (valid 7 days) — re-copy the link from WeCom and paste it here')
        : status?.status === 'error'
          ? t('Last attempt failed — will retry automatically')
          : t('Saved — will take effect on the next incoming message')

  const statusColor =
    status?.status === 'ok'
      ? 'text-green-500'
      : status?.status === 'expired' || status?.status === 'error'
        ? 'text-amber-500'
        : 'text-muted-foreground'

  return (
    <div className="space-y-1">
      <div className="flex items-center gap-1.5">
        <UserCheck className="w-3.5 h-3.5 text-muted-foreground" />
        <label className="text-sm text-foreground">{t('Name Resolution URL')}</label>
        <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-muted text-muted-foreground">
          {t('Optional')}
        </span>
      </div>
      <div className="relative">
        <input
          type={revealed ? 'text' : 'password'}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onBlur={(e) => onBlur(e.currentTarget.value)}
          placeholder="https://qyapi.weixin.qq.com/mcp/v2/bot/msg?apikey=..."
          className="w-full bg-secondary border border-transparent rounded-lg px-3 py-2 pr-10 text-sm focus:outline-none focus:border-primary"
        />
        <button
          type="button"
          onClick={() => setRevealed(!revealed)}
          className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-muted-foreground hover:text-foreground transition-colors"
          title={revealed ? t('Hide') : t('Show')}
        >
          {revealed ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
        </button>
      </div>
      <p className="text-xs text-muted-foreground">
        {t('Shows real names instead of anonymized IDs for people who message this bot. In the WeCom client: Workspace → Intelligent Bot → this bot → Permissions → authorize "Message", then paste the link here.')}
      </p>
      {statusLabel && <p className={`text-xs ${statusColor}`}>{statusLabel}</p>}
    </div>
  )
}

// ============================================
// IM Channel Instance Card (Sub-card)
// ============================================

interface InstanceCardProps {
  instance: ImChannelInstanceConfig
  status: ImChannelInstanceStatus | undefined
  automationApps: ChannelBackendApp[]
  /** Teams whose members can back this channel (see ChannelBackendSelect). */
  teams: ChannelBackendTeam[]
  isExpanded: boolean
  onToggle: () => void
  onChange: (patch: ImChannelInstancePatch) => void
  /** Rebinding goes through main so its validation applies to both binding surfaces. */
  onRebind: (appId: string) => void
  onDelete: () => void
  onReconnect: () => void
  /** Take message channels off the proxy (offered when the proxy route keeps failing). */
  onUseDirect: () => void
  /** Warning message when this instance's Bot ID conflicts with another instance */
  duplicateWarning?: string
  /** Product-level permission defaults */
  permissionDefaults?: ImPermissionDefaults | null
}

function InstanceCard({
  instance,
  status,
  automationApps,
  teams,
  isExpanded,
  onToggle,
  onChange,
  onRebind,
  onDelete,
  onReconnect,
  onUseDirect,
  duplicateWarning,
  permissionDefaults,
}: InstanceCardProps) {
  const { t } = useTranslation()
  const state = imConnectionState(status)
  const isConnected = state === 'online'
  const isStandby = state === 'standby'
  const isEnabled = instance.enabled
  const cfg = instance.config as Record<string, unknown>
  const botId = (cfg.botId as string) || ''

  // Standby (superseded by another device) is informational rather than an
  // error, so it gets its own colour.
  const { dotClass: statusDot, label: statusText } = imLinkView(status, isEnabled, t)

  const [showMenu, setShowMenu] = useState(false)
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false)

  // Debounced save for config fields.
  // pendingSaveRef holds every change not yet sent, so we can flush it
  // synchronously on unmount (e.g. card collapsed within 500 ms).
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pendingSaveRef = useRef<ImChannelInstancePatch | null>(null)
  // Keep a stable ref to onChange so the unmount cleanup can call it without
  // adding onChange to the flush effect's dependency array.
  const onChangeRef = useRef(onChange)
  useEffect(() => { onChangeRef.current = onChange })

  const scheduleChange = useCallback((patch: ImChannelInstancePatch) => {
    const pending = mergeImChannelInstancePatches(pendingSaveRef.current, patch)
    pendingSaveRef.current = pending
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current)
    saveTimerRef.current = setTimeout(() => {
      onChangeRef.current(pending)
      pendingSaveRef.current = null
      saveTimerRef.current = null
    }, 500)
  }, [])

  /** The changes still waiting for the debounce, taken off the timer. */
  const takePendingChange = (): ImChannelInstancePatch | null => {
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current)
    saveTimerRef.current = null
    const pending = pendingSaveRef.current
    pendingSaveRef.current = null
    return pending
  }

  // Flush any pending debounced save when the card unmounts (e.g. card
  // collapsed or parent component unmounts before the 500 ms timer fires).
  useEffect(() => {
    return () => {
      if (saveTimerRef.current !== null && pendingSaveRef.current !== null) {
        clearTimeout(saveTimerRef.current)
        onChangeRef.current(pendingSaveRef.current)
        saveTimerRef.current = null
        pendingSaveRef.current = null
      }
    }
  }, [])

  // Use local draft to avoid cursor jumping
  const [draft, setDraft] = useState<Record<string, unknown> | null>(null)
  const currentCfg = draft ?? cfg

  const handleConfigChange = (key: string, value: unknown) => {
    const normalized = typeof value === 'string' && (key === 'botId' || key === 'wsUrl' || key === 'nameResolveUrl')
      ? trimPastedValue(value) : value
    setDraft({ ...currentCfg, [key]: value })
    scheduleChange({ config: { [key]: normalized } })
  }

  const finishConnectionEdit = (key: string, value: string) => {
    const normalized = trimPastedValue(value)
    if (normalized !== value) handleConfigChange(key, normalized)
  }

  /** Immediate save for toggles/selects; typing still waiting for the debounce goes with it. */
  const commit = (patch: ImChannelInstancePatch) => {
    const pending = takePendingChange()
    setDraft(null)
    onChange(mergeImChannelInstancePatches(pending, patch))
  }

  const handleEnabledChange = () => {
    commit({ enabled: !isEnabled })
  }

  const handleTargetChange = (target: ChannelBackendValue) => {
    // A digital-human target goes through main's rebind, which rejects a target
    // that would silently swallow inbound messages. A team target has no such
    // validator yet, so it takes the plain config write.
    if (target.teamId) {
      commit({ appId: target.appId, teamId: target.teamId })
      return
    }
    const pending = takePendingChange()
    setDraft(null)
    if (pending) onChange(pending)
    onRebind(target.appId)
  }

  const handleStreamingChange = () => {
    // Streaming defaults to off (absent). Toggle on → explicit true; toggle off → absent.
    commit({ streaming: instance.streaming === true ? null : true })
  }

  const handleQuoteReplyChange = () => {
    // quoteReply defaults to on (true). Toggle off → explicit false; toggle on → absent (legacy default).
    const nextQuote = (cfg.quoteReply as boolean) === false ? null : false
    // Disabling Quote Reply also disables Streaming, since streaming in group
    // chats relies on the passive reply path that produces the quote bubble.
    commit({
      config: { quoteReply: nextQuote },
      ...(nextQuote === false && instance.streaming === true ? { streaming: null } : {}),
    })
  }

  const handleReplyScopeChange = (scope: string) => {
    commit({ replyScope: scope as ImChannelInstanceConfig['replyScope'] })
  }

  const handleProcessingNoticeChange = () => {
    // On by default (absent). Toggle off → explicit false; toggle on → absent.
    commit({ processingNotice: instance.processingNotice === false ? null : false })
  }

  const isStreamingEnabled = instance.streaming === true
  const isQuoteReplyEnabled = (cfg.quoteReply as boolean) !== false
  const replyScope = instance.replyScope ?? 'all'

  return (
    <div className="rounded-lg bg-card">
      {/* Instance header — the enable switch lives here, so it works without opening the card */}
      <div className="flex items-center justify-between gap-2 px-3 py-2.5 rounded-lg">
        <button type="button" onClick={onToggle} aria-expanded={isExpanded} className="flex flex-1 items-center gap-2.5 min-w-0">
          <div className={`w-2 h-2 rounded-full flex-shrink-0 ${statusDot}`} />
          <div className="text-left min-w-0">
            <p className="text-sm font-medium truncate">
              <ChannelBackendName value={instance} automationApps={automationApps} teams={teams} />
            </p>
            <p className="text-[11px] text-muted-foreground truncate">
              {status && <>{getImBotLabel(status, t)} · </>}
              {t('Bot ID')}: {truncateId(botId) || t('Not set')}
              {!isEnabled ? '' : isConnected ? '' : ` · ${statusText}`}
            </p>
          </div>
        </button>
        <div className="flex items-center gap-1.5 flex-shrink-0">
          <label className="flex items-center gap-1.5 cursor-pointer">
            <span aria-hidden className="hidden sm:inline text-xs text-muted-foreground">{isEnabled ? t('Enabled') : t('Disabled')}</span>
            <Switch checked={isEnabled} onCheckedChange={() => handleEnabledChange()} ariaLabel={t('Enable this channel')} />
          </label>
          <Popover
            open={showMenu}
            onOpenChange={(open) => {
              setShowMenu(open)
              if (!open) setShowDeleteConfirm(false)
            }}
          >
            <PopoverTrigger className="p-1 rounded hover:bg-muted transition-colors">
              <MoreVertical className="w-3.5 h-3.5 text-muted-foreground" />
            </PopoverTrigger>
            <PopoverContent align="end" className="min-w-[140px] py-1">
              <button
                type="button"
                onClick={() => { setShowMenu(false); onReconnect() }}
                className="w-full text-left px-3 py-1.5 text-sm hover:bg-muted transition-colors flex items-center gap-2"
                disabled={!isEnabled}
              >
                <RefreshCw className="w-3.5 h-3.5" />
                {t('Reconnect')}
              </button>
              {showDeleteConfirm ? (
                // Inline confirmation — avoids misclick on a destructive action
                <div className="px-3 py-2 space-y-1.5">
                  <p className="text-xs text-muted-foreground">{t('Delete this instance?')}</p>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => { setShowMenu(false); setShowDeleteConfirm(false); onDelete() }}
                      className="flex-1 px-2 py-1 text-xs rounded bg-destructive/10 text-destructive hover:bg-destructive/20 transition-colors"
                    >
                      {t('Confirm')}
                    </button>
                    <button
                      type="button"
                      onClick={() => setShowDeleteConfirm(false)}
                      className="flex-1 px-2 py-1 text-xs rounded hover:bg-muted text-muted-foreground transition-colors"
                    >
                      {t('Cancel')}
                    </button>
                  </div>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setShowDeleteConfirm(true)}
                  className="w-full text-left px-3 py-1.5 text-sm hover:bg-muted text-destructive transition-colors flex items-center gap-2"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  {t('Delete')}
                </button>
              )}
            </PopoverContent>
          </Popover>
          <button type="button" onClick={onToggle} tabIndex={-1} aria-hidden="true" className="p-1">
            <ChevronDown
              className={`w-3.5 h-3.5 text-muted-foreground transition-transform duration-200 ${isExpanded ? '' : '-rotate-90'}`}
            />
          </button>
        </div>
      </div>

      {/* Instance body: connection, replies, permissions */}
      {isExpanded && (
        <div className="px-3 pb-3 pt-1 space-y-4 animate-in slide-in-from-top-1 duration-150">
          {/* Only states that need action are called out; "connected" is the header's dot. */}
          {isEnabled && isStandby && (
            <div className="space-y-2 rounded-lg bg-sky-500/10 border border-sky-500/30 px-3 py-2">
              <div className="flex items-center gap-1.5 text-sm text-sky-500">
                <div className="w-2 h-2 rounded-full bg-sky-500" />
                <span>{t('In use on another device')}</span>
              </div>
              <p className="text-xs text-muted-foreground">
                {t('This bot is currently active on another device. Take over to use it here — the other device will switch to standby.')}
              </p>
              <button
                type="button"
                onClick={onReconnect}
                className="flex items-center gap-1.5 px-2.5 py-1 text-xs rounded-md bg-primary text-primary-foreground hover:bg-primary/90 transition-colors"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                {t('Use on this device')}
              </button>
            </div>
          )}
          {isEnabled && (
            <ImLinkStatusNotice status={status} onReconnect={onReconnect} onUseDirect={onUseDirect} />
          )}

          <InstanceSection title={t('Connection')} first>
            <div className="space-y-1">
              <label className="text-sm text-foreground">
                Bot ID <span className="text-red-400">*</span>
              </label>
              <input
                type="text"
                value={(currentCfg.botId as string) ?? ''}
                onChange={(e) => handleConfigChange('botId', e.target.value)}
                onBlur={(e) => finishConnectionEdit('botId', e.currentTarget.value)}
                placeholder="aib-xxx"
                className={`w-full bg-secondary border rounded-lg px-3 py-2 text-sm focus:outline-none focus:border-primary ${
                  duplicateWarning ? 'border-amber-500' : 'border-transparent'
                }`}
              />
              {duplicateWarning && (
                <p className="text-xs text-amber-500">{duplicateWarning}</p>
              )}
            </div>
            <div className="space-y-1">
              <label className="text-sm text-foreground">
                Secret <span className="text-red-400">*</span>
              </label>
              <input
                type="password"
                value={(currentCfg.secret as string) ?? ''}
                onChange={(e) => handleConfigChange('secret', e.target.value)}
                className="w-full bg-secondary border border-transparent rounded-lg px-3 py-2 text-sm focus:outline-none focus:border-primary"
              />
            </div>
            <div className="space-y-1">
              <label className="text-sm text-foreground">WebSocket URL</label>
              <input
                type="text"
                value={(currentCfg.wsUrl as string) ?? ''}
                onChange={(e) => handleConfigChange('wsUrl', e.target.value)}
                onBlur={(e) => finishConnectionEdit('wsUrl', e.currentTarget.value)}
                placeholder="wss://openws.work.weixin.qq.com"
                className="w-full bg-secondary border border-transparent rounded-lg px-3 py-2 text-sm focus:outline-none focus:border-primary"
              />
            </div>
            <NameResolutionField
              value={(currentCfg.nameResolveUrl as string) ?? ''}
              onChange={(v) => handleConfigChange('nameResolveUrl', v)}
              onBlur={(v) => finishConnectionEdit('nameResolveUrl', v)}
              status={status?.identityResolution}
            />
          </InstanceSection>

          <InstanceSection title={t('Replies')}>
            <ChannelBackendSelect
              value={instance}
              automationApps={automationApps}
              teams={teams}
              onChange={handleTargetChange}
            />
            {/* Reply scope */}
            <div className="space-y-1">
              <div className="flex items-center gap-1">
                <label className="text-sm text-foreground">{t('Reply Scope')}</label>
                <HelpHint label={t('About this setting')} text={t('Decides where the digital human replies. All messages: it replies when @mentioned in groups and to direct messages. Group chats only: direct messages are declined. Direct messages only: group messages get no reply.')} />
              </div>
              <select
                value={replyScope}
                onChange={(e) => handleReplyScopeChange(e.target.value)}
                className="w-full bg-secondary border border-transparent rounded-lg px-3 py-2 text-sm focus:outline-none focus:border-primary appearance-none cursor-pointer"
              >
                <option value="all">{t('All messages')}</option>
                <option value="group">{t('Group chats only')}</option>
                <option value="direct">{t('Direct messages only')}</option>
              </select>
              {replyScope === 'all' && (
                <p className="text-xs text-muted-foreground">
                  {t('Enabling direct messages allows any user to interact with this digital human privately')}
                </p>
              )}
              {replyScope === 'group' && (
                <p className="text-xs text-muted-foreground">
                  {t('Private messages will be rejected for security')}
                </p>
              )}
            </div>
            {/* Streaming toggle */}
            <div className={`flex items-center justify-between py-1.5 ${switchRowHover}`}>
              <div className="space-y-0.5">
                <div className="flex items-center gap-1">
                  <p className="text-sm text-foreground">{t('Streaming')}</p>
                  <HelpHint label={t('About this setting')} text={t('On: the reply is written into one message as it is produced. Off: one complete reply is sent when it is done. In group chats, Quote Reply must be on as well.')} />
                </div>
                <p className="text-xs text-muted-foreground">
                  {isStreamingEnabled
                    ? t('Shows thinking process in real-time')
                    : t('Only sends the final reply')}
                </p>
                {!isQuoteReplyEnabled && (
                  <p className="text-xs text-amber-500">
                    {t('Streaming requires Quote Reply (group chats)')}
                  </p>
                )}
              </div>
              <Switch checked={isStreamingEnabled} onCheckedChange={() => handleStreamingChange()} disabled={!isQuoteReplyEnabled} />
            </div>
            {/* Quote Reply toggle */}
            <div className={`flex items-center justify-between py-1.5 ${switchRowHover}`}>
              <div className="space-y-0.5">
                <div className="flex items-center gap-1">
                  <p className="text-sm text-foreground">{t('Quote Reply (Group)')}</p>
                  <HelpHint label={t('About this setting')} text={t('On: a reply in a group quotes the message it answers, so it is clear whom it answers. Off: replies are sent as plain messages, and streaming cannot be used.')} />
                </div>
                <p className="text-xs text-muted-foreground">
                  {isQuoteReplyEnabled
                    ? t('Group replies quote the original message')
                    : t('Group replies are sent as plain text without quote bubbles')}
                </p>
              </div>
              <Switch checked={isQuoteReplyEnabled} onCheckedChange={() => handleQuoteReplyChange()} />
            </div>
            <ImProcessingNoticeRow
              on={instance.processingNotice !== false}
              streaming={isStreamingEnabled}
              onToggle={handleProcessingNoticeChange}
            />
          </InstanceSection>

          <InstanceSection title={t('Permissions')}>
            <ImInstancePermissionSection instance={instance} onChange={onChange} onDebouncedChange={scheduleChange} permissionDefaults={permissionDefaults} />
          </InstanceSection>
        </div>
      )}
    </div>
  )
}

/** One titled group inside an expanded instance; the rule runs on from its title. */
function InstanceSection({ title, first, children }: { title: string; first?: boolean; children: ReactNode }) {
  return (
    <section className={`space-y-3 ${first ? '' : 'pt-2'}`}>
      <div className="flex items-center gap-3">
        <h4 className="flex-shrink-0 text-[13px] font-semibold text-foreground">{title}</h4>
        <div className="h-px flex-1 bg-border-soft" />
      </div>
      {children}
    </section>
  )
}

// ============================================
// Notification Channel Card
// ============================================

/** Scan-first add actions for a multi-instance channel. */
function AddInstanceActions({ onScan, onManual, hint }: {
  onScan: () => void
  onManual: () => void
  hint: string
}) {
  const { t } = useTranslation()

  return (
    <>
      <div className="flex flex-col sm:flex-row items-stretch gap-2 pt-1">
        <button
          type="button"
          onClick={onScan}
          className="flex-1 flex items-center justify-center gap-2 px-3 py-2 text-sm bg-primary/10 text-primary rounded-lg hover:bg-primary/15 transition-colors font-medium"
        >
          <QrCode className="w-4 h-4" />
          {t('Scan to add')}
        </button>
        <button
          type="button"
          onClick={onManual}
          className="flex items-center justify-center gap-2 px-3 py-2 text-sm border border-border rounded-lg text-muted-foreground hover:text-foreground hover:bg-muted/30 transition-colors"
        >
          <Plus className="w-4 h-4" />
          {t('Manual setup')}
        </button>
      </div>
      <p className="text-[11px] text-muted-foreground text-center pt-0.5">{hint}</p>
    </>
  )
}

interface NotifyChannelCardProps {
  def: NotifyChannelDef
  channelConfig: Record<string, unknown>
  isExpanded: boolean
  onToggleExpand: () => void
  onSave: (type: NotificationChannelType, config: Record<string, unknown>) => Promise<boolean>
  /** Help link this build declares for the channel, if any */
  docs?: ChannelDocsLink
  /** The mailbox the organization sign-in brings, shown beside the person's own settings. */
  signedInMailbox?: ReactNode
  /** Brought into view each time it grows, for someone sent here to set the channel up. */
  focus?: number
}

function NotifyChannelCard({
  def,
  channelConfig,
  isExpanded,
  onToggleExpand,
  onSave,
  docs,
  signedInMailbox,
  focus = 0,
}: NotifyChannelCardProps) {
  const { t } = useTranslation()
  const Icon = def.icon
  const { draft, edit, flush, saveFailed } = useNotifyChannelDraft(config => onSave(def.notifyType, config))
  const currentConfig = draft ?? channelConfig
  const isEnabled = Boolean(currentConfig.enabled)
  const [isTesting, setIsTesting] = useState(false)
  const [passwordPasteRejected, setPasswordPasteRejected] = useState(false)
  const [testResult, setTestResult] = useState<TestResult>()
  const editRevision = useRef(0)
  const card = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!focus) return
    // After the settings page has scrolled to the section.
    const timer = setTimeout(() => card.current?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 150)
    return () => clearTimeout(timer)
  }, [focus])

  const credentialFieldKey = def.fields.find(f => f.type === 'password')?.key

  const update = (config: Record<string, unknown>, immediate = false) => {
    editRevision.current++
    setTestResult(undefined)
    void edit(config, immediate)
  }

  const handleToggleEnabled = () => {
    update({ ...currentConfig, enabled: !isEnabled }, true)
  }

  const handleFieldChange = (fieldKey: string, value: unknown, nested?: string) => {
    const path = nested || fieldKey
    const updated = setNestedValue(currentConfig, path, value)
    update(updated)
  }

  const getFieldValue = (field: FieldDef): unknown => {
    const path = field.nested || field.key
    return getNestedValue(currentConfig || {}, path)
  }

  // SMTP port: typed text that is not a usable port yet; null shows the port in use.
  const [portText, setPortText] = useState<string | null>(null)
  const [portTestRefused, setPortTestRefused] = useState(false)
  const secure = Boolean(getNestedValue(currentConfig || {}, 'smtp.secure'))
  const storedPort = getNestedValue(currentConfig || {}, 'smtp.port')
  const portShown = portText ?? String(effectiveSmtpPort(storedPort, secure))
  const portInvalid = def.notifyType === 'email' && parseSmtpPort(portShown) === null

  const handlePortChange = (text: string) => {
    editRevision.current++
    setTestResult(undefined)
    setPortText(text)
    setPortTestRefused(false)
    const port = parseSmtpPort(text)
    if (port !== null && port !== parseSmtpPort(storedPort)) {
      handleFieldChange('smtp.port', port, 'smtp.port')
    }
  }

  const handleSecureChange = (value: unknown) => {
    let updated = setNestedValue({ ...currentConfig }, 'smtp.secure', value)
    const port = smtpPortAfterSecureChange(storedPort, secure)
    if (port !== undefined && port !== parseSmtpPort(storedPort)) {
      updated = setNestedValue(updated, 'smtp.port', port)
    }
    setPortText(null)
    setPortTestRefused(false)
    update(updated)
  }

  const handleTest = async () => {
    if (isTesting || passwordPasteRejected) return
    if (portInvalid) {
      setPortTestRefused(true)
      return
    }
    const revision = editRevision.current
    setIsTesting(true)
    setTestResult(undefined)
    try {
      if (!await flush() || editRevision.current !== revision) return
      const response = await api.testNotificationChannel(def.notifyType) as ApiResponse<TestResult>
      if (editRevision.current === revision) {
        setTestResult(response.success ? response.data : { success: false })
      }
    } catch {
      console.warn('[MessageChannelsSection] Channel test request failed:', def.notifyType)
      if (editRevision.current === revision) setTestResult({ success: false })
    } finally {
      setIsTesting(false)
    }
  }

  const renderField = (field: FieldDef, fieldDocs?: ChannelDocsLink) => {
    if (field.key === 'smtp.port') {
      return (
        <SmtpPortField
          key={field.key}
          label={field.label}
          value={portShown}
          invalid={portInvalid}
          onChange={handlePortChange}
          onBlur={() => { if (!portInvalid) setPortText(null) }}
        />
      )
    }
    return (
      <ChannelField
        key={field.key}
        field={field}
        value={getFieldValue(field)}
        onChange={(value) => field.key === 'smtp.secure'
          ? handleSecureChange(value)
          : handleFieldChange(field.key, value, field.nested)}
        rejectedPaste={field.whitespace === 'warn' && passwordPasteRejected}
        onRejectedPasteChange={field.whitespace === 'warn' ? (rejected) => {
          if (rejected) {
            editRevision.current++
            setTestResult(undefined)
          }
          setPasswordPasteRejected(rejected)
        } : undefined}
        docs={fieldDocs}
      />
    )
  }

  const statusLabel = isEnabled ? t('Configured') : t('Not configured')
  const statusColor = isEnabled ? 'bg-green-500' : 'bg-muted-foreground/30'

  return (
    <div ref={card} className="border border-border rounded-lg overflow-hidden">
      <button
        type="button"
        onClick={onToggleExpand}
        className="w-full flex items-center justify-between px-4 py-3 hover:bg-muted/30 transition-colors"
      >
        <div className="flex items-center gap-3 min-w-0">
          <Icon className="w-5 h-5 text-muted-foreground flex-shrink-0" />
          <div className="text-left min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <p className="font-medium text-sm">{t(def.labelKey)}</p>
              <span className="text-[10px] px-1.5 py-0.5 rounded-full font-medium bg-muted text-muted-foreground">
                {t('One-way')}
              </span>
            </div>
            <p className="text-xs text-muted-foreground mt-0.5 hidden sm:block">{def.description}</p>
          </div>
        </div>
        <div className="flex items-center gap-2 sm:gap-3 flex-shrink-0">
          <span className="text-xs text-muted-foreground hidden sm:inline">{statusLabel}</span>
          <div className={`w-2 h-2 rounded-full ${statusColor}`} />
          <ChevronDown className={`w-4 h-4 text-muted-foreground transition-transform duration-200 ${isExpanded ? '' : '-rotate-90'}`} />
        </div>
      </button>

      {signedInMailbox}

      {isExpanded && (
        <div className="px-4 pb-4 pt-2 border-t border-border space-y-4 animate-in slide-in-from-top-1 duration-150">
          <div className={`flex items-center justify-between py-1.5 ${switchRowHover}`}>
            <div>
              <p className="text-sm font-medium">{t('Enabled')}</p>
              <p className="text-xs text-muted-foreground">{t('Enable this channel')}</p>
            </div>
            <Switch checked={isEnabled} onCheckedChange={() => handleToggleEnabled()} />
          </div>

          <div className="space-y-3">
            {def.fields.filter(f => !f.group).map((field) =>
              renderField(field, field.key === credentialFieldKey ? docs : undefined))}
          </div>

          {/* Advanced fields (collapsible) */}
          {def.fields.some(f => f.group === 'advanced') && (
            <div className="border-t border-border-soft pt-3">
              <Disclosure title={t('Advanced')} contentClassName="space-y-3">
                {def.fields.filter(f => f.group === 'advanced').map((field) => renderField(field))}
                <p className="text-[11px] text-muted-foreground leading-relaxed">
                  {t('CalDAV URL enables calendar tools. Supports {host} and {email} placeholders.')}
                </p>
              </Disclosure>
            </div>
          )}

          <div className="flex items-center gap-3 pt-2 flex-wrap">
            <button
              type="button"
              onClick={handleTest}
              disabled={isTesting || !isEnabled || passwordPasteRejected}
              className="flex items-center gap-2 px-3 py-1.5 text-sm bg-primary/10 text-primary hover:bg-primary/20 rounded-lg transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {isTesting ? <Loader2 className="w-4 h-4 animate-spin" /> : <Bell className="w-4 h-4" />}
              {isTesting ? t('Testing...') : t('Test')}
            </button>
            {saveFailed ? (
              <div className="flex flex-wrap items-center gap-2">
                <p role="status" className="text-sm text-destructive">
                  {t('Could not save these settings. Your changes are still here; try again.')}
                </p>
                {(!isEnabled || passwordPasteRejected || portInvalid) && (
                  <button type="button" className="text-sm text-primary underline" onClick={() => void flush()}>
                    {t('Retry')}
                  </button>
                )}
              </div>
            ) : portTestRefused && portInvalid ? (
              <div role="status" className="flex items-center gap-1.5 text-sm text-destructive">
                <XCircle className="w-4 h-4" />
                <span>{t('Please enter the SMTP port')}</span>
              </div>
            ) : testResult && (
              <div className={`flex items-center gap-1.5 text-sm ${testResult.success ? 'text-green-500' : 'text-red-500'}`}>
                {testResult.success ? <CheckCircle className="w-4 h-4" /> : <XCircle className="w-4 h-4" />}
                <span>{testResult.success ? t('Test passed') : testResult.error || t('Test failed')}</span>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

// ============================================
// Main Component
// ============================================

export function MessageChannelsSection({ config, setConfig }: MessageChannelsSectionProps) {
  const { t } = useTranslation()
  const notifyChannelDefs = useMemo(() => buildNotifyChannelDefs(t), [t])

  const [expandedChannels, setExpandedChannels] = useState<Set<string>>(new Set())
  const [expandedInstances, setExpandedInstances] = useState<Set<string>>(new Set())
  const notifySaveQueue = useRef(Promise.resolve<boolean>(true))
  const [imStatuses, setImStatuses] = useState<ImChannelInstanceStatus[]>([])
  const [instanceError, setInstanceError] = useState<string | null>(null)
  const rebindBusy = useRef(false)
  const [permissionDefaults, setPermissionDefaults] = useState<ImPermissionDefaults | null>(null)
  const [notifyProductConfig, setNotifyProductConfig] = useState<NotifyChannelsProductConfig | null>(null)
  const [scanDialogOpen, setScanDialogOpen] = useState(false)
  const [feishuScanDialogOpen, setFeishuScanDialogOpen] = useState(false)

  const organization = orgSignInOffered()
  const orgState = useOrgSignInStore(s => s.state)
  const startOrgSignIn = useOrgSignInStore(s => s.start)
  useEffect(() => { if (organization) startOrgSignIn() }, [organization, startOrgSignIn])
  // Opened from the composer's "needs setup": the Email card shows the work mailbox's row in view.
  const [focusWorkMailbox] = useState(() => useAppStore.getState().settingsFocus === 'work-mailbox')
  // Sent here to set mail up by hand, with no mailbox from the sign-in to show: the Email card opens in view.
  // Read before the settings page clears the request, also while this section is already open.
  const settingsFocus = useAppStore(s => s.settingsFocus)
  const [emailFocus, setEmailFocus] = useState(0)
  useEffect(() => {
    if (settingsFocus !== 'work-mailbox' || useOrgSignInStore.getState().state?.mailbox) return
    setExpandedChannels(prev => prev.has('email') ? prev : new Set(prev).add('email'))
    setEmailFocus(count => count + 1)
  }, [settingsFocus])
  const reloadConfig = useCallback(() => {
    api.getConfig()
      .then((res) => { if (res.success && res.data) setConfig(res.data as HaloConfig) })
      .catch((error) => console.warn('[MessageChannelsSection] Settings could not be reloaded', { error }))
  }, [setConfig])
  const signedInMailbox = organization && orgState?.mailbox ? (
    <OrgMailboxRow
      mailbox={orgState.mailbox}
      source={orgState.name || t('organization sign-in')}
      usesClientPassword={orgMailboxUsesClientPassword(orgState, config)}
      desktop={isElectron()}
      docs={notifyProductConfig?.email?.docs}
      focus={focusWorkMailbox}
      onChanged={reloadConfig}
    />
  ) : undefined

  // Load automation apps for the digital human selector
  const { apps, loadApps } = useAppsStore()
  const automationApps = apps.filter(a => a.spec.type === 'automation')

  useEffect(() => { loadApps() }, [loadApps])

  // Teams for the backend selector — a channel binds one member of a team, so
  // the selector needs a LIVE roster. team.store is that: App.tsx loads it at
  // startup and keeps it current from team:updated, and every roster edit goes
  // through the store's own actions. A local fetch here would be a second copy
  // that nothing refreshes, so a member added after this panel mounted could
  // never be picked.
  const teams = useTeamStore(s => s.teams)

  // Load product-level permission defaults (once)
  useEffect(() => {
    api.imChannelsPermissionDefaults()
      .then((res) => {
        // Untyped IPC payload — ImPermissionDefaults is the renderer's mirror of it.
        if (res.success && res.data) setPermissionDefaults(res.data as ImPermissionDefaults)
      })
      .catch(() => { /* defaults stay null — no restrictions */ })
  }, [])

  // Load product-level notification channel customizations (once)
  useEffect(() => {
    api.notifyChannelsProductConfig()
      .then((res) => {
        if (res.success && res.data) setNotifyProductConfig(res.data)
      })
      .catch(() => { /* stays null — no help links */ })
  }, [])

  // Poll IM channel statuses; also read at once after an action that changes a link
  const statusesMountedRef = useRef(true)
  const fetchStatuses = useCallback(async () => {
    try {
      const res = await api.imChannelsStatus() as { success: boolean; data?: ImChannelInstanceStatus[] }
      if (statusesMountedRef.current && res.success && res.data) {
        setImStatuses(res.data)
      }
    } catch { /* ignore */ }
  }, [])
  useEffect(() => {
    statusesMountedRef.current = true
    void fetchStatuses()
    const interval = setInterval(fetchStatuses, 10_000)
    return () => { statusesMountedRef.current = false; clearInterval(interval) }
  }, [fetchStatuses])

  // ── IM Channel instances ────────────────────────────────────────
  // Main writes instance fields itself — the owner a first direct message
  // claims — so the list shown is always the one main last reported, and a
  // change goes to main as just what the person changed (see
  // im-channels/instance-settings.ts). configRef avoids re-subscribing on
  // every config change.
  const configRef = useRef(config)
  useEffect(() => { configRef.current = config }, [config])

  const showInstances = useCallback((next: ImChannelInstanceConfig[]) => {
    const current = configRef.current
    if (!current) return
    const updated = { ...current, imChannels: { ...current.imChannels, instances: next } } as HaloConfig
    configRef.current = updated
    setConfig(updated)
  }, [setConfig])

  // The copy loaded at startup misses what main wrote since.
  useEffect(() => {
    let cancelled = false
    api.getConfig()
      .then((res) => {
        if (cancelled) return
        if (!res.success) {
          console.warn('[MessageChannelsSection] Bot list could not be refreshed', { error: res.error })
          return
        }
        showInstances((res.data as HaloConfig | undefined)?.imChannels?.instances ?? [])
      })
      .catch((error) => console.warn('[MessageChannelsSection] Bot list could not be refreshed', { error }))
    return () => { cancelled = true }
  }, [showInstances])

  // An owner claimed while this panel is open (the owner auto-claim flow).
  useEffect(() => {
    const unsub = api.onImChannelInstanceUpdated?.((data: unknown) => {
      const update = data as { instanceId?: string; instance?: ImChannelInstanceConfig } | null
      const claimed = update?.instance
      if (!update?.instanceId || !claimed) return
      const list: ImChannelInstanceConfig[] = configRef.current?.imChannels?.instances ?? []
      if (!list.some(i => i.id === update.instanceId)) return
      showInstances(list.map(i => (i.id === update.instanceId ? claimed : i)))
    })
    return () => { unsub?.() }
  }, [showInstances])

  const instances: ImChannelInstanceConfig[] = config?.imChannels?.instances ?? []

  /** Run one instance write in main and show the list it answers with; returns the refusal, if any. */
  const writeInstances = useCallback(async (
    action: string,
    instanceId: string,
    write: () => Promise<ApiResponse<ImChannelInstanceConfig[]>>,
  ): Promise<string | null> => {
    setInstanceError(null)
    try {
      const res = await write()
      if (res.success && res.data) {
        showInstances(res.data)
        return null
      }
      console.warn(`[MessageChannelsSection] Bot ${action} was not saved`, { instanceId, error: res.error })
      const error = res.error ?? t('Failed to save')
      setInstanceError(error)
      return error
    } catch (error) {
      console.warn(`[MessageChannelsSection] Bot ${action} failed`, { instanceId, error })
      setInstanceError(t('Failed to save'))
      return t('Failed to save')
    }
  }, [showInstances, t])

  /** Add a new instance; the scan dialogs await this and show a refusal themselves. */
  const addInstance = useCallback(async (instance: ImChannelInstanceConfig) => {
    const error = await writeInstances('add', instance.id, () => api.imChannelsAddInstance(instance))
    if (error) throw new Error(error)
  }, [writeInstances])

  /**
   * Check if a given instance has a duplicate Bot ID among other enabled instances.
   * Returns a warning message if duplicate found, undefined otherwise.
   */
  const getDuplicateWarning = useCallback((instance: ImChannelInstanceConfig, allInstances: ImChannelInstanceConfig[]): string | undefined => {
    // Which field identifies the bot is per-provider knowledge, shared with
    // the main-process enforcement (im-channels/binding.ts) via imCredentialId.
    // This is the inline warning, shown before the user leaves the field.
    const credential = imCredentialId(instance.type, instance.config)
    if (!credential || !instance.enabled) return undefined
    const duplicate = allInstances.find(
      other => other.id !== instance.id
        && other.type === instance.type
        && other.enabled
        && imCredentialId(other.type, other.config) === credential
    )
    if (duplicate) {
      return t('This bot is already in use by another instance. Each bot can only be bound to one digital human.')
    }
    return undefined
  }, [t])

  const handleInstanceChange = useCallback((instanceId: string, patch: ImChannelInstancePatch) => {
    void writeInstances('update', instanceId, () => api.imChannelsUpdateInstance(instanceId, patch))
  }, [writeInstances])

  // Rebinding is owned by main (see im-channels/binding.ts): it validates the
  // target and re-applies the connection, which a plain config write cannot do.
  const handleRebindInstance = useCallback(async (instanceId: string, appId: string) => {
    if (rebindBusy.current) return
    const current = configRef.current
    const instance = current?.imChannels?.instances?.find(i => i.id === instanceId)
    if (!current || !instance) {
      console.warn('[MessageChannelsSection] Rebinding skipped: bot configuration no longer exists', { instanceId, appId })
      setInstanceError(t('Failed to bind'))
      return
    }
    rebindBusy.current = true
    setInstanceError(null)
    try {
      const res = await api.imChannelsSetInstanceApp(instanceId, appId, instance.appId)
      if (!res.success) {
        if (res.code !== 'BINDING_CHANGED') {
          console.warn('[MessageChannelsSection] Bot binding was rejected', { instanceId, appId, error: res.error })
        }
        setInstanceError(res.code === 'BINDING_CHANGED'
          ? t('The bot binding changed. Refresh and confirm again.')
          : res.error ?? t('Failed to bind'))
      }
      const fresh = await api.getConfig()
      if (!fresh.success || !fresh.data) {
        console.warn('[MessageChannelsSection] Bot configuration could not be refreshed after rebinding', { instanceId, error: fresh.error })
        setInstanceError(t('Failed to load bot connections'))
        return
      }
      setConfig(fresh.data as HaloConfig)
    } catch (error) {
      console.warn('[MessageChannelsSection] Bot rebinding failed', { instanceId, appId, error })
      setInstanceError(t('Failed to bind'))
    } finally {
      rebindBusy.current = false
    }
  }, [setConfig, t])

  const handleAddInstance = useCallback(() => {
    // Apply product-level permission defaults for new instances
    const pd = permissionDefaults
    const newInstance: ImChannelInstanceConfig = {
      id: generateId(),
      type: 'wecom-bot',
      enabled: false,
      appId: '',
      config: { botId: '', secret: '', wsUrl: '' },
      replyScope: 'all', // Default to all messages
      permissionEnabled: pd?.defaultEnabled ?? false,
      ...(pd?.defaultEnabled ? {
        guestPolicy: pd.defaultGuestAccess ? defaultGuestPolicy(pd.defaultGuestPolicy) : undefined,
      } : {}),
    }
    void writeInstances('add', newInstance.id, () => api.imChannelsAddInstance(newInstance))
    setExpandedInstances(prev => new Set(prev).add(newInstance.id))
  }, [writeInstances, permissionDefaults])

  const handleDeleteInstance = useCallback((instanceId: string) => {
    void writeInstances('removal', instanceId, () => api.imChannelsRemoveInstance(instanceId))
  }, [writeInstances])

  /**
   * Wire the freshly-scanned credentials into a new IM channel instance.
   *
   * The scan dialog has already installed a dedicated default automation app
   * via the create-assistant IPC; here we just add the corresponding
   * ImChannelInstanceConfig, which main persists and starts connecting.
   */
  const handleScanComplete = useCallback(async (result: {
    botId: string; secret: string; appId: string; appName: string
  }) => {
    // Scan-auth path: force permission control ON. The WeCom Intelligent Bot
    // scan protocol does not return the scanner's userid, so the generic
    // owner auto-claim binds the first direct-message sender as owner — no
    // manual userid lookup required. This intentionally overrides
    // product-level permissionDefaults, since scan-auth bots are by protocol
    // only visible to their creator (single-user personal use).
    const newInstance: ImChannelInstanceConfig = {
      id: generateId(),
      type: 'wecom-bot',
      enabled: true,
      appId: result.appId,
      config: { botId: result.botId, secret: result.secret, wsUrl: '' },
      replyScope: 'all',
      permissionEnabled: true,
    }
    await addInstance(newInstance)
    // Refresh the apps list so the newly-installed assistant appears in the
    // digital-human selector inside the new instance card.
    loadApps().catch(() => {})
    // Ensure the WeCom card is expanded so the user immediately sees the
    // new instance after the dialog auto-closes.
    setExpandedChannels(prev => {
      const next = new Set(prev)
      next.add('im-wecom-bot')
      return next
    })
  }, [addInstance, loadApps])

  const handleAddFeishuInstance = useCallback(() => {
    const pd = permissionDefaults
    const newInstance: ImChannelInstanceConfig = {
      id: generateId(),
      type: 'feishu-bot',
      enabled: false,
      appId: '',
      config: { appId: '', appSecret: '', domain: 'feishu', requireMention: true, quoteReply: true },
      replyScope: 'all',
      permissionEnabled: pd?.defaultEnabled ?? false,
      ...(pd?.defaultEnabled ? {
        guestPolicy: pd.defaultGuestAccess ? defaultGuestPolicy(pd.defaultGuestPolicy) : undefined,
      } : {}),
    }
    void writeInstances('add', newInstance.id, () => api.imChannelsAddInstance(newInstance))
    setExpandedInstances(prev => new Set(prev).add(newInstance.id))
  }, [writeInstances, permissionDefaults])

  /**
   * Persist the app the user just created by scanning.
   *
   * Permission control is forced on for the scan path: the device flow returns
   * the scanner's open_id but not the id the bot will see on an inbound message,
   * so owner binding is left to the generic auto-claim on the first direct
   * message. That intentionally overrides product-level permissionDefaults,
   * because an app created this way is a personal bot.
   */
  const handleFeishuScanComplete = useCallback(async (result: {
    appId: string
    appSecret: string
    tenantBrand: 'feishu' | 'lark'
    assistantAppId: string
    assistantAppName: string
  }) => {
    const newInstance: ImChannelInstanceConfig = {
      id: generateId(),
      type: 'feishu-bot',
      enabled: true,
      appId: result.assistantAppId,
      config: {
        appId: result.appId,
        appSecret: result.appSecret,
        domain: result.tenantBrand,
        requireMention: true,
        quoteReply: true,
      },
      replyScope: 'all',
      permissionEnabled: true,
    }
    await addInstance(newInstance)
    // Refresh the apps list so the newly-installed assistant shows up in the
    // digital-human selector inside the new instance card.
    loadApps().catch(() => {})
    setExpandedChannels(prev => {
      const next = new Set(prev)
      next.add('im-feishu-bot')
      return next
    })
  }, [addInstance, loadApps])

  const handleReconnectInstance = useCallback(async (instanceId: string) => {
    try {
      await api.imChannelsReconnect(instanceId)
    } catch { /* ignore */ }
    void fetchStatuses()
  }, [fetchStatuses])

  // Same setting as Settings → System → Proxy; every bot redials on the new
  // route by itself once it is saved.
  const handleUseDirect = useCallback(async () => {
    const current = configRef.current
    if (!current) return
    const network = { ...current.network, imUseProxy: false }
    try {
      await api.setConfig({ network })
      setConfig({ ...current, network } as HaloConfig)
    } catch (error) {
      console.error('[MessageChannelsSection] Failed to take message channels off the proxy:', error)
    }
    void fetchStatuses()
  }, [setConfig, fetchStatuses])

  // ── Notification channel handling ──────────────────────────────
  const toggleExpanded = useCallback((channelId: string) => {
    setExpandedChannels(prev => {
      const next = new Set(prev)
      if (next.has(channelId)) next.delete(channelId)
      else next.add(channelId)
      return next
    })
  }, [])

  const toggleInstanceExpanded = useCallback((instanceId: string) => {
    setExpandedInstances(prev => {
      const next = new Set(prev)
      if (next.has(instanceId)) next.delete(instanceId)
      else next.add(instanceId)
      return next
    })
  }, [])

  const handleSaveNotifyChannel = useCallback((type: NotificationChannelType, channelConfig: Record<string, unknown>) => {
    const save = notifySaveQueue.current.then(async () => {
      try {
        const current = useAppStore.getState().config
        if (!current) throw new Error('Settings are unavailable')
        const response = await api.setConfig({
          notificationChannels: { ...current.notificationChannels, [type]: channelConfig },
        }) as ApiResponse<HaloConfig>
        if (!response.success || !response.data?.notificationChannels?.[type]) {
          console.warn('[MessageChannelsSection] Channel settings were not saved:', type, response.code)
          return false
        }
        const latest = useAppStore.getState().config ?? current
        setConfig({
          ...latest,
          notificationChannels: {
            ...latest.notificationChannels,
            [type]: response.data.notificationChannels[type],
          },
        })
        void api.clearNotificationChannelCache().catch(() => {
          console.warn('[MessageChannelsSection] Could not clear the notification channel cache')
        })
        return true
      } catch {
        console.warn('[MessageChannelsSection] Channel settings save request failed:', type)
        return false
      }
    })
    // The config API replaces the notification-channel map as a whole.
    notifySaveQueue.current = save
    return save
  }, [setConfig])

  const getNotifyConfig = (def: NotifyChannelDef): Record<string, unknown> => {
    const channels = config?.notificationChannels as NotificationChannelsConfig | undefined
    if (!channels) return {}
    const raw = channels[def.notifyType]
    return raw ? (raw as unknown as Record<string, unknown>) : {}
  }

  // Summary helpers for IM channel card headers
  const wecomInstances = (instances as ImChannelInstanceConfig[]).filter(i => i.type === 'wecom-bot')
  const weixinIlinkInstances = (instances as ImChannelInstanceConfig[]).filter(i => i.type === 'weixin-ilink-bot')

  const feishuInstances = (instances as ImChannelInstanceConfig[]).filter(i => i.type === 'feishu-bot')

  const { label: wecomStatusSummary, dotClass: wecomStatusColor } =
    imSectionSummary(imStatuses, 'wecom-bot', wecomInstances.length, t)
  const { label: weixinStatusSummary, dotClass: weixinStatusColor } =
    imSectionSummary(imStatuses, 'weixin-ilink-bot', weixinIlinkInstances.length, t)
  const { label: feishuStatusSummary, dotClass: feishuStatusColor } =
    imSectionSummary(imStatuses, 'feishu-bot', feishuInstances.length, t)

  const isFeishuExpanded = expandedChannels.has('im-feishu-bot')
  const isImExpanded = expandedChannels.has('im-wecom-bot')
  const isWeixinExpanded = expandedChannels.has('im-weixin-ilink-bot')

  const handleAddWeixinInstance = useCallback(() => {
    const newInstance: ImChannelInstanceConfig = {
      id: generateId(),
      type: 'weixin-ilink-bot',
      enabled: false,
      appId: '',
      config: { botToken: '', baseUrl: '', accountId: '' },
    }
    void writeInstances('add', newInstance.id, () => api.imChannelsAddInstance(newInstance))
    setExpandedInstances(prev => new Set(prev).add(newInstance.id))
  }, [writeInstances])

  return (
    <section id="message-channels" className="bg-card rounded-xl border border-border-faint p-4 sm:p-6">
      <div className="mb-4">
        <h2 className="text-lg font-medium">{t('Message Channels')}</h2>
        <p className="text-sm text-muted-foreground mt-1">
          {t('Configure channels for sending and receiving messages with digital humans')}
        </p>
      </div>

      {instanceError && <p role="alert" className="mb-3 text-sm text-destructive">{instanceError}</p>}

      <div className="space-y-3">
        {/* ── WeChat Personal Bot via iLink (multi-instance) ─────────── */}
        <div className="border border-border rounded-lg overflow-hidden">
          {/* Provider card header */}
          <button
            type="button"
            onClick={() => toggleExpanded('im-weixin-ilink-bot')}
            className="w-full flex items-center justify-between px-4 py-3 hover:bg-muted/30 transition-colors"
          >
            <div className="flex items-center gap-3 min-w-0">
              <Smartphone className="w-5 h-5 text-muted-foreground flex-shrink-0" />
              <div className="text-left min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <p className="font-medium text-sm">{t('WeChat Bot')}</p>
                  <span className="text-[10px] px-1.5 py-0.5 rounded-full font-medium bg-primary/10 text-primary">
                    {t('Bidirectional')}
                  </span>
                </div>
                <p className="text-xs text-muted-foreground mt-0.5 hidden sm:block">
                  {t('Bidirectional messaging via WeChat personal account (iLink)')}
                </p>
              </div>
            </div>
            <div className="flex items-center gap-2 sm:gap-3 flex-shrink-0">
              <span className="text-xs text-muted-foreground hidden sm:inline">{weixinStatusSummary}</span>
              <div className={`w-2 h-2 rounded-full ${weixinStatusColor}`} />
              <ChevronDown className={`w-4 h-4 text-muted-foreground transition-transform duration-200 ${isWeixinExpanded ? '' : '-rotate-90'}`} />
            </div>
          </button>

          {/* Instance list */}
          {isWeixinExpanded && (
            <div className="px-4 pb-4 pt-3 border-t border-border bg-secondary/70 space-y-2.5 animate-in slide-in-from-top-1 duration-150">
              {weixinIlinkInstances.length === 0 && (
                <p className="text-sm text-muted-foreground py-2 text-center">
                  {t('No Bot instances configured. Click the button below to add one.')}
                </p>
              )}

              {weixinIlinkInstances.map(inst => (
                <WeixinIlinkInstanceCard
                  key={inst.id}
                  instance={inst}
                  status={imStatuses.find(s => s.id === inst.id)}
                  automationApps={automationApps}
                  teams={teams}
                  isExpanded={expandedInstances.has(inst.id)}
                  onToggle={() => toggleInstanceExpanded(inst.id)}
                  onChange={(patch) => handleInstanceChange(inst.id, patch)}
                  onRebind={(appId) => handleRebindInstance(inst.id, appId)}
                  onDelete={() => handleDeleteInstance(inst.id)}
                  onReconnect={() => handleReconnectInstance(inst.id)}
                  onUseDirect={handleUseDirect}
                  onLinkChanged={() => { void fetchStatuses() }}
                />
              ))}

              {/* Add instance button */}
              <button
                type="button"
                onClick={handleAddWeixinInstance}
                className="w-full flex items-center justify-center gap-2 px-3 py-2 text-sm border border-dashed border-border rounded-lg text-muted-foreground hover:text-foreground hover:border-primary/50 hover:bg-muted/30 transition-colors"
              >
                <Plus className="w-4 h-4" />
                {t('Add Bot')}
              </button>
            </div>
          )}
        </div>

        {/* ── Feishu Bot (multi-instance) ─────────────────────────────── */}
        <div className="border border-border rounded-lg overflow-hidden">
          {/* Provider card header */}
          <button
            type="button"
            onClick={() => toggleExpanded('im-feishu-bot')}
            className="w-full flex items-center justify-between px-4 py-3 hover:bg-muted/30 transition-colors"
          >
            <div className="flex items-center gap-3 min-w-0">
              <Send className="w-5 h-5 text-muted-foreground flex-shrink-0" />
              <div className="text-left min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <p className="font-medium text-sm">{t('Feishu Bot')}</p>
                  <span className="text-[10px] px-1.5 py-0.5 rounded-full font-medium bg-primary/10 text-primary">
                    {t('Bidirectional')}
                  </span>
                </div>
                <p className="text-xs text-muted-foreground mt-0.5 hidden sm:block">
                  {t('Bidirectional messaging via Feishu/Lark long connection')}
                </p>
              </div>
            </div>
            <div className="flex items-center gap-2 sm:gap-3 flex-shrink-0">
              <span className="text-xs text-muted-foreground hidden sm:inline">{feishuStatusSummary}</span>
              <div className={`w-2 h-2 rounded-full ${feishuStatusColor}`} />
              <ChevronDown className={`w-4 h-4 text-muted-foreground transition-transform duration-200 ${isFeishuExpanded ? '' : '-rotate-90'}`} />
            </div>
          </button>

          {/* Instance list */}
          {isFeishuExpanded && (
            <div className="px-4 pb-4 pt-3 border-t border-border bg-secondary/70 space-y-2.5 animate-in slide-in-from-top-1 duration-150">
              {feishuInstances.length === 0 && (
                <p className="text-sm text-muted-foreground py-2 text-center">
                  {t('No Bot instances configured. Click the button below to add one.')}
                </p>
              )}

              {feishuInstances.map(inst => (
                <FeishuInstanceCard
                  key={inst.id}
                  instance={inst}
                  status={imStatuses.find(s => s.id === inst.id)}
                  automationApps={automationApps}
                  teams={teams}
                  isExpanded={expandedInstances.has(inst.id)}
                  onToggle={() => toggleInstanceExpanded(inst.id)}
                  onChange={(patch) => handleInstanceChange(inst.id, patch)}
                  onRebind={(appId) => handleRebindInstance(inst.id, appId)}
                  onDelete={() => handleDeleteInstance(inst.id)}
                  onReconnect={() => handleReconnectInstance(inst.id)}
                  onUseDirect={handleUseDirect}
                  duplicateWarning={getDuplicateWarning(inst, instances)}
                  permissionDefaults={permissionDefaults}
                />
              ))}

              <AddInstanceActions
                onScan={() => setFeishuScanDialogOpen(true)}
                onManual={handleAddFeishuInstance}
                hint={t('Scanning creates the Feishu app for you — no developer console, no permission setup.')}
              />
            </div>
          )}
        </div>

        {/* ── WeCom Intelligent Bot (multi-instance) ─────────────────── */}
        <div className="border border-border rounded-lg overflow-hidden">
          {/* Provider card header */}
          <button
            type="button"
            onClick={() => toggleExpanded('im-wecom-bot')}
            aria-expanded={isImExpanded}
            className="w-full flex items-center justify-between px-4 py-3 hover:bg-muted/30 transition-colors"
          >
            <div className="flex items-center gap-3 min-w-0">
              <MessageSquare className="w-5 h-5 text-muted-foreground flex-shrink-0" />
              <div className="text-left min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <p className="font-medium text-sm">{t('WeCom Intelligent Bot')}</p>
                  <span className="text-[10px] px-1.5 py-0.5 rounded-full font-medium bg-primary/10 text-primary">
                    {t('Bidirectional')}
                  </span>
                </div>
                <p className="text-xs text-muted-foreground mt-0.5 hidden sm:block">
                  {t('Bidirectional messaging via WeCom AI Bot WebSocket')}
                </p>
              </div>
            </div>
            <div className="flex items-center gap-2 sm:gap-3 flex-shrink-0">
              <span className="text-xs text-muted-foreground hidden sm:inline">{wecomStatusSummary}</span>
              <div className={`w-2 h-2 rounded-full ${wecomStatusColor}`} />
              <ChevronDown className={`w-4 h-4 text-muted-foreground transition-transform duration-200 ${isImExpanded ? '' : '-rotate-90'}`} />
            </div>
          </button>

          {/* Instance list */}
          {isImExpanded && (
            <div className="px-4 pb-4 pt-3 border-t border-border bg-secondary/70 space-y-2.5 animate-in slide-in-from-top-1 duration-150">
              {wecomInstances.length === 0 && (
                <p className="text-sm text-muted-foreground py-2 text-center">
                  {t('No Bot instances configured. Click the button below to add one.')}
                </p>
              )}

              {wecomInstances.map(inst => (
                <InstanceCard
                  key={inst.id}
                  instance={inst}
                  status={imStatuses.find(s => s.id === inst.id)}
                  automationApps={automationApps}
                  teams={teams}
                  isExpanded={expandedInstances.has(inst.id)}
                  onToggle={() => toggleInstanceExpanded(inst.id)}
                  onChange={(patch) => handleInstanceChange(inst.id, patch)}
                  onRebind={(appId) => handleRebindInstance(inst.id, appId)}
                  onDelete={() => handleDeleteInstance(inst.id)}
                  onReconnect={() => handleReconnectInstance(inst.id)}
                  onUseDirect={handleUseDirect}
                  duplicateWarning={getDuplicateWarning(inst, instances)}
                  permissionDefaults={permissionDefaults}
                />
              ))}

              <AddInstanceActions
                onScan={() => setScanDialogOpen(true)}
                onManual={handleAddInstance}
                hint={t('Recommended: scan to add — auto-creates a default digital human and binds it in one step.')}
              />
            </div>
          )}
        </div>

        {/* ── Notification channels (one-way) ───────────────────────── */}
        {notifyChannelDefs.map((def) => (
          <NotifyChannelCard
            key={def.id}
            def={def}
            channelConfig={getNotifyConfig(def)}
            isExpanded={expandedChannels.has(def.id)}
            onToggleExpand={() => toggleExpanded(def.id)}
            onSave={handleSaveNotifyChannel}
            docs={notifyProductConfig?.[def.notifyType]?.docs}
            signedInMailbox={def.notifyType === 'email' ? signedInMailbox : undefined}
            focus={def.notifyType === 'email' ? emailFocus : 0}
          />
        ))}
      </div>

      {/* WeCom scan-to-add dialog (portal-style overlay) */}
      <WecomScanAuthDialog
        open={scanDialogOpen}
        onClose={() => setScanDialogOpen(false)}
        onComplete={handleScanComplete}
      />

      {/* Feishu scan-to-create dialog (portal-style overlay) */}
      <FeishuScanAuthDialog
        open={feishuScanDialogOpen}
        onClose={() => setFeishuScanDialogOpen(false)}
        onComplete={handleFeishuScanComplete}
      />
    </section>
  )
}

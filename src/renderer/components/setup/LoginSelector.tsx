/**
 * LoginSelector - First-time login method selection.
 *
 * Renders the product.json auth providers (in `authProviders` order) as a
 * three-tier layout:
 *   - Hero: the first `recommended` non-BYOK provider; when nothing is
 *     recommended the first managed-login provider is promoted so there is
 *     always a lead action.
 *   - Secondary: the remaining managed-login providers as bordered rows.
 *   - Custom API (BYOK): a bordered row that navigates to the key-first config
 *     panel (owned by SetupPage), mirroring the preset entry's step navigation.
 *
 * Entries flagged `setupHidden` in product.json are filtered out here so they
 * stay out of onboarding while remaining available in the in-app AI settings.
 * On the desktop, a login whose account comes with the organization sign-in is
 * offered as that sign-in instead, in the same place whatever its state: one
 * already signed in, or being restored, shows as such rather than vanishing.
 */

import { useState, useEffect, useMemo } from 'react'
import { Building2, Globe, ChevronDown, ChevronRight, Loader2 } from 'lucide-react'
import { useTranslation, getCurrentLanguage, SUPPORTED_LOCALES, type LocaleCode } from '../../i18n'
import { useLanguagePicker } from '../../hooks/useLanguagePicker'
import { api } from '../../api'
import { resolveLocalizedText, type LocalizedText, type AuthProviderConfig } from '../../../shared/types'
import { getApiKeyProviders, type BuiltinProvider } from '../../types'
import { getProviderIcon } from '../icons/BrandIcons'
import { ProviderIconTile } from '../icons/ProviderIconTile'
import brandMarkAnimated from '../../assets/brand/halo-mark-animated.svg'
import { isElectron } from '../../api/transport'
import { orgSignInOffered } from '../../api/enterprise-identity.api'
import { useOrgSignInStore } from '../../stores/org-sign-in.store'
import { joinLabels, orgSetupEntryView } from '../org-sign-in/org-sign-in-view'
import { OrgSignInProgress } from '../org-sign-in/OrgSignInProgress'
import { orgSignInNoticeText } from '../org-sign-in/OrgSignInNotice'

// Re-export so existing renderer imports (`from './LoginSelector'`) continue
// to work without churn. The canonical definition lives in shared/types.
export type { AuthProviderConfig }

/**
 * Whether a login entry renders as the inline BYOK ("bring your own key") form
 * rather than a navigate-on-click card. Centralised so the `type === 'custom'`
 * check lives in one place.
 */
function isByokEntry(entry: AuthProviderConfig): boolean {
  return entry.type === 'custom' && !entry.preset
}

function getLocalizedText(value: LocalizedText): string {
  return resolveLocalizedText(value, getCurrentLanguage())
}

interface LoginSelectorProps {
  onSelectProvider: (providerType: string) => void
  /** Invoked when the user selects a preset-API provider entry */
  onSelectPreset: (provider: AuthProviderConfig) => void
  /** Invoked when the user selects the Custom API (BYOK) entry */
  onSelectCustom: (entry: AuthProviderConfig) => void
  /** Invoked when the user defers model configuration and enters Home directly */
  onSkip?: () => void
  /** Invoked when the user chooses the organization sign-in */
  onSelectOrganization?: () => void
  /** Invoked when the user chooses the organization entry while already signed in */
  onContinueSignedIn?: () => void
}

/** Default fallback providers when the product.json fetch fails. */
const FALLBACK_PROVIDERS: AuthProviderConfig[] = [
  {
    type: 'custom',
    displayName: { en: 'Custom API', 'zh-CN': '自定义 API' },
    description: { en: 'Use your own API Key', 'zh-CN': '使用自己的 API Key' },
    icon: 'wrench',
    iconBgColor: '#da7756',
    recommended: true,
    enabled: true
  }
]

/** Number of provider-name chips previewed under the collapsed Custom API row. */
const CUSTOM_CHIP_COUNT = 5

export function LoginSelector({ onSelectProvider, onSelectPreset, onSelectCustom, onSkip, onSelectOrganization, onContinueSignedIn }: LoginSelectorProps) {
  const { t } = useTranslation()

  // Language selector state
  const [isLangDropdownOpen, setIsLangDropdownOpen] = useState(false)
  const [currentLang, pickLanguage] = useLanguagePicker()

  const organization = !!onSelectOrganization && isElectron() && orgSignInOffered()
  const orgState = useOrgSignInStore(s => s.state)
  const orgReadFailed = useOrgSignInStore(s => s.readFailed)
  const startOrgSignIn = useOrgSignInStore(s => s.start)
  const retryOrgSignIn = useOrgSignInStore(s => s.retry)
  useEffect(() => { if (organization) startOrgSignIn() }, [organization, startOrgSignIn])

  // Providers state
  const [fetchedProviders, setProviders] = useState<AuthProviderConfig[]>([])
  const [isLoading, setIsLoading] = useState(true)

  // Fetch available providers on mount. `setupHidden` entries are dropped here so
  // they stay out of first-run onboarding while remaining in the in-app settings
  // (which reads the same list without this filter).
  useEffect(() => {
    const fetchProviders = async () => {
      try {
        const result = await api.authGetProviders()
        const list = result.success && result.data
          ? (result.data as AuthProviderConfig[])
          : FALLBACK_PROVIDERS
        setProviders(list.filter(p => !p.setupHidden))
      } catch (error) {
        console.error('[LoginSelector] Failed to fetch providers:', error)
        setProviders(FALLBACK_PROVIDERS)
      } finally {
        setIsLoading(false)
      }
    }

    fetchProviders()
  }, [])

  const catalog = useMemo(() => getApiKeyProviders(), [])
  const customChips = useMemo(() => {
    // Chinese UI puts cn-region vendors ahead of overseas ones: they are the
    // reachable ones for those users, so previewing Claude/OpenAI first reads
    // as unusable.
    const preferCnRegion = currentLang === 'zh-CN'
    const rank = (p: BuiltinProvider) =>
      (p.recommended ? 2 : 0) + (preferCnRegion && p.region === 'cn' ? 1 : 0)
    return [...catalog]
      .sort((a, b) => rank(b) - rank(a))
      .slice(0, CUSTOM_CHIP_COUNT)
      .map(p => t(p.name))
  }, [catalog, currentLang, t])
  const customExtra = Math.max(0, catalog.length - CUSTOM_CHIP_COUNT)

  // Handle language change
  const handleLanguageChange = async (lang: LocaleCode) => {
    setIsLangDropdownOpen(false)
    await pickLanguage(lang)
  }

  // The first login the organization sign-in stands for becomes that sign-in; the rest go.
  const orgName = orgState?.name || t('Organization')
  const orgLabels = orgState?.capabilities.map(capability => capability.label) ?? []
  const orgEntry = orgSetupEntryView(orgState, orgReadFailed)
  const orgDescription = (() => {
    switch (orgEntry.kind) {
      case 'checking': return orgSignInNoticeText('pending', t)
      case 'signing-in': return t('Waiting for sign-in…')
      case 'signed-in': return orgEntry.account ? t('Signed in as {{name}}', { name: orgEntry.account }) : t('Signed in')
      case 'retry': return orgSignInNoticeText(orgEntry.notice, t)
      default: return orgLabels.length
        ? t('One sign-in for {{list}}', { list: joinLabels(orgLabels, getCurrentLanguage()) })
        : t('Sign in with your organization account')
    }
  })()
  const replaced = fetchedProviders.find(p => p.organizationSignIn)
  const providers = fetchedProviders.flatMap(p => {
    if (!p.organizationSignIn) return [p]
    // Where the organization option is not offered (a remote client), its logins stay as they are.
    if (!organization) return [{ ...p, organizationSignIn: undefined }]
    if (p !== replaced) return []
    if (orgEntry.kind === 'direct') return [{ ...p, organizationSignIn: undefined }]
    return [{ ...p, docs: undefined, preset: undefined, displayName: orgName, description: orgDescription }]
  })
  const [orgRetrying, setOrgRetrying] = useState(false)
  const orgBusy = orgEntry.kind === 'checking' || orgRetrying
  const orgWaiting = orgBusy || orgEntry.kind === 'signing-in'
  // The store reports a failed read itself; this only shows the retry running.
  const retryOrganization = async () => {
    setOrgRetrying(true)
    try {
      await retryOrgSignIn()
    } finally {
      setOrgRetrying(false)
    }
  }

  // Preset entries open the locked preset form; everything else is an OAuth provider.
  const handleProviderSelect = (provider: AuthProviderConfig) => {
    if (provider.organizationSignIn) {
      if (orgWaiting) return
      if (orgEntry.kind === 'signed-in') onContinueSignedIn?.()
      else if (orgEntry.kind === 'retry') void retryOrganization()
      else if (orgEntry.kind === 'sign-in') onSelectOrganization?.()
      return
    }
    if (provider.preset) {
      onSelectPreset(provider)
      return
    }
    onSelectProvider(provider.type)
  }

  // Role assignment (config order preserved).
  const managedProviders = providers.filter(p => !isByokEntry(p))
  const byokEntry = providers.find(isByokEntry)
  const heroProvider = managedProviders.find(p => p.recommended) ?? managedProviders[0]
  const secondaryProviders = managedProviders.filter(p => p !== heroProvider)

  // Hero: full-width primary button with an always-on docs link ("no key yet?").
  const renderHero = (provider: AuthProviderConfig) => {
    const Icon = provider.organizationSignIn ? Building2 : getProviderIcon(provider.type, provider.icon)
    // Preset entries carry their docs under `preset.docs` (the same link the
    // API-key form shows); fall back to it so the hero still surfaces a guide.
    const docs = provider.docs ?? provider.preset?.docs
    return (
      <div>
        <button
          onClick={() => handleProviderSelect(provider)}
          disabled={provider.organizationSignIn && orgWaiting}
          aria-busy={provider.organizationSignIn && orgBusy}
          className="login-hero w-full flex flex-col items-start gap-1 p-4 rounded-xl text-left disabled:cursor-default"
        >
          <span className="flex items-center gap-2 text-[15px] font-semibold">
            <Icon className="w-5 h-5" />
            {getLocalizedText(provider.displayName)}
            {provider.organizationSignIn && orgBusy && <Loader2 className="w-4 h-4 animate-spin" />}
          </span>
          <span className="login-hero-sub text-xs">
            {getLocalizedText(provider.description)}
          </span>
        </button>
        {docs && (
          <p className="mt-1.5 text-center text-xs text-muted-foreground">
            {t('No key yet?')}{' '}
            <button
              type="button"
              onClick={() => { void api.openExternal(docs.url) }}
              className="text-primary hover:underline inline-flex items-center gap-0.5"
            >
              {docs.label ? getLocalizedText(docs.label) : t('View application guide')}
              <ChevronRight className="w-3 h-3" />
            </button>
          </p>
        )}
      </div>
    )
  }

  // Secondary: bordered navigate-on-click row, with the entry's optional docs
  // link below (kept outside the row button to avoid nesting interactives).
  const renderSecondary = (provider: AuthProviderConfig) => {
    const docs = provider.docs ?? provider.preset?.docs
    return (
      <div key={provider.type}>
        <button
          onClick={() => handleProviderSelect(provider)}
          disabled={provider.organizationSignIn && orgWaiting}
          aria-busy={provider.organizationSignIn && orgBusy}
          className="w-full flex items-center gap-3 p-3 bg-card rounded-xl border border-border enabled:hover:border-primary/50 enabled:hover:bg-card/80 transition-all duration-200 group text-left disabled:cursor-default"
        >
          {provider.organizationSignIn
            ? <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-secondary"><Building2 size={20} className="text-muted-foreground" /></div>
            : <ProviderIconTile provider={provider} />}
          <div className="flex-1 min-w-0">
            <div className="text-sm font-medium">{getLocalizedText(provider.displayName)}</div>
            <div className="text-xs text-muted-foreground mt-0.5">{getLocalizedText(provider.description)}</div>
          </div>
          {provider.organizationSignIn && orgBusy
            ? <Loader2 className="w-4 h-4 text-muted-foreground animate-spin shrink-0" />
            : provider.organizationSignIn && orgEntry.kind === 'retry'
              ? <span className="text-xs font-medium text-primary shrink-0">{t('Retry')}</span>
              : provider.organizationSignIn && orgWaiting
                ? null
                : <ChevronRight className="w-4 h-4 text-muted-foreground group-hover:text-primary transition-colors shrink-0" />}
        </button>
        {docs && (
          <p className="mt-1 pl-1 text-xs text-muted-foreground">
            <button
              type="button"
              onClick={() => { void api.openExternal(docs.url) }}
              className="text-primary hover:underline inline-flex items-center gap-0.5"
            >
              {docs.label ? getLocalizedText(docs.label) : t('View application guide')}
              <ChevronRight className="w-3 h-3" />
            </button>
          </p>
        )}
      </div>
    )
  }

  // Custom API: navigate-on-click row that opens the key-first config panel
  // (mirrors the preset entry's step navigation rather than expanding inline).
  const renderCustom = (entry: AuthProviderConfig) => {
    return (
      <button
        onClick={() => onSelectCustom(entry)}
        className="w-full flex items-center gap-3 p-3 bg-card rounded-xl border border-border hover:border-primary/50 hover:bg-card/80 transition-all duration-200 group text-left"
      >
        <ProviderIconTile provider={entry} />
        <div className="flex-1 min-w-0">
          <div className="text-sm font-medium">{getLocalizedText(entry.displayName)}</div>
          <div className="text-xs text-muted-foreground mt-0.5 truncate">{getLocalizedText(entry.description)}</div>
          {customChips.length > 0 && (
            <div className="flex flex-wrap gap-1 mt-1.5">
              {customChips.map(name => (
                <span key={name} className="text-[10px] px-1.5 py-0.5 rounded bg-secondary text-muted-foreground">
                  {name}
                </span>
              ))}
              {customExtra > 0 && (
                <span className="text-[10px] px-1.5 py-0.5 rounded bg-secondary text-muted-foreground">
                  +{customExtra}
                </span>
              )}
            </div>
          )}
        </div>
        <ChevronRight className="w-4 h-4 text-muted-foreground group-hover:text-primary transition-colors shrink-0" />
      </button>
    )
  }

  return (
    <div className="h-full w-full flex flex-col items-center justify-center bg-background p-8 relative">
      {/* Language Selector - Top Right */}
      <div className="absolute top-6 right-6">
        <div className="relative">
          <button
            onClick={() => setIsLangDropdownOpen(!isLangDropdownOpen)}
            className="flex items-center gap-2 px-3 py-2 text-sm text-muted-foreground hover:text-foreground hover:bg-secondary/80 rounded-lg transition-colors"
          >
            <Globe className="w-4 h-4" />
            <span>{SUPPORTED_LOCALES[currentLang]}</span>
            <ChevronDown className={`w-4 h-4 transition-transform ${isLangDropdownOpen ? 'rotate-180' : ''}`} />
          </button>

          {/* Dropdown */}
          {isLangDropdownOpen && (
            <>
              {/* Backdrop to close dropdown */}
              <div
                className="fixed inset-0 z-10"
                onClick={() => setIsLangDropdownOpen(false)}
              />
              <div className="absolute right-0 mt-1 py-1 w-40 bg-card border border-border rounded-lg shadow-lg z-20">
                {Object.entries(SUPPORTED_LOCALES).map(([code, name]) => (
                  <button
                    key={code}
                    onClick={() => void handleLanguageChange(code as LocaleCode)}
                    className={`w-full px-4 py-2 text-left text-sm hover:bg-secondary/80 transition-colors ${
                      currentLang === code ? 'text-primary font-medium' : 'text-foreground'
                    }`}
                  >
                    {name}
                  </button>
                ))}
              </div>
            </>
          )}
        </div>
      </div>

      {/* Header with the animated brand mark, as on the empty chat */}
      <div className="flex flex-col items-center mb-10">
        <img src={brandMarkAnimated} alt="" aria-hidden="true" className="w-20 h-20" />
        <h1 className="mt-4 text-3xl font-light tracking-wide">{t('Welcome to Halo')}</h1>
      </div>

      {/* Main content */}
      <div className="w-full max-w-md">
        <h2 className="text-center text-lg mb-8 text-muted-foreground">
          {t('Select a method to start')}
        </h2>

        {isLoading ? (
          // Loading skeleton
          <div className="space-y-4">
            {[1, 2].map((i) => (
              <div key={i} className="w-full p-5 bg-card rounded-xl border border-border animate-pulse">
                <div className="flex items-center gap-4">
                  <div className="w-10 h-10 rounded-lg bg-secondary" />
                  <div className="flex-1">
                    <div className="h-4 bg-secondary rounded w-32 mb-2" />
                    <div className="h-3 bg-secondary rounded w-48" />
                  </div>
                </div>
              </div>
            ))}
          </div>
        ) : (
          <div className="space-y-3">
            {heroProvider && renderHero(heroProvider)}

            {secondaryProviders.length > 0 && (
              <div className="flex items-center gap-3 py-1">
                <div className="flex-1 h-px bg-border" />
                <span className="text-xs text-muted-foreground whitespace-nowrap">
                  {t('Or choose another method')}
                </span>
                <div className="flex-1 h-px bg-border" />
              </div>
            )}

            {secondaryProviders.map(renderSecondary)}
            {byokEntry && renderCustom(byokEntry)}
            {organization && <OrgSignInProgress className="text-center text-xs" codeOnly />}
          </div>
        )}

        {onSkip && !isLoading && (
          <div className="mt-6 text-center">
            <button
              onClick={onSkip}
              className="text-sm text-muted-foreground hover:text-foreground transition-colors underline-offset-4 hover:underline"
            >
              {t('Skip for now')}
            </button>
            <p className="mt-1 text-xs text-muted-foreground/70">
              {t('Configure your AI later in Settings')}
            </p>
          </div>
        )}
      </div>
    </div>
  )
}

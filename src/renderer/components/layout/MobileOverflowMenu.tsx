/**
 * MobileOverflowMenu - Mobile-only (< sm) header overflow menu
 *
 * Collapses low-frequency header actions (model selection, search, settings)
 * into a single "..." trigger to reduce mobile header crowding.
 * Opens a bottom sheet; the model row shows the current model name and
 * chains into ModelSelectSheet.
 */

import { useState } from 'react'
import { MoreHorizontal, Sparkles, Search, Settings, ChevronRight, X, Loader2, Monitor } from 'lucide-react'
import { BROWSER_META, TERMINAL_META, CHANGES_META } from '../canvas'
import { useAppStore } from '../../stores/app.store'
import { useActiveModelTarget } from '../../hooks/useActiveModelTarget'
import { openPersonModelSettings } from '../../utils/people-navigation'
import { getModelDisplayName, type AISourcesConfig } from '../../types'
import { useTranslation } from '../../i18n'
import { ModelSelectSheet } from '../ai-config/ModelSelector'
import { useSpaceQuickActions } from '../../hooks/useSpaceQuickActions'
import { trackHome, trackNavigate } from '../../services/home-telemetry'
import { trackToolOpen } from '../../services/tool-session-telemetry'
import { isRelayAppShell } from '../../api/transport'
import { getRelayManageUrl } from '../../api/device-directory.api'

const BrowserIcon = BROWSER_META.icon
const TerminalIcon = TERMINAL_META.icon
const ChangesIcon = CHANGES_META.icon

interface MobileOverflowMenuProps {
  onSearch: () => void
}

export function MobileOverflowMenu({ onSearch }: MobileOverflowMenuProps) {
  const { t } = useTranslation()
  const { config, navigate } = useAppStore()
  const [isMenuOpen, setIsMenuOpen] = useState(false)
  const [isAnimatingOut, setIsAnimatingOut] = useState(false)
  const [isModelSheetOpen, setIsModelSheetOpen] = useState(false)

  const aiSources: AISourcesConfig = config?.aiSources?.version === 2
    ? config.aiSources
    : { version: 2, currentId: null, sources: [] }
  // The model the conversation on screen runs on: a regular conversation's own
  // pin, or the settings of the digital human being talked to.
  const modelTarget = useActiveModelTarget()
  const sourceId = modelTarget.kind === 'digital-human' ? modelTarget.modelSourceId : modelTarget.conversation?.modelSourceId
  const modelId = modelTarget.kind === 'digital-human' ? modelTarget.modelId : modelTarget.conversation?.modelId
  const currentModelName = getModelDisplayName(aiSources, sourceId, modelId)

  const {
    canOpenBrowser,
    openBrowser,
    terminalAvailable,
    terminalCreating,
    openTerminal,
    canOpenChanges,
    openChanges,
  } = useSpaceQuickActions()

  const closeMenu = (after?: () => void) => {
    setIsAnimatingOut(true)
    setTimeout(() => {
      setIsMenuOpen(false)
      setIsAnimatingOut(false)
      after?.()
    }, 200)
  }

  const openMenu = () => {
    trackHome('home.header.action', { action: 'more', surface: 'mobile_sheet' })
    setIsMenuOpen(true)
  }

  const runAction = (action: 'model' | 'search', after: () => void) => {
    trackHome('home.header.action', { action, surface: 'mobile_sheet' })
    closeMenu(after)
  }

  const handleOpenBrowser = () => closeMenu(() => trackToolOpen('browser', 'mobile_menu', openBrowser()))
  const handleOpenTerminal = () => closeMenu(() => trackToolOpen('terminal', 'mobile_menu', openTerminal()))
  const handleOpenChanges = () => closeMenu(() => { void openChanges() })

  const goSettings = () => {
    trackNavigate('settings', 'header', 'header')
    closeMenu(() => navigate('settings'))
  }

  return (
    <div className="sm:hidden">
      <button
        onClick={openMenu}
        className="p-1.5 hover:bg-secondary rounded-lg transition-colors"
        title={t('More')}
        aria-label={t('More')}
      >
        <MoreHorizontal className="w-5 h-5 text-muted-foreground" />
      </button>

      {isMenuOpen && (
        <>
          {/* Backdrop */}
          <div
            onClick={() => closeMenu()}
            className={`fixed inset-0 bg-black/40 z-40 ${isAnimatingOut ? 'animate-fade-out' : 'animate-fade-in'}`}
            style={{ animationDuration: '0.2s' }}
          />

          {/* Bottom sheet */}
          <div
            className={`
              fixed inset-x-0 bottom-0 z-50
              bg-card rounded-t-2xl border-t border-border-faint
              shadow-2xl overflow-hidden
              ${isAnimatingOut ? 'animate-slide-out-bottom' : 'animate-slide-in-bottom'}
            `}
          >
            {/* Drag handle */}
            <div className="flex justify-center py-2">
              <div className="w-10 h-1 bg-muted-foreground/30 rounded-full" />
            </div>

            {/* Header */}
            <div className="px-4 py-2 border-b border-border-faint flex items-center justify-between">
              <h3 className="text-base font-semibold text-foreground">{t('More')}</h3>
              <button
                onClick={() => closeMenu()}
                className="p-2 hover:bg-secondary rounded-lg transition-colors"
              >
                <X className="w-5 h-5 text-muted-foreground" />
              </button>
            </div>

            <div className="py-1 pb-[env(safe-area-inset-bottom)]">
              {/* Model row: label + current value, chains into ModelSelectSheet */}
              <button
                onClick={() => runAction('model', () => {
                  // A digital human's model is chosen in its settings, not here.
                  if (modelTarget.kind === 'digital-human') openPersonModelSettings(modelTarget.appId)
                  else setIsModelSheetOpen(true)
                })}
                className="w-full px-4 py-3 flex items-center gap-3 hover:bg-secondary/80 transition-colors"
              >
                <Sparkles className="w-4 h-4 text-muted-foreground flex-shrink-0" />
                <span className="text-sm text-foreground">{t('Model')}</span>
                <span className="ml-auto min-w-0 truncate max-w-[160px] text-sm text-muted-foreground">
                  {currentModelName}
                </span>
                <ChevronRight className="w-4 h-4 text-muted-foreground flex-shrink-0" />
              </button>

              <button
                onClick={() => runAction('search', onSearch)}
                className="w-full px-4 py-3 flex items-center gap-3 hover:bg-secondary/80 transition-colors"
              >
                <Search className="w-4 h-4 text-muted-foreground flex-shrink-0" />
                <span className="text-sm text-foreground">{t('Search')}</span>
              </button>

              <button
                onClick={goSettings}
                className="w-full px-4 py-3 flex items-center gap-3 hover:bg-secondary/80 transition-colors"
              >
                <Settings className="w-4 h-4 text-muted-foreground flex-shrink-0" />
                <span className="text-sm text-foreground">{t('Settings')}</span>
              </button>

              {/* Relay web shell: same escape hatch Capacitor apps have — a
                  plain menu row, no floating overlay. Goes to the provider's
                  own manage page (the single device list). */}
              {isRelayAppShell() && (
                <button
                  onClick={() => closeMenu(() => {
                    const manage = getRelayManageUrl()
                    if (manage) location.href = manage
                    else navigate('serverList')
                  })}
                  className="w-full px-4 py-3 flex items-center gap-3 hover:bg-secondary/80 transition-colors"
                >
                  <Monitor className="w-4 h-4 text-muted-foreground flex-shrink-0" />
                  <span className="text-sm text-foreground">{t('Back to devices')}</span>
                </button>
              )}

              {canOpenBrowser && (
                <button
                  onClick={handleOpenBrowser}
                  className="w-full px-4 py-3 flex items-center gap-3 hover:bg-secondary/80 transition-colors"
                >
                  <BrowserIcon className={`w-4 h-4 ${BROWSER_META.color} flex-shrink-0`} />
                  <span className="text-sm text-foreground">{t('Open browser')}</span>
                </button>
              )}

              {terminalAvailable && (
                <button
                  onClick={handleOpenTerminal}
                  disabled={terminalCreating}
                  className="w-full px-4 py-3 flex items-center gap-3 hover:bg-secondary/80 transition-colors disabled:opacity-60"
                >
                  {terminalCreating ? (
                    <Loader2 className="w-4 h-4 flex-shrink-0 animate-spin" />
                  ) : (
                    <TerminalIcon className={`w-4 h-4 ${TERMINAL_META.color} flex-shrink-0`} />
                  )}
                  <span className="text-sm text-foreground">{t('Open terminal')}</span>
                </button>
              )}

              {canOpenChanges && (
                <button
                  onClick={handleOpenChanges}
                  className="w-full px-4 py-3 flex items-center gap-3 hover:bg-secondary/80 transition-colors"
                >
                  <ChangesIcon className={`w-4 h-4 ${CHANGES_META.color} flex-shrink-0`} />
                  <span className="text-sm text-foreground">{t('Changes')}</span>
                </button>
              )}
            </div>
          </div>
        </>
      )}

      {isModelSheetOpen && (
        <ModelSelectSheet onClose={() => setIsModelSheetOpen(false)} />
      )}
    </div>
  )
}

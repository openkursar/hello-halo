import { useEffect, useRef, useState } from 'react'
import { BookMarked, ChevronDown, FolderOpen, X } from 'lucide-react'
import type { GitRepository, GitRepositoryEntry, GitRepositoryPath } from '../../../../../../shared/types/git'
import { api } from '../../../../../api'
import { useTranslation } from '../../../../../i18n'
import { failureOf } from '../state/git-client'
import { repositorySelectionError, type GitFailure } from '../state/git-errors'
import { Menu, MenuItem, MenuLabel, MenuNote, MenuSeparator } from '../shared/Menu'
import { RepositoryPathDialog } from './RepositoryPathDialog'

export interface RepositoryPickerProps {
  repositories: GitRepositoryEntry[]
  unavailableRoots: ReadonlySet<string>
  selectedRepository: GitRepositoryPath | null
  repo: GitRepository | null
  disabled: boolean
  onSelectRepository: (root: string) => void
  onOpenRepository: (root: string) => Promise<GitFailure | null>
  onRemoveRepository: (root: string) => Promise<GitFailure | null>
  compact?: boolean
  touch?: boolean
}

export function RepositoryPicker({ repositories, unavailableRoots, selectedRepository, repo, disabled, onSelectRepository, onOpenRepository, onRemoveRepository, compact, touch }: RepositoryPickerProps) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [pathDialog, setPathDialog] = useState(false)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const anchorRef = useRef<HTMLButtonElement>(null)
  const alive = useRef(true)
  const request = useRef(0)
  const busy = disabled || pending
  useEffect(() => {
    alive.current = true
    return () => { alive.current = false; request.current++ }
  }, [])

  const close = () => {
    request.current++
    setOpen(false)
    setError(null)
  }
  const remove = async (item: GitRepositoryEntry) => {
    if (busy) return
    const mine = ++request.current
    setPending(true)
    setError(null)
    try {
      const failure = await onRemoveRepository(item.root)
      if (!alive.current || mine !== request.current) return
      if (failure) setError(t('Could not remove {{name}} from the list. Try again.', { name: item.name }))
      else close()
    } finally {
      if (alive.current) setPending(false)
    }
  }
  const openFolder = async () => {
    if (busy) return
    setError(null)
    if (api.isRemoteMode()) {
      setOpen(false)
      setPathDialog(true)
      return
    }
    const mine = ++request.current
    setPending(true)
    try {
      const picked = await api.selectFolder()
      if (!alive.current || mine !== request.current) return
      if (!picked.success) {
        setError(t('Could not open the folder picker. Try again.'))
        return
      }
      if (typeof picked.data !== 'string' || !picked.data) return
      const failure = await onOpenRepository(picked.data)
      if (!alive.current || mine !== request.current) return
      if (failure) setError(repositorySelectionError(failure, t))
      else close()
    } catch (cause) {
      console.warn('[ChangesView] Repository folder picker failed:', failureOf(cause))
      if (alive.current && mine === request.current) setError(t('Could not open the repository. Try again.'))
    } finally {
      if (alive.current) setPending(false)
    }
  }
  const summary = repo?.root === selectedRepository?.root ? repo : null
  const branch = summary ? summary.branch ?? (summary.head ? t('Detached at {{commit}}', { commit: summary.head }) : t('No commits yet')) : null

  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        disabled={busy}
        onClick={() => { setError(null); setOpen((value) => !value) }}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={selectedRepository ? t('Repository: {{name}}', { name: selectedRepository.name }) : t('Open repository…')}
        title={selectedRepository?.root}
        className={`inline-flex min-w-0 max-w-[220px] shrink-[0.3] items-center gap-1.5 rounded-sm px-1.5 text-[13px] text-muted-foreground hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60 disabled:opacity-50 ${touch ? 'h-10' : 'h-10 sm:h-7'}`}
      >
        {!compact && <BookMarked size={14} className="shrink-0 text-faint-foreground" aria-hidden />}
        <span className="truncate font-semibold text-foreground">{selectedRepository?.name ?? t('Open repository…')}</span>
        {branch && !compact && <span className="hidden truncate text-[12px] text-subtle-foreground min-[460px]:inline">{branch}</span>}
        <ChevronDown size={12} className="shrink-0" aria-hidden />
      </button>
      <Menu open={open} onClose={close} anchorRef={anchorRef} label={t('Repositories in this space')} className="[&_[role^=menuitem]]:min-h-10 [&_[role^=menuitem]]:sm:min-h-8">
        <MenuLabel>{t('Repositories in this space')}</MenuLabel>
        {repositories.map((item) => (
          <div key={item.root} role="group" aria-label={item.root} className="flex items-center gap-1 [&>[role=menuitemradio]]:min-w-0">
            <MenuItem
              checked={item.root === selectedRepository?.root}
              disabled={busy}
              description={<span className="break-all">{item.root}{unavailableRoots.has(item.root) && <span className="ml-2 text-halo-warning">{t('Unavailable')}</span>}</span>}
              onSelect={() => { close(); onSelectRepository(item.root) }}
            >{item.name}</MenuItem>
            {item.removable && item.relativePath && item.relativePath !== '.' && (
              <button
                type="button"
                role="menuitem"
                tabIndex={-1}
                aria-disabled={busy || undefined}
                aria-label={t('Remove {{name}} from list', { name: item.name })}
                title={t('Remove from list')}
                onClick={() => void remove(item)}
                className="flex size-10 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-secondary hover:text-foreground focus-visible:bg-secondary focus-visible:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/60 aria-disabled:opacity-50 sm:size-8"
              >
                <X size={15} aria-hidden />
              </button>
            )}
          </div>
        ))}
        {repositories.length > 0 && <MenuSeparator />}
        <MenuItem disabled={busy} icon={<FolderOpen size={14} />} onSelect={() => void openFolder()}>{t('Open repository…')}</MenuItem>
        <MenuNote>{t('Choose the repository folder itself, not a parent folder.')}</MenuNote>
        {error && <p role="alert" className="break-words px-2 py-2 text-xs text-destructive">{error}</p>}
      </Menu>
      {pathDialog && (
        <RepositoryPathDialog
          disabled={disabled}
          opener={anchorRef}
          onOpen={onOpenRepository}
          onClose={() => setPathDialog(false)}
        />
      )}
    </>
  )
}

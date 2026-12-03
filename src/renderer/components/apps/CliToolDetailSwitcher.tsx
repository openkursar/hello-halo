/** The command-line tools beside one tool's detail, read from the overview the wall already holds. */

import { useMemo } from 'react'
import { useTranslation } from '../../i18n'
import { useCliToolsStore } from '../../stores/cli-tools.store'
import { toolDescription, toolProblem } from '../../services/cli-tools-labels'
import { CliToolIcon } from './CliToolIcon'
import { DetailSwitcher, type DetailSwitcherItem } from './DetailSwitcher'

interface CliToolDetailSwitcherProps {
  selectedId: string
  onSelect: (toolId: string) => void
}

export function CliToolDetailSwitcher({ selectedId, onSelect }: CliToolDetailSwitcherProps) {
  const { t } = useTranslation()
  const tools = useCliToolsStore(state => state.overview?.tools)
  const items = useMemo<DetailSwitcherItem[]>(() => (tools ?? []).map(tool => ({
    id: tool.id,
    name: tool.name,
    description: toolDescription(tool),
    icon: <CliToolIcon size="xs" />,
    dimmed: tool.disabled,
    ...(toolProblem(t, tool) ? { flag: 'attention' as const } : {}),
  })), [tools, t])

  return (
    <nav aria-label={t('Command-line tools')} className="flex min-h-0">
      <DetailSwitcher
        title={t('Command-line tools')}
        searchPlaceholder={t('Search command-line tools')}
        items={items}
        selectedId={selectedId}
        onSelect={onSelect}
      />
    </nav>
  )
}

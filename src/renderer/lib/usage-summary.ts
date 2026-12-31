import type { UsageTotal } from '../../shared/types/usage'

type Translate = (key: string, options?: Record<string, unknown>) => string

export function usageSummaryText(
  own: UsageTotal, includingDelegates: UsageTotal | undefined, lang: string, t: Translate,
  scope: 'run' | 'review' | 'team-review'
): string {
  const format = (usage: UsageTotal, label: (n: string) => string) => {
    if (usage.coverage === 'none') return ''
    return [
      label(usage.total.toLocaleString(lang)),
      usage.estimated > 0 && t('Including {{n}} estimated', { n: usage.estimated.toLocaleString(lang) }),
      usage.coverage === 'partial' && t('Incomplete usage record'),
    ].filter(Boolean).join(' · ')
  }
  if (!includingDelegates && scope !== 'team-review') {
    return format(own, tokens => scope === 'run' ? t('Tokens used by this run: {{tokens}}', { tokens }) : t('{{tokens}} tokens', { tokens }))
  }
  return [
    includingDelegates && format(includingDelegates, n => t('Including collaborators: {{n}} tokens', { n })),
    format(own, tokens => scope === 'run' ? t('Digital human: {{tokens}} tokens', { tokens }) : t('Lead reviewer: {{tokens}} tokens', { tokens })),
  ].filter(Boolean).join(' · ')
}

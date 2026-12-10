/** The mark of a command-line tool, sized like the type icons of skills and MCP servers beside it. */

import { SquareTerminal } from 'lucide-react'

type CliToolIconSize = 'xs' | 'sm' | 'md' | 'lg'

const SIZES: Record<CliToolIconSize, { box: string; icon: string }> = {
  xs: { box: 'h-[26px] w-[26px] rounded-md', icon: 'h-3.5 w-3.5' },
  sm: { box: 'h-9 w-9 rounded-md', icon: 'h-4 w-4' },
  md: { box: 'h-[42px] w-[42px] rounded-lg', icon: 'h-[18px] w-[18px]' },
  lg: { box: 'h-14 w-14 rounded-xl', icon: 'h-6 w-6' },
}

export function CliToolIcon({ size = 'sm' }: { size?: CliToolIconSize }) {
  const s = SIZES[size]
  return (
    <span aria-hidden="true" className={`flex flex-shrink-0 items-center justify-center bg-secondary text-muted-foreground ${s.box}`}>
      <SquareTerminal className={s.icon} />
    </span>
  )
}

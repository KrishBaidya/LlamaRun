import { Check, ChevronDown, FilePen, Hand, ListTodo } from 'lucide-react'
import type { PermissionMode } from '@shared/types'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { cn } from '@/lib/utils'

/** What the chat box picks: Manual or Accept edits (the chat's permissionMode), or Plan mode (its `plan`). */
export type ChatMode = PermissionMode | 'plan'

const MODES: { id: ChatMode; label: string; icon: typeof Hand; detail: string }[] = [
  { id: 'manual', label: 'Manual', icon: Hand, detail: 'Asks before changing files, the chat’s folder included, and before commands no rule allows' },
  { id: 'accept-edits', label: 'Accept edits', icon: FilePen, detail: 'Changes files in the chat’s folder without asking. Files elsewhere and commands still ask.' },
  { id: 'plan', label: 'Plan', icon: ListTodo, detail: 'Reads and plans; changes nothing until you approve the plan' }
]

/** The mode after this one, for Shift+Tab: Manual, Accept edits, Plan, and round again (as in Claude Code). */
export const nextMode = (mode: ChatMode): ChatMode => MODES[(MODES.findIndex((m) => m.id === mode) + 1) % MODES.length].id

/** The chat box's mode chip and its menu. Shift+Tab in the box goes to the next mode. */
export function ModePicker({ value, onChange }: { value: ChatMode; onChange: (mode: ChatMode) => void }) {
  const current = MODES.find((m) => m.id === value) ?? MODES[0]
  const Icon = current.icon
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          title={`${current.label}: ${current.detail}. Shift+Tab switches.`}
          aria-label={`Mode: ${current.label}`}
          className={cn(
            'inline-flex h-7 shrink-0 items-center gap-1.5 rounded-[10px] px-2 text-[13px] whitespace-nowrap transition-colors @min-[440px]/composer:px-2.5',
            value === 'manual' && 'font-normal text-muted-foreground hover:bg-accent hover:text-foreground',
            value === 'accept-edits' && 'bg-accent font-semibold text-foreground hover:opacity-80',
            value === 'plan' && 'bg-(--accent-soft) font-semibold text-primary hover:opacity-80'
          )}
        >
          <Icon className="size-3.5" />
          {/* In a narrow chat box only the icon shows; the menu says the rest. */}
          <span className="hidden @min-[440px]/composer:inline">{current.label}</span>
          <ChevronDown className="size-3.5 opacity-60" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-72">
        <DropdownMenuLabel className="text-2xs font-normal text-muted-foreground">Mode for this chat · Shift+Tab switches</DropdownMenuLabel>
        {MODES.map((m) => (
          <DropdownMenuItem key={m.id} onSelect={() => onChange(m.id)} className="items-start gap-2 py-1.5">
            <m.icon className="mt-0.5 size-3.5 shrink-0" />
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="font-medium">{m.label}</span>
              <span className="text-xs text-muted-foreground">{m.detail}</span>
            </span>
            <Check className={cn('mt-0.5 size-3.5 shrink-0', m.id !== value && 'invisible')} />
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

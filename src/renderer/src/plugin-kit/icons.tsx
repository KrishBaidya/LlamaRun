import { useEffect, useSyncExternalStore } from 'react'
import {
  AlertTriangle,
  Bell,
  Bot,
  Check,
  ChevronRight,
  Circle,
  Clipboard,
  Clock,
  Copy,
  Download,
  ExternalLink,
  File,
  Folder,
  Globe,
  Heart,
  Info,
  Link,
  List,
  Mic,
  MicOff,
  Minus,
  Pause,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Save,
  Search,
  Send,
  Settings,
  Sparkles,
  Square,
  Star,
  Trash2,
  Upload,
  User,
  Volume2,
  VolumeX,
  X,
  Zap,
  type LucideProps
} from 'lucide-react'

type IconComponent = React.ComponentType<LucideProps>

/** Icons plugins commonly use, drawn at once. Any other Lucide name loads the full set the first time it's drawn. */
let iconSet: Record<string, IconComponent> = {
  AlertTriangle,
  Bell,
  Bot,
  Check,
  ChevronRight,
  Circle,
  Clipboard,
  Clock,
  Copy,
  Download,
  ExternalLink,
  File,
  Folder,
  Globe,
  Heart,
  Info,
  Link,
  List,
  Mic,
  MicOff,
  Minus,
  Pause,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Save,
  Search,
  Send,
  Settings,
  Sparkles,
  Square,
  Star,
  Trash2,
  Upload,
  User,
  Volume2,
  VolumeX,
  X,
  Zap
}

const drawn = new Set<() => void>()
const subscribe = (redraw: () => void): (() => void) => {
  drawn.add(redraw)
  return () => drawn.delete(redraw)
}

/** Adds icons to the ones drawn at once. */
export function setIconSet(icons: Record<string, IconComponent>): void {
  iconSet = { ...iconSet, ...icons }
  for (const redraw of drawn) redraw()
}

type AllIcons = typeof import('./allIcons').icons
/** Every Lucide icon by PascalCase name, once loadAllIcons() is done. */
export let allIcons: AllIcons | undefined
let loading: Promise<void> | null = null

export function loadAllIcons(): Promise<void> {
  loading ??= import('./allIcons').then(({ icons }) => {
    allIcons = icons
    setIconSet(icons)
  })
  return loading
}

/** Lucide icon by kebab-case name ("trash-2") or PascalCase name ("Trash2"). Unknown names render nothing. */
export function Icon({ name, ...props }: { name: string } & LucideProps) {
  const key =
    name.includes('-') || name.toLowerCase() === name ? name.replace(/(^|-)([a-z0-9])/g, (_m, _d, c: string) => c.toUpperCase()) : name
  const Component = useSyncExternalStore(subscribe, () => iconSet[key])
  useEffect(() => {
    if (!Component) void loadAllIcons()
  }, [Component])
  return Component ? <Component {...props} /> : null
}

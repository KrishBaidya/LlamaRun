import { realpathSync, statSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import type { PermissionInfo, PluginPermission } from '@shared/types'

/** Everything a plugin can ask for in plugin.json "permissions". Keep in sync with llamarun/_sandbox.py. */
export const PERMISSIONS: Record<PluginPermission, PermissionInfo> = {
  hooks: {
    id: 'hooks',
    label: 'Read and change your messages',
    description: 'Sees every message you send and every reply, and can rewrite or cancel them.',
    risk: 'medium',
    enforced: true
  },
  llm: {
    id: 'llm',
    label: 'Use your AI models',
    description: 'Sends its own prompts to your local or cloud models, using your account.',
    risk: 'low',
    enforced: true
  },
  chats: {
    id: 'chats',
    label: 'Chat with your models in your chats',
    description: 'Sends messages as you, gets the replies (using your MCP tools if it also has that permission), and reads your chats.',
    risk: 'medium',
    enforced: true
  },
  mcp: {
    id: 'mcp',
    label: 'Use your MCP tools',
    description: 'Calls the tools of the MCP servers you have installed.',
    risk: 'medium',
    enforced: true
  },
  tools: {
    id: 'tools',
    label: 'Give your models new tools',
    description: 'Adds its own tools that your models can call in chats, like MCP tools. They run inside the plugin, with its other permissions.',
    risk: 'medium',
    enforced: true
  },
  install: {
    id: 'install',
    label: 'Suggest MCP servers and plugins to install',
    description: 'Browses the MCP directory and asks you to add servers or install plugins. Llama Run shows you exactly what will be added, and nothing is added unless you agree.',
    risk: 'medium',
    enforced: true
  },
  network: {
    id: 'network',
    label: 'Internet access',
    description: 'Connects to servers on the internet, for example to download models.',
    risk: 'medium',
    enforced: true
  },
  subprocess: {
    id: 'subprocess',
    label: 'Run programs',
    description: 'Starts other programs on your computer.',
    risk: 'high',
    enforced: true
  },
  filesystem: {
    id: 'filesystem',
    label: 'Your files',
    description: 'Reads and writes files anywhere you can. Without this, it only sees its own folders.',
    risk: 'high',
    enforced: true
  },
  native: {
    id: 'native',
    label: 'Native code',
    description: 'Calls system libraries directly (ctypes). Native code is not limited by the other permissions.',
    risk: 'high',
    enforced: true
  },
  microphone: {
    id: 'microphone',
    label: 'Microphone',
    description: 'Listens to your microphone.',
    risk: 'medium',
    enforced: false
  },
  clipboard: {
    id: 'clipboard',
    label: 'Clipboard',
    description: 'Reads or changes what you have copied, and pastes it.',
    risk: 'medium',
    enforced: true
  },
  windows: {
    id: 'windows',
    label: 'Your open windows',
    description: 'Sees the titles of your open windows and brings one to the front.',
    risk: 'medium',
    enforced: true
  },
  usage: {
    id: 'usage',
    label: 'Your token usage',
    description: 'Reads how many tokens your chats used, per day and model. Counts only, never what was said.',
    risk: 'low',
    enforced: true
  },
  memory: {
    id: 'memory',
    label: 'Your AI memory',
    description: 'Reads and changes what your models remember about you.',
    risk: 'medium',
    enforced: true
  },
  skills: {
    id: 'skills',
    label: 'Skills',
    description: 'Lists your installed skills and asks to install new ones.',
    risk: 'medium',
    enforced: true
  },
  context: {
    id: 'context',
    label: 'Add context to your chats',
    description: 'Adds its own instructions or live information (what you are working on, the time, your calendar) to every message your models see.',
    risk: 'medium',
    enforced: true
  },
  appearance: {
    id: 'appearance',
    label: 'Change how Llama Run looks',
    description: 'Applies its own theme (CSS) to Llama Run’s windows.',
    risk: 'low',
    enforced: true
  },
  commands: {
    id: 'commands',
    label: 'Add / commands and post in chats',
    description: 'Adds commands you can type in the chat box, like /weather, and posts its own messages (text, images, web previews) in your chats.',
    risk: 'low',
    enforced: true
  },
  renderers: {
    id: 'renderers',
    label: 'Draw code blocks in replies',
    description: 'Draws fenced code blocks of the languages it adds (```chart, say) in your replies as a web page. It sees those blocks, not the rest of the reply.',
    risk: 'low',
    enforced: true
  },
  buttons: {
    id: 'buttons',
    label: 'Add buttons to chats',
    description: 'Adds buttons to messages, the chat box and the chat sidebar. When you click one it gets the chat, and the message or what you typed.',
    risk: 'low',
    enforced: true
  },
  statusbar: {
    id: 'statusbar',
    label: 'Show status in the chat window',
    description: 'Shows small items (text and an icon) next to the chat box, and hears when you click them.',
    risk: 'low',
    enforced: true
  },
  pages: {
    id: 'pages',
    label: 'Add pages to Settings',
    description: 'Adds its own pages to Settings, beyond its settings form.',
    risk: 'low',
    enforced: true
  },
  attachments: {
    id: 'attachments',
    label: 'Add to the attach menu',
    description: 'Adds entries to the chat box’s attach menu. When you pick one it hands back files or text to attach to your message.',
    risk: 'low',
    enforced: true
  },
  search: {
    id: 'search',
    label: 'Show results in the overlay',
    description: 'Sees what you type in the overlay while you type it, and shows its own results under the input box.',
    risk: 'medium',
    enforced: true
  },
  unrestricted: {
    id: 'unrestricted',
    label: 'Full access (older plugin)',
    description:
      'Made for an older version of Llama Run that had no permissions, so it runs without limits: it can use your files, the internet, programs and your messages.',
    risk: 'high',
    enforced: true
  }
}


export function isPermission(value: unknown): value is PluginPermission {
  return typeof value === 'string' && value in PERMISSIONS
}

export function describePermissions(ids: PluginPermission[]): PermissionInfo[] {
  return ids.map((id) => PERMISSIONS[id])
}

/**
 * What a grant also covers. Native code could do anything, so a plugin the user let run it may also use the
 * narrower permissions that replaced what plugins did with it (Llama Run's clipboard and window calls): moving
 * to those asks nothing new.
 */
const IMPLIED: Partial<Record<PluginPermission, PluginPermission[]>> = { native: ['clipboard', 'windows'] }

export function expandGrants(granted: Iterable<PluginPermission>): PluginPermission[] {
  const all = new Set(granted)
  for (const p of [...all]) for (const q of IMPLIED[p] ?? []) all.add(q)
  return [...all]
}

/** Permissions the plugin actually runs with: what it asks for and the user allowed. */
export function effectiveGrants(requested: PluginPermission[], granted: PluginPermission[] | undefined): PluginPermission[] {
  if (!granted) return []
  const allowed = new Set(expandGrants(granted))
  return requested.filter((p) => allowed.has(p))
}

/** True when `grants` allow `permission` (unrestricted allows everything). */
export function allows(grants: Iterable<PluginPermission>, permission: PluginPermission): boolean {
  const set = new Set(grants)
  return set.has('unrestricted') || set.has(permission)
}

/**
 * Files Windows shows rather than runs: documents, images and media that open in a viewer.
 * Anything else (scripts, programs, shortcuts, and whatever an installed app runs, such as .py
 * with the Python Launcher) is running a program, so it needs "subprocess". HTML, SVG and Office
 * files aren't here either: they can load things from the internet when opened.
 */
const SHOWN_WHEN_OPENED =
  /\.(txt|md|markdown|log|csv|tsv|json|xml|yaml|yml|pdf|png|jpe?g|gif|webp|bmp|ico|tiff?|heic|avif|mp3|wav|flac|ogg|oga|m4a|aac|opus|mp4|m4v|mov|webm|mkv|avi|wmv)$/i

/**
 * Files whose usual apps show them without reaching the internet: images, audio, video (not
 * playlists, which list addresses) and plain text. XML isn't: a browser opening it fetches its
 * stylesheet. Nor are PDFs, Markdown, CSV (Excel can fetch) or pages.
 */
const OFFLINE_WHEN_OPENED =
  /\.(txt|log|png|jpe?g|gif|webp|bmp|ico|tiff?|heic|avif|mp3|wav|flac|ogg|oga|m4a|aac|opus|mp4|m4v|mov|webm|mkv|avi)$/i

/** Files whose usual apps show them without reaching the internet (OFFLINE_WHEN_OPENED). */
export function opensOffline(path: string): boolean {
  return OFFLINE_WHEN_OPENED.test(path)
}

/** Documents that open in an app without running anything (though some reach the internet): what the viewer offers to open. */
export function opensAsDocument(path: string): boolean {
  return SHOWN_WHEN_OPENED.test(path) || /\.(html?|svg|rtf|docx?|xlsx?|pptx?|od[tsp]|epub)$/i.test(path)
}

/**
 * Where app.open_path opens a path: in its default app, or, for a plugin without "network", in
 * LlamaRun's viewer, which can't reach the internet. A plugin with "network" could send anything
 * anyway, and one with "subprocess" could run something that does.
 */
export function openTarget(path: string, dataDir: string, grants: PluginPermission[]): { app: string } | { viewer: string } | { denied: string } {
  const network = allows(grants, 'network')
  const subprocess = allows(grants, 'subprocess')
  // Where it may open: what openablePath checks first, its kind aside.
  const real = openablePath(path, dataDir, allows(grants, 'filesystem'), true)
  if (typeof real !== 'string') return real
  if (statSync(real).isDirectory() || subprocess) return { app: real }
  if (network) return SHOWN_WHEN_OPENED.test(real) ? { app: real } : { denied: 'needs the "subprocess" permission to open programs, scripts and other files that run' }
  return OFFLINE_WHEN_OPENED.test(real) ? { app: real } : { viewer: real }
}

const isUnc = (path: string): boolean => /^[\\/]{2}/.test(path)

/** Whether `real`, a UNC path, is on the share that the drive letter `target` starts with is mapped to. */
function onMappedDrive(target: string, real: string): boolean {
  const drive = /^[a-z]:/i.exec(target)?.[0]
  if (!drive) return false
  try {
    const share = realpathSync.native(`${drive}\\`)
    if (!isUnc(share)) return false
    const rel = relative(share.toLowerCase(), real.toLowerCase())
    return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  } catch {
    return false
  }
}

/**
 * Whether a plugin may open `path` in its default app: inside its data folder (checked on the
 * real path, after links and junctions), or anywhere with "filesystem". A folder opens in
 * Explorer and a document in its viewer; anything else would run, so it also needs
 * "subprocess". Returns the real path to open, or why not.
 */
export function openablePath(path: string, dataDir: string, filesystem: boolean, subprocess: boolean): string | { denied: string } {
  const target = resolve(path)
  // UNC and device paths (\\server\share, \\?\, \\.\) and alternate data streams (file.txt:hidden).
  if (/^[\\/]{2}/.test(target) || target.slice(2).includes(':')) {
    return { denied: "can't open network or device paths, or alternate data streams" }
  }
  let real: string
  let folder: boolean
  try {
    real = realpathSync.native(target)
    folder = statSync(real).isDirectory()
  } catch {
    return { denied: `can't open ${path}: it doesn't exist` }
  }
  // A link to a share (a symlink to \\host\share) makes Windows contact that host, sign-in included, like a
  // UNC path. A mapped drive (Z: to \\nas\share) is a connection the user made: what stays on its share is local.
  if (isUnc(real) && !onMappedDrive(target, real)) {
    return { denied: "can't open network or device paths, or alternate data streams" }
  }
  let root: string
  try {
    root = realpathSync.native(dataDir)
  } catch {
    root = resolve(dataDir)
  }
  const rel = relative(root.toLowerCase(), real.toLowerCase())
  // The data folder itself, or anything under it ("..drafts" is a name, not a way out).
  const inside = rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  if (!inside && !filesystem) return { denied: 'can only open files in its data folder without the "filesystem" permission' }
  if (!folder && !SHOWN_WHEN_OPENED.test(real) && !subprocess) {
    return { denied: 'needs the "subprocess" permission to open programs, scripts and other files that run' }
  }
  return real
}

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, delimiter, dirname, extname, join, resolve } from 'node:path'
import { app, nativeImage, type NativeImage } from 'electron'
import type { CommandRule, McpToolInfo, MemoryKind } from '@shared/types'
import { analytics } from '../analytics'
import { auth } from '../auth'
import { documentText } from '../attachments/read'
import { formatHits, readChat, searchChats } from '../chats/search'
import { describeRoutine, routineStore } from '../routines/store'
import { MAX_TOOL_RESULT_CHARS } from '../llm/toolPayload'
import { renderHtml } from './render'
import * as processes from './processes'
import { prepareSandbox, sandboxNote, sandboxOn, spawnSandboxed } from './sandbox'
import { formatPage, globFiles, grepFiles, listDir, SPILLED } from './search'
import { webSearch } from './webSearch'
import { generateImage } from './imageGen'
import type { McpToolResult } from '../mcp/manager'
import type { TextEdit } from '../plugins/textEdits'
import { kindOf, MEMORY_BUDGET, memoryStore } from '../memory/store'
import { isInside as inside, oddPath, pythonExecutable, realPath, userDataPath, within } from '../paths'
import { settings } from '../settings'
import { cut, skillsDir, skillStore, skillWorkspace } from '../skills/store'
import { approvals, askApproval } from './approval'
import { recordChange } from './fileChanges'
import { decide } from './commandRules'
import { ruleWarning } from '@shared/commandRuleWarnings'
import { parseShell } from './shellParse'
import { chatStore } from '../chats/store'
import { performAction, type CoreAction } from '../coreActions'
import { approveToolCall, builtinToolKey } from '../plugins/toolPermissions'

/**
 * Tools Llama Run itself gives the model, next to the MCP servers' and plugins':
 * memory (what it knows about the user), skills (SKILL.md folders it can load
 * and whose Python scripts it can run), and, like Claude Code, reading web
 * pages and running commands (each one approved): the general way to get a task
 * done that no tool covers, and how skills get installed from a README.
 */

const SERVER = 'Llama Run'
const MAX_OUTPUT_CHARS = 16_000
const MAX_PAGE_CHARS = 40_000
/** Lines read_file returns at most per call. */
const READ_LINES = 2000
/** Characters of file read_file returns per call: under what the model is shown of a result, so "read on" survives. */
const READ_PAGE_CHARS = MAX_TOOL_RESULT_CHARS - 1000

const result = (text: string, isError = false): McpToolResult => ({ content: [{ type: 'text', text }], isError })

function str(args: Record<string, unknown>, key: string): string {
  const value = args[key]
  if (typeof value !== 'string' || !value.trim()) throw new Error(`"${key}" is required`)
  return value
}

const tool = (name: string, description: string, properties: Record<string, unknown>, required: string[]): McpToolInfo => ({
  name,
  server: SERVER,
  description,
  inputSchema: { type: 'object', properties, required }
})

const MEMORY_TOOLS: McpToolInfo[] = [
  tool(
    'memory_save',
    'Remember something for later chats. kind "user": a lasting fact about the user (name, job, preferences, projects, people, how they like answers), starting with "User" or their name, e.g. "User prefers metric units"; use "they" or the name, never a guessed he/she. kind "note": something you learned that will help later (a fact about their setup, a convention, a fix that worked). One short entry per call, not details of the current task only. Space is limited; when it is full, merge or remove entries first.',
    {
      text: { type: 'string', description: 'The fact, e.g. "User prefers metric units".' },
      kind: { type: 'string', enum: ['user', 'note'], description: 'Default: user if it starts with "User", otherwise note.' }
    },
    ['text']
  ),
  tool(
    'memory_update',
    'Rewrite a saved memory that is out of date or wrong. Use its id from the memory list.',
    { id: { type: 'string' }, text: { type: 'string', description: 'The corrected fact.' } },
    ['id', 'text']
  ),
  tool(
    'memory_forget',
    'Delete a saved memory (the user asked you to forget it, or it is no longer true). Use its id from the memory list.',
    { id: { type: 'string' } },
    ['id']
  )
]

/** Writing skills, like Hermes' skill_manage: a procedure that worked is kept and improved instead of worked out again. */
const SKILL_WRITE_TOOLS: McpToolInfo[] = [
  tool(
    'skill_create',
    "Save a procedure as a skill, so later chats load it instead of working it out again. The description says when to use it (it decides when the skill is loaded); the body is the instructions in Markdown: the steps, pitfalls you hit, and how to check the result. Saved in the shared skills folder.",
    {
      name: { type: 'string', description: 'Short name, e.g. "lab-report-pdf".' },
      description: { type: 'string', description: 'One line: what it does and when to use it.' },
      body: { type: 'string', description: 'The instructions, in Markdown.' }
    },
    ['name', 'description', 'body']
  ),
  tool(
    'skill_edit',
    "Improve a skill Llama Run made: replace old_string in its SKILL.md with new_string (exact, once unless replace_all). Installed and Claude Code skills can't be changed.",
    {
      skill: { type: 'string' },
      old_string: { type: 'string' },
      new_string: { type: 'string' },
      replace_all: { type: 'boolean' }
    },
    ['skill', 'old_string', 'new_string']
  ),
  tool(
    'skill_write_file',
    'Add or replace a file in a skill Llama Run made, e.g. scripts/make_report.py or templates/report.html.',
    { skill: { type: 'string' }, path: { type: 'string', description: 'Relative to the skill folder.' }, content: { type: 'string' } },
    ['skill', 'path', 'content']
  )
]

const SKILL_TOOLS: McpToolInfo[] = [
  tool(
    'skill_load',
    "Load a skill's instructions (its SKILL.md) and file list. Do this before a task the skill covers.",
    { skill: { type: 'string', description: 'Skill name from the list.' } },
    ['skill']
  ),
  tool(
    'skill_read_file',
    'Read another file a skill ships (a reference doc, template or script), when its SKILL.md points to it.',
    { skill: { type: 'string' }, path: { type: 'string', description: 'Path relative to the skill folder.' } },
    ['skill', 'path']
  ),
  tool(
    'skill_run_script',
    "Run one of a skill's Python scripts and get its exit code, stdout and stderr. The user may be asked to allow it first.",
    {
      skill: { type: 'string' },
      script: { type: 'string', description: 'Script path relative to the skill folder, e.g. "scripts/fill_form.py".' },
      args: { type: 'array', items: { type: 'string' }, description: 'Command-line arguments.' },
      stdin: { type: 'string', description: 'Text piped to the script, if it reads stdin.' }
    },
    ['skill', 'script']
  )
]

/** Needs the user signed in: searches go through the Llama Run server. */
const SEARCH_TOOLS: McpToolInfo[] = [
  tool(
    'web_search',
    'Search the web (Google) for current information: news, prices, versions, facts you are unsure of. Returns an answer drawn from the results with numbered sources; read a source in full with web_fetch.',
    { query: { type: 'string', description: 'What to search for, as you would type it into a search engine.' } },
    ['query']
  ),
  tool(
    'image_generate',
    'Make an image from a description, or edit images (give their paths): a picture, illustration, logo, mockup, or a change to a photo. Saves a PNG and shows it to you, so you can check it and try again.',
    {
      prompt: { type: 'string', description: 'What the image should show (or what to change), in detail.' },
      input_images: { type: 'array', items: { type: 'string' }, description: 'Paths of images to edit or use as references (up to 4).' },
      out: { type: 'string', description: 'Where to save it (.png), absolute or relative. Default: a new file in the working folder.' }
    },
    ['prompt']
  )
]

const SHELL_TOOLS: McpToolInfo[] = [
  tool(
    'web_fetch',
    'Read a web page or file as text, e.g. a README. GitHub repository links return the README.',
    { url: { type: 'string' } },
    ['url']
  ),
  tool(
    'run_command',
    `Run a ${process.platform === 'win32' ? 'PowerShell' : 'shell'} command on the user's computer (run a script you wrote, convert a file, pip install, git clone…) and get its output. It runs until it finishes, however long that takes. The user approves each command. Runs in the skill workspace folder (where skill scripts write files) unless cwd is given. "python" and "pip" are Llama Run's bundled Python.`,
    {
      command: { type: 'string' },
      cwd: { type: 'string', description: 'Working folder (absolute).' },
      background: { type: 'boolean', description: 'Start it and return at once with an id, for a server, watcher or anything long-running; read its output with process_output and end it with process_stop.' }
    },
    ['command']
  ),
  tool(
    'process_output',
    "Read what a background command wrote since you last read it, and whether it's still running. Without id: list this chat's background commands.",
    { id: { type: 'string', description: 'The id run_command gave, e.g. "bg1".' }, all: { type: 'boolean', description: 'Everything kept, not just what is new.' } },
    []
  ),
  tool('process_stop', 'Stop a background command and everything it started.', { id: { type: 'string' } }, ['id'])
]

const FILE_TOOLS: McpToolInfo[] = [
  tool(
    'read_file',
    'Read a file: text and code with numbered lines ("12| …"; the numbers are not part of the file), PDF and Word files as text, images (PNG, JPEG, GIF, WebP, BMP) as the image itself for models that can see. Long files come in pages: pass offset to read on. Relative paths are in the skill workspace folder.',
    {
      path: { type: 'string', description: 'Absolute, or relative to the skill workspace folder.' },
      offset: { type: 'integer', description: 'First line to read (1-based). Default 1.' },
      limit: { type: 'integer', description: `Most lines to read. Default ${READ_LINES}.` }
    },
    ['path']
  ),
  tool(
    'write_file',
    'Write a text file (a script, data, a page…), creating its folder; an existing file is replaced. To change part of a file, use edit_file. Relative paths are in the skill workspace folder.',
    { path: { type: 'string', description: 'Absolute, or relative to the skill workspace folder.' }, content: { type: 'string' } },
    ['path', 'content']
  ),
  tool(
    'edit_file',
    'Change part of a text file: replace old_string, which must appear exactly once (or set replace_all), with new_string. Returns the changed lines.',
    {
      path: { type: 'string', description: 'Absolute, or relative to the skill workspace folder.' },
      old_string: { type: 'string', description: "The exact text to replace, as it is in the file (without read_file's line numbers)." },
      new_string: { type: 'string' },
      replace_all: { type: 'boolean', description: 'Replace every occurrence. Default false.' }
    },
    ['path', 'old_string', 'new_string']
  ),
  tool(
    'file_list',
    'List a folder: subfolders (ending in /) first, then files with their sizes. Relative paths are in the skill workspace folder.',
    {
      path: { type: 'string', description: 'The folder: absolute, or relative to the skill workspace folder. Default: the workspace.' },
      offset: { type: 'integer', description: 'Entries to skip, to read on. Default 0.' }
    },
    []
  ),
  tool(
    'file_glob',
    'Find files by name pattern under a folder, newest first: "*.pdf", "**/*.ts", "src/**/test_*.py", "report.{docx,pdf}". Skips node_modules, .git and similar unless the pattern names them.',
    {
      pattern: { type: 'string' },
      path: { type: 'string', description: 'Folder to search: absolute, or relative to the skill workspace folder. Default: the workspace.' },
      offset: { type: 'integer', description: 'Matches to skip, to read on. Default 0.' }
    },
    ['pattern']
  ),
  tool(
    'file_grep',
    'Search the text of files under a folder for a regular expression; returns "path:line: text" for each matching line. Binary files and files over 5 MB are skipped.',
    {
      pattern: { type: 'string', description: 'A JavaScript regular expression, e.g. "TODO|FIXME" or "def \\w+\\(".' },
      path: { type: 'string', description: 'Folder (or file) to search: absolute, or relative to the skill workspace folder. Default: the workspace.' },
      include: { type: 'string', description: 'Only files matching this glob, e.g. "*.py".' },
      ignore_case: { type: 'boolean' },
      context: { type: 'integer', description: 'Lines to show either side of each match (0-5). Default 0.' },
      offset: { type: 'integer', description: 'Matches to skip, to read on. Default 0.' }
    },
    ['pattern']
  ),
  tool(
    'render_html',
    "Render HTML with Llama Run's built-in Chromium and save it as a PDF (printed like a browser prints; CSS @page sets size and margins, A4 by default) or a PNG of the whole page (returned as an image to models that can see). Give the markup itself or an HTML file. Relative URLs load from the skill workspace folder (or the HTML file's folder); local files load from there and from the chat's attachments.",
    {
      html: { type: 'string', description: 'The markup. Or give file.' },
      file: { type: 'string', description: 'An HTML file to render instead of html.' },
      output: { type: 'string', description: 'Where to save: a .pdf or .png path, absolute or relative to the skill workspace folder.' },
      width: { type: 'integer', description: 'PNG only: page width in pixels (default 1200).' }
    },
    ['output']
  )
]

/** Working with the user on a longer task: a visible plan (Hermes' todo, OpenCode's todowrite) and questions with choices. */
const TASK_TOOLS: McpToolInfo[] = [
  tool(
    'todo_update',
    'Show the user a to-do list for a task with several steps, and keep it current: send the whole list each time, each item with its status.',
    {
      items: {
        type: 'array',
        items: {
          type: 'object',
          properties: { text: { type: 'string' }, status: { type: 'string', enum: ['pending', 'in_progress', 'done'] } },
          required: ['text', 'status']
        }
      }
    },
    ['items']
  ),
  tool(
    'ask_user',
    'Ask the user a question and wait for the answer: they pick one of the options (or type their own when other is true). For a choice only they can make.',
    {
      question: { type: 'string' },
      options: { type: 'array', items: { type: 'string' }, description: '2 to 6 short choices.' },
      other: { type: 'boolean', description: 'Let them type an answer of their own. Default true.' }
    },
    ['question', 'options']
  ),
  tool(
    'wait',
    'Wait a number of seconds (1 to 120) before the next step, for example when a service says to wait before checking a job again. Stopping the reply ends the wait.',
    { seconds: { type: 'number', description: 'How long, 1 to 120.' } },
    ['seconds']
  )
]

/** In a routine's run: the way it reaches the user, who isn't watching. */
const NOTIFY_TOOLS: McpToolInfo[] = [
  tool(
    'notify_user',
    "Show the user a notification about this routine run (it opens the routine's chat). In a quiet routine this is the only way the user hears about the run.",
    { text: { type: 'string', description: 'One or two short sentences.' } },
    ['text']
  )
]

/** Scheduled prompts, like Hermes' cron and OpenCode's /schedule. */
const ROUTINE_TOOLS: McpToolInfo[] = [
  tool(
    'routine_create',
    "Schedule a prompt to run by itself, in its own chat, while Llama Run is open (it stays in the tray); the result shows as a notification. when: \"in 30m\", \"every 2h\", \"daily 9:00\", \"weekdays at 9am\", \"every monday 18:30\", \"2026-11-20 08:00\" or a cron expression. Runs can't ask for approval: commands the user hasn't allowed with a rule are skipped, and computer use is off.",
    {
      prompt: { type: 'string', description: 'What to do each time, written as the user would ask it.' },
      when: { type: 'string' },
      quiet: { type: 'boolean', description: 'Notify only when a run calls notify_user (for checks that usually find nothing). Default false: every run notifies.' }
    },
    ['prompt', 'when']
  ),
  tool('routine_list', "List the user's routines: what, when, and how the last run went.", {}, []),
  tool(
    'routine_update',
    'Pause, resume, remove or run now one of the routines.',
    { id: { type: 'string' }, action: { type: 'string', enum: ['pause', 'resume', 'remove', 'run'] } },
    ['id', 'action']
  )
]

/** Past chats, like Hermes' session_search: how a task went before, without asking the user again. */
const CHAT_TOOLS: McpToolInfo[] = [
  tool(
    'chat_search',
    "Search the user's earlier chats in Llama Run for words or a phrase: what was asked, said and done before. Returns the best-matching message of each chat.",
    { query: { type: 'string' }, limit: { type: 'integer', description: 'Most chats to return (default 8).' } },
    ['query']
  ),
  tool(
    'chat_read',
    'Read messages of an earlier chat found with chat_search, around a message number.',
    { chat: { type: 'string', description: 'The chat id from chat_search.' }, around: { type: 'integer', description: 'Message number to center on.' } },
    ['chat']
  )
]

/** Plugins that improve themselves: read one, then propose a new version for the user to review. */
const PLUGIN_TOOLS: McpToolInfo[] = [
  tool(
    'plugin_source',
    "Read an installed plugin: its files, the permissions it has, and its recent failures (crashes, failed loads, hooks and tools that threw). Read it before changing it with plugin_evolve.",
    { plugin: { type: 'string', description: 'The plugin id or name.' } },
    ['plugin']
  ),
  tool(
    'plugin_evolve',
    "Propose a new version of an installed plugin, to fix what its failures show or add what the user asked for. For small changes give edits (exact text to find, once in the file, and its replacement); for new files or rewrites give the complete new contents in files. Llama Run stages it, bumps the patch version, checks it parses and checks what it could reach (none of it runs first). For a plugin Plugin Creator made, a change that adds no new kind of power or place to reach applies at once, with a line in chat the user can undo; otherwise the user sees the diff to apply or reject. The version it replaces is kept, and put back automatically if the new one doesn't load. New permissions stay off until the user turns them on.",
    {
      plugin: { type: 'string', description: 'The plugin id or name.' },
      goal: { type: 'string', description: 'What the change does, in a few plain words starting lowercase ("bigger digits"). Shown to the user in chat and with the diff.' },
      edits: {
        type: 'array',
        description: 'Changes to existing files: each replaces text that appears exactly once in the file. Cheaper than whole files for small changes.',
        items: {
          type: 'object',
          properties: { file: { type: 'string', description: 'Relative path inside the plugin.' }, find: { type: 'string' }, replace: { type: 'string' } },
          required: ['file', 'find', 'replace']
        }
      },
      files: { type: 'object', additionalProperties: { type: 'string' }, description: 'Relative path inside the plugin -> the complete new file contents (new files, or rewrites).' },
      remove: { type: 'array', items: { type: 'string' }, description: 'Relative paths to delete.' }
    },
    ['plugin', 'goal']
  )
]

/** Opening things on the PC goes through Llama Run's core actions (coreActions): each tool asks on first use, like a plugin tool. */
const OPEN_TOOLS: McpToolInfo[] = [
  tool(
    'open_file',
    'Open a file or folder on the user\'s PC with its default app (a folder opens in File Explorer). Documents, media and folders open; a program, script, macro-enabled Office file, shortcut outside the Start menu or a file of an unknown type asks the user every time.',
    { path: { type: 'string', description: 'The full path.' } },
    ['path']
  ),
  tool(
    'open_url',
    'Open a link in the user\'s browser (http, https or mailto). Other kinds of links ask the user every time.',
    { url: { type: 'string', description: 'The address, such as https://example.com.' } },
    ['url']
  )
]

const INSTALL_TOOLS: McpToolInfo[] = [
  tool('skills_refresh', 'Rescan the Skills folder after installing or changing a skill, and list what is installed.', {}, [])
]

const memoryOn = (): boolean => settings.get('memoryEnabled') !== false
const skillsOn = (): boolean => settings.get('skillsEnabled') !== false

export interface BuiltinOptions {
  /** Offer run_command, web_fetch, read_file and write_file (typed turns only, never plugin-sent ones). */
  shell?: boolean
  /** The user asked to install a skill: say where skills go. */
  install?: boolean
  /** A routine's run: it can't schedule more routines. */
  routine?: boolean
}

export function builtinTools(options: BuiltinOptions = {}): McpToolInfo[] {
  return [
    ...(memoryOn() ? MEMORY_TOOLS : []),
    ...(skillsOn() && skillStore.active().length ? SKILL_TOOLS : []),
    ...(skillsOn() && options.shell ? SKILL_WRITE_TOOLS : []),
    ...(options.shell ? [...SHELL_TOOLS, ...FILE_TOOLS, ...OPEN_TOOLS, ...CHAT_TOOLS, ...TASK_TOOLS] : []),
    ...(options.shell && auth.profile().signedIn ? SEARCH_TOOLS : []),
    ...(options.shell && !options.routine ? ROUTINE_TOOLS : []),
    ...(options.routine ? NOTIFY_TOOLS : []),
    ...(skillsOn() && options.shell ? INSTALL_TOOLS : []),
    ...(options.shell && !options.routine ? PLUGIN_TOOLS : [])
  ]
}

const NAMES = new Set([...NOTIFY_TOOLS, ...SEARCH_TOOLS, ...MEMORY_TOOLS, ...SKILL_TOOLS, ...SKILL_WRITE_TOOLS, ...SHELL_TOOLS, ...FILE_TOOLS, ...OPEN_TOOLS, ...CHAT_TOOLS, ...TASK_TOOLS, ...ROUTINE_TOOLS, ...INSTALL_TOOLS, ...PLUGIN_TOOLS].map((t) => t.name))

export function isBuiltinTool(name: string): boolean {
  return NAMES.has(name)
}

/** Page text without markup, scripts or styles. */
export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|noscript|svg)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>|<\/(p|div|li|h[1-6]|tr|pre)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n\s*\n+/g, '\n\n')
    .trim()
}

async function webFetch(target: string, signal?: AbortSignal): Promise<string> {
  const url = new URL(/^https?:\/\//.test(target) ? target : `https://${target}`)
  const repo = url.hostname === 'github.com' ? url.pathname.split('/').filter(Boolean) : []
  // A repository (or folder) page: its README, as Markdown.
  if (repo.length === 2 || (repo.length > 3 && repo[2] === 'tree')) {
    const [owner, name, , ref, ...path] = repo
    const api = `https://api.github.com/repos/${owner}/${name}/readme${path.length ? `/${path.join('/')}` : ''}${ref ? `?ref=${ref}` : ''}`
    const res = await fetch(api, { headers: { Accept: 'application/vnd.github.raw', 'User-Agent': 'LlamaRun' }, signal })
    if (res.ok) return cut(`README of ${url.href}:\n\n${await res.text()}`, MAX_PAGE_CHARS)
  }
  if (url.hostname === 'github.com' && repo[2] === 'blob') {
    url.hostname = 'raw.githubusercontent.com'
    url.pathname = `/${[...repo.slice(0, 2), ...repo.slice(3)].join('/')}`
  }
  const res = await fetch(url, { headers: { 'User-Agent': 'LlamaRun' }, redirect: 'follow', signal })
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url.href}`)
  const type = res.headers.get('content-type') ?? ''
  const body = await res.text()
  return cut(type.includes('html') ? htmlToText(body) : body, MAX_PAGE_CHARS)
}

/** Largest file read_file takes. */
const MAX_FILE_BYTES = 25 * 1024 * 1024
/** Long edge of images read_file shows the model: enough to read text, small enough to keep requests cheap. */
const IMAGE_EDGE = 1568
const IMAGE_TYPES: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp' }
/** Folders the user let the model read or write in, per chat ("Allow this folder"). */
const allowedFolders = new Map<string, Set<string>>()

function allowFolders(chatId: string, folders: string[]): void {
  allowedFolders.set(chatId, new Set([...(allowedFolders.get(chatId) ?? []), ...folders]))
}

/**
 * Protected places: Llama Run's own data (settings, rules, plugins, chats) and program, Windows and installed
 * programs, the Start menu's Startup folder and PowerShell profiles (they run code on their own), and .git and
 * .ssh folders (hooks, keys). Checked where the path really leads (8.3 names expanded, junctions followed); a path
 * that can't be resolved or that Windows may read another way (trailing dots, streams, devices, network paths)
 * counts as protected.
 */
export function guardedPath(path: string): boolean {
  const real = realPath(path)
  if (!real) return true
  const env = process.env
  const documents = app.getPath('documents')
  const roots = [
    userDataPath(),
    app.isPackaged ? dirname(process.execPath) : '',
    env.SystemRoot ?? env.windir ?? '',
    env.ProgramFiles ?? '',
    env['ProgramFiles(x86)'] ?? '',
    env.ProgramData ?? '',
    env.APPDATA ? join(env.APPDATA, 'Microsoft', 'Windows', 'Start Menu') : '',
    join(documents, 'WindowsPowerShell'),
    join(documents, 'PowerShell')
  ]
  return roots.some((root) => root && within(real, realPath(root) ?? resolve(root))) || real.split(/[\\/]/).some((part) => /^\.(git|ssh|gnupg)$/i.test(part))
}

/** The chat is in Accept edits. */
const acceptsEdits = (chatId: string | undefined): boolean => !!chatId && chatStore.get(chatId)?.permissionMode === 'accept-edits'

/**
 * Puts a chat in Accept edits ("Allow all edits in this chat" on a write card). The chat service replaces this
 * with its own setPermissionMode, so the mode chip updates; it can't be imported here (it imports this file).
 */
let allowAllEdits = (chatId: string): void => {
  const chat = chatStore.get(chatId)
  if (!chat) return
  chat.permissionMode = 'accept-edits'
  delete chat.plan
  chatStore.save(chat, false)
}

/** How "Allow all edits in this chat" switches a chat to Accept edits: the chat service passes its setPermissionMode. */
export function onAllowAllEdits(switcher: (chatId: string) => void): void {
  allowAllEdits = switcher
}

/** A write the chat's mode decides: in the chat's folder and not protected. Manual asks for it; Accept edits doesn't. */
const editInChatFolder = (path: string, project: string | undefined): boolean => !!project && inside(path, project) && !guardedPath(path)

/**
 * Whether a file is the model's own or the user let it in for this chat. Reading: the skill workspace (where
 * scripts and their output go), the chat's attachments, the chat's folder and folders allowed for the chat.
 * Writing: the workspace (the model's scratchpad, like Claude Code's) and allowed folders in every mode, and the
 * chat's folder only in Accept edits, as Claude Code asks before edits in its default mode.
 */
function freeFile(path: string, write: boolean, chatId: string | undefined, project?: string): boolean {
  const own = write ? [skillWorkspace()] : [skillWorkspace(), userDataPath('Attachments'), ...(project ? [project] : [])]
  // Saved tool results are in the workspace too, but only this chat's are its own: other chats' may hold
  // their mail or documents, so reaching them is asked like any of the user's files.
  const spilled = join(skillWorkspace(), SPILLED)
  const othersResults = inside(path, spilled) && !(chatId && inside(path, join(spilled, chatId.replace(/[^\w-]/g, '_'))))
  if (!othersResults && own.some((folder) => inside(path, folder))) return true
  if (write && acceptsEdits(chatId) && editInChatFolder(path, project)) return true
  const allowed = chatId ? allowedFolders.get(chatId) : undefined
  return !!allowed && [...allowed].some((folder) => inside(path, folder))
}

/**
 * Whether the model may write this file without asking (freeFile): the workspace and folders the user allowed in
 * every mode, and the chat's folder in Accept edits, checked where the path really leads (a junction out of the
 * chat's folder asks). Anywhere else asks in every mode, and so do protected and odd paths.
 */
const writeIsFree = (path: string, chatId: string | undefined, project?: string): boolean => !!realPath(path) && freeFile(path, true, chatId, project)

/** Files that aren't free (freeFile) are the user's: they approve them once per folder for the chat. */
async function approveFile(path: string, write: boolean, chatId: string | undefined, folder = false, project?: string, signal?: AbortSignal): Promise<void> {
  if (write ? writeIsFree(path, chatId, project) : freeFile(path, false, chatId, project)) return
  const odd = oddPath(path) ?? (realPath(path) ? null : 'it can’t be resolved')
  // In Manual, an edit in the chat's folder offers what Claude Code does: allow all edits for the rest of the chat.
  const edit = write && !odd && !!chatId && editInChatFolder(path, project)
  const note = odd
    ? ` Windows may take this path somewhere other than it reads (${odd}), so it always asks.`
    : edit
      ? ' It is in the chat’s folder: “Allow all edits in this chat” switches the chat to Accept edits.'
      : write && guardedPath(path)
        ? ' This place holds Windows, programs, keys or Llama Run’s own settings, so it asks in every mode.'
        : write && acceptsEdits(chatId)
          ? ' Accept edits writes without asking only in the chat’s folder, the workspace and folders you allowed.'
          : ''
  const answer = await askApproval(chatId, {
    title: write ? 'Let the model write this file?' : folder ? 'Let the model look through this folder?' : 'Let the model read this file?',
    command: path,
    detail: `${write ? (existsSync(path) ? 'It replaces the file that is there.' : 'A new file.') : folder ? 'File names and matching lines go to the model.' : 'What it contains goes to the model.'}${note}`,
    alwaysLabel: odd || edit ? '' : 'Allow this folder',
    ...(edit ? { chatLabel: 'Allow all edits in this chat' } : {})
  }, signal)
  if (answer === 'deny') throw new Error(`The user didn't allow ${write ? 'writing' : 'reading'} ${path}. Ask them how to continue.`)
  if (answer === 'chat' && edit && chatId) allowAllEdits(chatId)
  if (answer === 'always' && chatId) allowFolders(chatId, [folder ? path : dirname(path)])
}

/** Reads already returned in a reply (path, range -> the file's state then), so an unchanged repeat costs a line, not the file again. */
const recentReads = new Map<string, Map<string, string>>()

async function readFile(pathArg: string, context: ToolContext, offsetArg?: unknown, limitArg?: unknown): Promise<McpToolResult> {
  const path = resolve(baseOf(context), pathArg.trim())
  if (!existsSync(path) || !statSync(path).isFile()) throw new Error(`${path} does not exist`)
  const stat = statSync(path)
  if (stat.size > MAX_FILE_BYTES) throw new Error(`${path} is larger than ${MAX_FILE_BYTES / 1024 / 1024} MB`)
  await approveFile(path, false, context.chatId, false, context.project, context.signal)
  const offset = Math.max(1, Math.floor(Number(offsetArg) || 1))
  const limit = Math.max(1, Math.min(READ_LINES, Math.floor(Number(limitArg) || READ_LINES)))
  const key = `${path}\u0000${offset}\u0000${limit}`
  const state = `${stat.mtimeMs}:${stat.size}`
  let reads = context.messageId ? recentReads.get(context.messageId) : undefined
  if (context.messageId && !reads) {
    recentReads.set(context.messageId, (reads = new Map()))
    // Only replies still running need theirs.
    if (recentReads.size > 20) recentReads.delete(recentReads.keys().next().value!)
  }
  // Said once: asked again, it reads in full, for a sub-agent that never saw the first read or once that result was cleared.
  if (reads?.get(key) === state) {
    reads.delete(key)
    return result(`${path} is unchanged since you read it earlier in this reply. If you no longer have its text, call this again.`)
  }
  const bytes = readFileSync(path)
  const type = IMAGE_TYPES[extname(path).toLowerCase()]
  if (type) {
    const image = nativeImage.createFromBuffer(bytes)
    if (image.isEmpty()) throw new Error(`${path} is not an image Llama Run can open`)
    reads?.set(key, state)
    return imageResult(`${path}: image`, image, type === 'image/jpeg')
  }
  const { text, pages } = await documentText(path, '', bytes)
  reads?.set(key, state)
  return result(numbered(pages ? `${path} (${pages} pages)` : path, text, offset, limit))
}

/**
 * Lines offset..offset+limit-1 numbered, cut on a line boundary to fit what the
 * model is shown of a tool result (MAX_TOOL_RESULT_CHARS), saying where to read on.
 */
export function numbered(path: string, text: string, offset: number, limit: number): string {
  const lines = text.split('\n')
  if (offset > lines.length) return `${path} has ${lines.length} lines; offset ${offset} is past the end.`
  const out: string[] = []
  let size = 0
  let last = offset - 1
  for (let i = offset - 1; i < Math.min(lines.length, offset - 1 + limit); i++) {
    const line = `${i + 1}| ${lines[i]}`
    if (size + line.length > READ_PAGE_CHARS && out.length) break
    out.push(line)
    size += line.length + 1
    last = i + 1
  }
  const more = last < lines.length ? `\n…more: read on with offset ${last + 1}.` : ''
  const range = offset > 1 || more ? ` (lines ${offset}-${last} of ${lines.length})` : ''
  return `${path}${range}\n${out.join('\n')}${more}`
}

/** Paging for the search tools. */
const SEARCH_PAGE = 200
const GREP_PAGE = 100

/** The folder a search tool looks in, approved like a read (once per folder for the chat). */
async function searchRoot(args: Record<string, unknown>, context: ToolContext, fileOk = false): Promise<string> {
  const path = resolve(baseOf(context), typeof args.path === 'string' && args.path.trim() ? args.path.trim() : '.')
  mkdirSync(skillWorkspace(), { recursive: true })
  if (!existsSync(path)) throw new Error(`${path} does not exist`)
  const isDir = statSync(path).isDirectory()
  if (!isDir && !fileOk) throw new Error(`${path} is a file, not a folder`)
  await approveFile(path, false, context.chatId, isDir, context.project, context.signal)
  return path
}

const offsetOf = (args: Record<string, unknown>): number => Math.max(0, Math.floor(Number(args.offset) || 0))

async function searchTool(name: string, args: Record<string, unknown>, context: ToolContext): Promise<McpToolResult> {
  const offset = offsetOf(args)
  if (name === 'file_list') {
    const dir = await searchRoot(args, context)
    return result(formatPage(dir, await listDir(dir, offset, SEARCH_PAGE), offset, `${dir} is empty.`))
  }
  if (name === 'file_glob') {
    const root = await searchRoot(args, context)
    const pattern = str(args, 'pattern')
    return result(formatPage(`Files matching ${pattern} in ${root}, newest first`, await globFiles(root, pattern, offset, SEARCH_PAGE), offset, `No files match ${pattern} in ${root}.`))
  }
  const root = await searchRoot(args, context, true)
  const pattern = str(args, 'pattern')
  const isFile = statSync(root).isFile()
  const page = await grepFiles(isFile ? dirname(root) : root, pattern, {
    include: isFile ? basename(root) : typeof args.include === 'string' && args.include.trim() ? args.include.trim() : undefined,
    ignoreCase: args.ignore_case === true,
    context: Math.floor(Number(args.context) || 0),
    offset,
    limit: GREP_PAGE
  })
  return result(formatPage(`Lines matching /${pattern}/ in ${root}`, page, offset, `Nothing matches /${pattern}/ in ${root}.`))
}

/** What an edit makes of the file as it is now: its new text, where the first change is and how many there are. Throws when it can't be made. */
function applyEdit(path: string, from: string, to: string, all: boolean): { edited: string; to: string; at: number; count: number } {
  const bytes = readFileSync(path)
  const text = bytes.toString('utf8')
  // Written back as UTF-8, a file in another encoding would lose every character that isn't plain ASCII.
  if (!Buffer.from(text, 'utf8').equals(bytes)) throw new Error(`${path} isn't UTF-8 text, so edit_file would damage it. Change it with run_command in its own encoding.`)
  // Models write \n; Windows files often have \r\n.
  if (!text.includes(from) && text.includes('\r\n') && text.includes(from.replace(/\r?\n/g, '\r\n'))) {
    from = from.replace(/\r?\n/g, '\r\n')
    to = to.replace(/\r?\n/g, '\r\n')
  }
  const count = text.split(from).length - 1
  if (!count) throw new Error(`old_string is not in ${path}. Read the file again and copy the text exactly.`)
  if (count > 1 && !all) throw new Error(`old_string appears ${count} times in ${path}. Add surrounding text to make it unique, or set replace_all.`)
  const at = text.indexOf(from)
  return { edited: all ? text.split(from).join(to) : text.slice(0, at) + to + text.slice(at + from.length), to, at, count }
}

async function editFile(args: Record<string, unknown>, context: ToolContext): Promise<McpToolResult> {
  const path = resolve(baseOf(context), str(args, 'path').trim())
  if (!existsSync(path) || !statSync(path).isFile()) throw new Error(`${path} does not exist`)
  const from = typeof args.old_string === 'string' ? args.old_string : ''
  if (!from) throw new Error('old_string is empty; use write_file for a new file')
  const edit = (): ReturnType<typeof applyEdit> => applyEdit(path, from, typeof args.new_string === 'string' ? args.new_string : '', args.replace_all === true)
  // An edit that can't be made fails before the user is asked about it.
  edit()
  await approveFile(path, true, context.chatId, false, context.project, context.signal)
  // Made on the file as it is now: another edit, or the user, may have changed it while the question was open.
  const { edited, to, at, count } = edit()
  recordChange(context.chatId, context.messageId, path)
  writeFileSync(path, edited, 'utf8')
  // The first change with a few lines either side, so the model sees it landed without reading the file again.
  const first = edited.slice(0, at).split('\n').length
  const changed = to.split('\n').length
  return result(`Edited ${path} (${count > 1 ? `${count} replacements` : '1 replacement'}).\n${numbered(path, edited.replace(/\r\n/g, '\n'), Math.max(1, first - 3), changed + 6).split('\n').slice(1).join('\n')}`)
}

/** An image for the model, scaled down to IMAGE_EDGE, after a line saying what it is. */
function imageResult(label: string, image: NativeImage, jpeg = false): McpToolResult {
  const { width, height } = image.getSize()
  const scale = Math.min(1, IMAGE_EDGE / Math.max(width, height))
  const shown = scale < 1 ? image.resize({ width: Math.round(width * scale), height: Math.round(height * scale), quality: 'best' }) : image
  const data = (jpeg ? shown.toJPEG(90) : shown.toPNG()).toString('base64')
  const size = scale < 1 ? ` (shown at ${shown.getSize().width}×${shown.getSize().height})` : ''
  return { content: [{ type: 'text', text: `${label}, ${width}×${height} px${size}` }, { type: 'image', data, mimeType: jpeg ? 'image/jpeg' : 'image/png' }], isError: false }
}

async function render(args: Record<string, unknown>, context: ToolContext): Promise<McpToolResult> {
  const chatId = context.chatId
  const output = resolve(baseOf(context), str(args, 'output').trim())
  const kind = extname(output).toLowerCase() === '.png' ? 'png' : extname(output).toLowerCase() === '.pdf' ? 'pdf' : null
  if (!kind) throw new Error('output must end in .pdf or .png')
  const html = typeof args.html === 'string' && args.html.trim() ? args.html : undefined
  const file = !html && typeof args.file === 'string' && args.file.trim() ? resolve(baseOf(context), args.file.trim()) : undefined
  if (!html && !file) throw new Error('Give html or file')
  if (file) {
    if (!existsSync(file)) throw new Error(`${file} does not exist`)
    await approveFile(file, false, chatId, false, context.project, context.signal)
  }
  await approveFile(output, true, chatId, false, context.project, context.signal)
  mkdirSync(skillWorkspace(), { recursive: true })
  const width = typeof args.width === 'number' && args.width >= 200 && args.width <= 4000 ? Math.round(args.width) : undefined
  const out = await renderHtml({ html, file, base: baseOf(context), folders: [skillWorkspace(), userDataPath('Attachments'), ...(context.project ? [context.project] : [])] }, kind, width)
  mkdirSync(dirname(output), { recursive: true })
  recordChange(context.chatId, context.messageId, output)
  if (out.kind === 'pdf') {
    writeFileSync(output, out.bytes)
    return result(`Saved a ${out.pages}-page PDF to ${output}`)
  }
  writeFileSync(output, out.image.toPNG())
  return imageResult(`Saved ${output}${out.cut ? ' (cut at 10000 px tall)' : ''}`, out.image)
}

async function writeFile(pathArg: string, content: string, context: ToolContext): Promise<McpToolResult> {
  const path = resolve(baseOf(context), pathArg.trim())
  await approveFile(path, true, context.chatId, false, context.project, context.signal)
  mkdirSync(dirname(path), { recursive: true })
  recordChange(context.chatId, context.messageId, path)
  writeFileSync(path, content, 'utf8')
  return result(`Wrote ${Buffer.byteLength(content, 'utf8')} bytes to ${path}`)
}

/** Command patterns allowed for the rest of a chat ("Allow for this chat"). */
const chatRules = new Map<string, string[]>()

/** The user's command rules, with the old exact-command list moved in on first use. */
export function commandRules(): CommandRule[] {
  const rules = settings.get('commandRules') ?? []
  const legacy = settings.get('allowedCommands') ?? []
  if (!legacy.length) return rules
  const moved = [...rules, ...legacy.filter((c) => !rules.some((r) => r.pattern === c)).map((pattern) => ({ pattern, effect: 'allow' as const }))]
  settings.set({ commandRules: moved, allowedCommands: [] })
  return moved
}

/** The environment commands and scripts run in: "python" and "pip" are the bundled Python, output is UTF-8. */
export function commandEnv(): NodeJS.ProcessEnv {
  const python = dirname(pythonExecutable())
  const path = [python, join(python, 'Scripts'), process.env.PATH ?? process.env.Path ?? ''].join(delimiter)
  return { ...process.env, PATH: path, Path: path, PYTHONIOENCODING: 'utf-8', GIT_TERMINAL_PROMPT: '0' }
}

/** image_generate: reads the inputs (approved like reads), asks the server, saves the PNG (approved like a write) and shows it. */
async function imageTool(args: Record<string, unknown>, context: ToolContext): Promise<McpToolResult> {
  const prompt = str(args, 'prompt')
  const paths = (Array.isArray(args.input_images) ? args.input_images.map(String) : []).slice(0, 4)
  const inputs: { data: string; mediaType: string }[] = []
  for (const p of paths) {
    const path = resolve(baseOf(context), p.trim())
    const type = IMAGE_TYPES[extname(path).toLowerCase()]
    if (!type || !existsSync(path)) throw new Error(`${path} is not an image file`)
    await approveFile(path, false, context.chatId, false, context.project, context.signal)
    // Sent as PNG or JPEG, scaled to a sensible size.
    const image = nativeImage.createFromPath(path)
    if (image.isEmpty()) throw new Error(`${path} is not an image Llama Run can open`)
    const { width, height } = image.getSize()
    const scale = Math.min(1, 2048 / Math.max(width, height))
    const sized = scale < 1 ? image.resize({ width: Math.round(width * scale), height: Math.round(height * scale), quality: 'best' }) : image
    inputs.push({ data: sized.toPNG().toString('base64'), mediaType: 'image/png' })
  }
  const outArg = typeof args.out === 'string' && args.out.trim() ? args.out.trim() : `image-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.png`
  const out = resolve(baseOf(context), extname(outArg) ? outArg : `${outArg}.png`)
  await approveFile(out, true, context.chatId, false, context.project, context.signal)
  const made = await generateImage(prompt, inputs, await auth.validToken())
  const image = nativeImage.createFromBuffer(made.bytes)
  if (image.isEmpty()) throw new Error('The image that came back could not be read')
  mkdirSync(dirname(out), { recursive: true })
  recordChange(context.chatId, context.messageId, out)
  writeFileSync(out, extname(out).toLowerCase() === '.jpg' || extname(out).toLowerCase() === '.jpeg' ? image.toJPEG(92) : image.toPNG())
  return imageResult(`Saved ${out}${made.text ? ` (the model said: ${made.text.slice(0, 300)})` : ''}`, image)
}

/** The status line and the newest output, when there is more than the model is shown. */
function cutTail(text: string): string {
  if (text.length <= MAX_OUTPUT_CHARS) return text
  const nl = text.indexOf('\n')
  return `${text.slice(0, nl)}\n…(older output cut)…\n${text.slice(-(MAX_OUTPUT_CHARS - nl - 30))}`
}

/**
 * Asks for a command unless the user's rules allow every command in it (read by PowerShell's own parser) and it
 * writes files only where writes are free; throws when it may not run. Terminal windows (coreActions) ask here too.
 */
export async function approveCommand(command: string, cwd: string, chatId: string | undefined, background: boolean, writable?: string[], base?: string, signal?: AbortSignal): Promise<void> {
  const rules = commandRules()
  const decision = decide(command, await parseShell(command), rules, {
    chatAllowed: chatId ? chatRules.get(chatId) : undefined,
    cwd,
    canWrite: (path) => writeIsFree(path, chatId, base)
  })
  if (decision.effect === 'allow') return
  if (decision.effect === 'deny') throw new Error(`Not run: the user's rule "${decision.rule}" blocks it. Ask them how to continue.`)
  // Running it would only print the same error.
  if (decision.effect === 'invalid') throw new Error(`Not run: PowerShell can't parse this command: ${decision.error}. Fix it and run it again.`)
  // What "always" and "this chat" would allow from now on: each command (and subcommand) not yet allowed, like "python *".
  const { hardline, opaque, reasons, rules: proposed, writes } = decision
  // Network paths are never allowed for the chat: looking one up can send the user's Windows sign-in there.
  const known = writes.filter((w) => w && !oddPath(w))
  const warnings = proposed.map(ruleWarning).filter(Boolean)
  const why = hardline
    ? `It ${hardline}, so it always asks.`
    : [
        writes.length ? `It writes ${writes.map((w) => w || 'a file named only as it runs').join(', ')}.` : '',
        opaque ? `It always asks: ${(reasons?.length ? reasons : ['part of it is a command named only as it runs']).join('; ')}.` : '',
        warnings.length ? `Careful with Always allow: ${warnings.join(' ')}` : '',
        background ? 'It keeps running until it ends, the model stops it, or the chat is deleted.' : '',
        writable ? sandboxNote(writable) : ''
      ]
        .filter(Boolean)
        .join(' ')
  const answer = await askApproval(chatId, {
    title: background ? 'Start this command in the background?' : 'Run this command on your computer?',
    command,
    detail: `In ${cwd}.${why ? ` ${why}` : ''}`,
    alwaysLabel: hardline || opaque || !proposed.length ? '' : `Always allow ${proposed.join(', ')}`,
    ...(hardline || opaque || !(proposed.length || known.length) ? {} : { chatLabel: 'Allow for this chat' })
  }, signal)
  if (answer === 'deny') throw new Error('The user denied this command. Ask them how to continue.')
  // Saying yes for good or for the chat lets it write in those folders for the rest of the chat.
  if ((answer === 'always' || answer === 'chat') && chatId && known.length) allowFolders(chatId, known.map((w) => dirname(w)))
  if (answer === 'always' && proposed.length) settings.set({ commandRules: [...commandRules(), ...proposed.map((pattern) => ({ pattern, effect: 'allow' as const }))] })
  if (answer === 'chat' && chatId) chatRules.set(chatId, [...(chatRules.get(chatId) ?? []), ...proposed])
}

async function runCommand(command: string, cwdArg?: string, chatId?: string, background = false, base = skillWorkspace(), signal?: AbortSignal): Promise<string> {
  const cwd = resolve(base, cwdArg?.trim() || '.')
  mkdirSync(skillsDir(), { recursive: true })
  mkdirSync(skillWorkspace(), { recursive: true })
  if (!existsSync(cwd)) throw new Error(`${cwd} does not exist`)
  if (background && !chatId) throw new Error('Background commands need a chat')
  // Sandboxed, a command may change files only in the workspace and the chat's folder.
  const writable = sandboxOn() ? [...new Set([skillWorkspace(), base])] : undefined
  await approveCommand(command, cwd, chatId, background, writable, base, signal)
  if (writable) await prepareSandbox(writable)
  if (background) {
    const p = processes.startBackground(chatId!, command, cwd, commandEnv(), Boolean(writable))
    // A moment for it to fail fast or print its first lines (a URL, a port).
    await new Promise((r) => setTimeout(r, 1500))
    return `Started ${p.id} in the background. ${processes.output(chatId, p.id)}`
  }
  const [shell, args] =
    process.platform === 'win32'
      ? ['powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command]]
      : ['/bin/sh', ['-c', command]]
  if (signal?.aborted) throw new Error('Stopped')
  // It runs until it ends, however long that takes; stopping the reply ends it (and what it started).
  return new Promise((done, fail) => {
    const proc = writable ? spawnSandboxed(command, cwd, commandEnv()) : spawn(shell, args, { cwd, windowsHide: true, env: commandEnv() })
    let out = ''
    let stopped = false
    const stop = (): void => {
      stopped = true
      processes.killTree(proc)
    }
    signal?.addEventListener('abort', stop, { once: true })
    // Decoded as a stream: a character split over two chunks stays one.
    proc.stdout?.setEncoding('utf8').on('data', (d: string) => (out += d))
    proc.stderr?.setEncoding('utf8').on('data', (d: string) => (out += d))
    proc.on('error', (e) => {
      signal?.removeEventListener('abort', stop)
      fail(e)
    })
    proc.on('close', (code) => {
      signal?.removeEventListener('abort', stop)
      // All of it: a long result is saved to a file and shown as its start and end (chats/spill.ts).
      done(`exit code: ${code}\n${out.trim()}${stopped ? '\n(stopped)' : ''}`)
    })
    proc.stdin?.end()
  })
}

/** What routine runs asked to tell the user (notify_user), per chat, until the run ends. */
const notices = new Map<string, string[]>()

/** The notifications a routine run asked for, taken once it ends. */
export function takeNotices(chatId: string): string[] {
  const list = notices.get(chatId) ?? []
  notices.delete(chatId)
  return list
}

/** The chat a tool call comes from, so questions to the user appear in it. */
export interface ToolContext {
  chatId?: string
  /** The reply the call belongs to. */
  messageId?: string
  /** The chat's project folder: where relative paths and commands start, and the model's to read and write. */
  project?: string
  /** The reply's stop signal (wait ends early when it fires). */
  signal?: AbortSignal
}

/** Where relative paths and commands start: the chat's project folder, else the skill workspace. */
const baseOf = (context: ToolContext): string => context.project ?? skillWorkspace()

export async function callBuiltinTool(name: string, args: Record<string, unknown>, context: ToolContext = {}): Promise<McpToolResult> {
  // The tool's fixed name only (memory_save, skill_load, web_fetch...), never its arguments.
  analytics.track('builtin_tool_used', { tool: name })
  try {
    switch (name) {
      case 'memory_save': {
        const kind = args.kind === 'user' || args.kind === 'note' ? args.kind : undefined
        const item = memoryStore.add(str(args, 'text'), 'model', kind)
        return result(`Saved memory ${item.id}: ${item.text}`)
      }
      case 'memory_update': {
        const item = memoryStore.update(str(args, 'id'), str(args, 'text'), 'model')
        return result(`Updated memory ${item.id}: ${item.text}`)
      }
      case 'memory_forget':
        return memoryStore.remove(str(args, 'id')) ? result('Forgotten.') : result(`No memory with id ${String(args.id)}`, true)
      case 'skill_load':
        return result(skillStore.load(str(args, 'skill')))
      case 'skill_read_file':
        return result(skillStore.readFile(str(args, 'skill'), str(args, 'path')))
      case 'skill_run_script': {
        const list = Array.isArray(args.args) ? args.args.map(String) : []
        const stdin = typeof args.stdin === 'string' ? args.stdin : undefined
        return result(await skillStore.runScript(str(args, 'skill'), str(args, 'script'), list, stdin, context.chatId, context.signal))
      }
      case 'notify_user': {
        if (!context.chatId) throw new Error('There is no routine run to notify about')
        const list = notices.get(context.chatId) ?? []
        list.push(str(args, 'text').trim().slice(0, 300))
        notices.set(context.chatId, list)
        return result('The user will get the notification when this run ends.')
      }
      case 'routine_create': {
        const routine = routineStore.add(str(args, 'prompt'), str(args, 'when'), undefined, args.quiet === true)
        return result(`Scheduled ${describeRoutine(routine)}.`)
      }
      case 'routine_list': {
        const list = routineStore.list()
        return result(list.length ? list.map(describeRoutine).join('\n') : 'No routines yet.')
      }
      case 'routine_update': {
        const action = String(args.action)
        if (!['pause', 'resume', 'remove', 'run'].includes(action)) throw new Error('action is pause, resume, remove or run')
        return result(routineStore.act(str(args, 'id'), action as 'pause' | 'resume' | 'remove' | 'run'))
      }
      case 'wait': {
        const seconds = Math.min(120, Math.max(1, Number(args.seconds) || 1))
        const started = Date.now()
        await new Promise<void>((done) => {
          const timer = setTimeout(done, seconds * 1000)
          context.signal?.addEventListener('abort', () => (clearTimeout(timer), done()), { once: true })
        })
        if (context.signal?.aborted) return result('Stopped while waiting.', true)
        return result(`Waited ${Math.round((Date.now() - started) / 1000)} seconds.`)
      }
      case 'todo_update': {
        // The list itself is drawn from this call's arguments in the chat; the model just needs to know it landed.
        const items = Array.isArray(args.items) ? (args.items as { status?: string }[]) : []
        return result(`To-do list updated: ${items.filter((i) => i.status === 'done').length} of ${items.length} done.`)
      }
      case 'ask_user': {
        if (!context.chatId) throw new Error('There is no chat to ask in')
        const options = (Array.isArray(args.options) ? args.options.map(String) : []).filter((o) => o.trim()).slice(0, 6)
        const answer = await approvals.question(context.chatId, str(args, 'question'), options, args.other !== false)
        return result(answer === null ? 'The user dismissed the question without answering.' : `The user answered: ${answer}`)
      }
      case 'chat_search': {
        const query = str(args, 'query')
        const limit = Math.max(1, Math.min(20, Math.floor(Number(args.limit) || 8)))
        return result(formatHits(query, searchChats(query, { exclude: context.chatId, limit })))
      }
      case 'chat_read':
        return result(readChat(str(args, 'chat'), typeof args.around === 'number' ? args.around : undefined))
      case 'skill_create': {
        const skill = skillStore.create(str(args, 'name'), str(args, 'description'), str(args, 'body'))
        return result(`Saved the skill ${skill.name} in ${skill.folder}. Later chats see it in their skill list.`)
      }
      case 'skill_edit':
        return result(skillStore.edit(str(args, 'skill'), str(args, 'old_string'), typeof args.new_string === 'string' ? args.new_string : '', args.replace_all === true))
      case 'skill_write_file':
        return result(skillStore.writeSkillFile(str(args, 'skill'), str(args, 'path'), typeof args.content === 'string' ? args.content : ''))
      case 'image_generate':
        return await imageTool(args, context)
      case 'web_search':
        return result(await webSearch(str(args, 'query'), await auth.validToken()))
      case 'web_fetch':
        return result(await webFetch(str(args, 'url'), context.signal))
      case 'read_file':
        return await readFile(str(args, 'path'), context, args.offset, args.limit)
      case 'write_file':
        return await writeFile(str(args, 'path'), typeof args.content === 'string' ? args.content : '', context)
      case 'edit_file':
        return await editFile(args, context)
      case 'render_html':
        return await render(args, context)
      case 'file_list':
      case 'file_glob':
      case 'file_grep':
        return await searchTool(name, args, context)
      case 'open_file':
      case 'open_url': {
        const action: CoreAction = name === 'open_file' ? { kind: 'open_path', path: resolve(baseOf(context), str(args, 'path').trim()) } : { kind: 'open_url', url: str(args, 'url').trim() }
        await approveToolCall({ key: builtinToolKey(name), tool: name, owner: 'Llama Run' }, args, context)
        return result(String(await performAction(action, { caller: 'model', chatId: context.chatId, signal: context.signal })))
      }
      case 'run_command':
        return result(await runCommand(str(args, 'command'), typeof args.cwd === 'string' ? args.cwd : undefined, context.chatId, args.background === true, baseOf(context), context.signal))
      case 'process_output':
        return result(
          typeof args.id === 'string' && args.id.trim() ? cutTail(processes.output(context.chatId, args.id.trim(), args.all === true)) : processes.list(context.chatId)
        )
      case 'process_stop':
        return result(processes.stop(context.chatId, str(args, 'id')))
      case 'plugin_source': {
        const { pluginSource } = await import('../plugins/evolve')
        return result(pluginSource(str(args, 'plugin')))
      }
      case 'plugin_evolve': {
        const { evolvePlugin, findPlugin } = await import('../plugins/evolve')
        let files = args.files && typeof args.files === 'object' && !Array.isArray(args.files) ? (args.files as Record<string, string>) : {}
        if (Array.isArray(args.edits) && args.edits.length) {
          const { applyTextEdits } = await import('../plugins/textEdits')
          files = applyTextEdits(findPlugin(str(args, 'plugin')).folder, args.edits as TextEdit[], files)
        }
        const remove = Array.isArray(args.remove) ? args.remove.map(String) : []
        return result(await evolvePlugin({ plugin: str(args, 'plugin'), goal: str(args, 'goal'), files, remove }, context.chatId, context.signal))
      }
      case 'skills_refresh': {
        skillStore.changed()
        const skills = skillStore.list()
        return result(
          skills.length
            ? `Skills folder: ${skillsDir()}\n${skills.map((s) => `- ${s.name} (${s.id})${s.enabled ? '' : ' [off]'}: ${s.description}`).join('\n')}`
            : `No skills in ${skillsDir()} yet. Each skill needs its own folder there with a SKILL.md inside.`
        )
      }
    }
    return result(`Unknown tool ${name}`, true)
  } catch (err) {
    return result((err as Error).message, true)
  }
}

/** The part of the system prompt Llama Run adds to every turn: memories and the skill list. */
/** Skill descriptions in the system prompt are kept short: with many skills installed they add up fast. */
const MAX_SKILL_DESCRIPTION = 250

function shorten(text: string): string {
  return text.length <= MAX_SKILL_DESCRIPTION ? text : `${text.slice(0, MAX_SKILL_DESCRIPTION - 1).trimEnd()}…`
}

export function builtinInstructions(options: BuiltinOptions = {}): string {
  const parts: string[] = [
    [
      '## How replies look',
      'The chat renders GitHub-flavored Markdown: headings, bold, links, lists, tables, `inline code` and fenced code blocks with syntax highlighting and a copy button.',
      'Put code, commands, file contents and logs in fenced blocks with their language (```ts, ```powershell, ```json).',
      'Use lists, tables and short headings when the content has several parts (steps, options, comparisons); answer simple questions and casual messages in plain prose. When the user asks for little or no formatting, use none.',
      'The chat also draws some code blocks instead of printing them: ```mermaid as a diagram, ```svg as a picture, ```html as a live page.',
      'For flowcharts, sequence diagrams, timelines, mind maps and similar, use a ```mermaid block. Use ```html only for something interactive.'
    ].join('\n')
  ]
  if (memoryOn()) {
    const items = memoryStore.list()
    // Each kind with how full it is, so the model knows when to merge before saving more.
    const group = (kind: MemoryKind, title: string): string => {
      const of = items.filter((m) => kindOf(m) === kind)
      return of.length ? `${title} (${memoryStore.used(kind)} of ${MEMORY_BUDGET[kind]} characters; id: entry):\n${of.map((m) => `- ${m.id}: ${m.text}`).join('\n')}` : ''
    }
    parts.push(
      [
        '## Memory',
        'You remember things between chats. Use them when they help, without announcing it.',
        'When the user tells you something lasting about themselves, or asks you to remember something, save it with memory_save. Fix outdated memories with memory_update and delete them with memory_forget when asked. Never save passwords, keys or other secrets.',
        items.length ? [group('user', 'About the user'), group('note', 'Your notes')].filter(Boolean).join('\n') : 'You do not remember anything yet.'
      ].join('\n')
    )
  }
  if (skillsOn()) {
    const skills = skillStore.active()
    const lines = ['## Skills']
    if (skills.length) {
      lines.push(
        'Skills are folders of instructions and scripts for particular tasks. When a request matches one, call skill_load first and follow its instructions; run its Python scripts with skill_run_script.',
        `Files scripts write go to ${skillWorkspace()}. Tell the user where to find them.`,
        'Available skills:',
        // Skills marked disable-model-invocation only run when the user types their /command.
        ...skills.filter((s) => s.modelInvocable).map((s) => `- ${s.name}: ${shorten(s.description) || '(no description)'}`)
      )
    }
    if (lines.length > 1) parts.push(lines.join('\n'))
  }
  if (options.install) parts.push(installNote())
  return parts.join('\n\n')
}

/** For turns that install a skill: where skills go. Kept apart so the rest of the instructions stay the same across turns. */
export function installNote(): string {
  return `To install a skill the user links to: read its README with web_fetch and follow the install steps with run_command, so each skill ends up as its own folder with a SKILL.md inside ${skillsDir()}. Then call skills_refresh and tell the user what was installed.`
}

/** The first message of an "Install with AI" chat. */
export function installBrief(source: string): string {
  return [
    `Install the skill (or skills) from ${source}.`,
    'Read its README with web_fetch and follow its install instructions with run_command.',
    `Each skill must end up as its own folder containing a SKILL.md inside ${skillsDir()}. If the README is written for another app (like Claude Code), adapt its steps to put the skill there instead.`,
    "When you're done, call skills_refresh and tell me what was installed and how to use it."
  ].join('\n')
}

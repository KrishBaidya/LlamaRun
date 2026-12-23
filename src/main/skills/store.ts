import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, extname, join, relative, resolve, sep } from 'node:path'
import type { SkillInfo, SkillLocation, SlashCommand } from '@shared/types'
import { askApproval } from '../assistant/approval'
import { killTree } from '../assistant/processes'
import { readJson } from '../jsonFile'
import { pythonExecutable, userDataPath } from '../paths'
import { pipInstall } from '../python'
import { settings } from '../settings'
import { parseFrontMatter } from './frontMatter'

/**
 * Where skills are installed: the cross-agent folder from the Agent Skills
 * standard (~/.agents/skills), which Codex, Cursor and other agents also read,
 * so a skill installed once works everywhere.
 */
export const skillsDir = (): string => process.env.LLAMARUN_SKILLS_DIR || join(homedir(), '.agents', 'skills')

/** Every folder skills are read from, first match wins when two share a name. */
function skillRoots(): { dir: string; location: SkillLocation }[] {
  return [
    { dir: skillsDir(), location: 'shared' },
    // Claude Code's personal skills, so what you set up there works here too.
    { dir: process.env.LLAMARUN_CLAUDE_SKILLS_DIR || join(homedir(), '.claude', 'skills'), location: 'claude' },
    // Where Llama Run kept skills before it used the shared folder.
    { dir: userDataPath('Skills'), location: 'app' }
  ]
}
/** Where skill scripts run, so the files they write end up in one place the user can open. */
export const skillWorkspace = (): string => userDataPath('SkillWorkspace')

/** Written next to an installed skill's SKILL.md. */
export const SKILL_META = '.llamarun-skill.json'

const SKIP = new Set(['.deps', '.git', '__pycache__', 'node_modules', '.venv', SKILL_META])
const MAX_FILES = 300
const SCRIPT_TIMEOUT_MS = 5 * 60_000
const MAX_OUTPUT_CHARS = 16_000
/** SKILL.md bodies and other files the model reads; longer ones are cut with a note. */
const MAX_READ_CHARS = 40_000

export interface SkillMeta {
  source?: string
  installedAt?: number
  requirementsError?: string
  /** "model": Llama Run's model wrote it, so it may improve it (skill_edit). */
  createdBy?: 'model'
  /**
   * Its scripts arrived from the user's other computer and the user hasn't opened the skill here
   * since: nothing runs them until they do (Open folder in Settings › Skills).
   */
  syncedUnopened?: boolean
}

function listFiles(root: string): string[] {
  const out: string[] = []
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (SKIP.has(entry.name) || out.length >= MAX_FILES) continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else out.push(relative(root, full).split(sep).join('/'))
    }
  }
  walk(root)
  return out.sort()
}

/** Import names whose pip package is called something else. */
const PIP_NAMES: Record<string, string> = {
  fitz: 'pymupdf',
  docx: 'python-docx',
  pptx: 'python-pptx',
  PIL: 'pillow',
  yaml: 'pyyaml',
  cv2: 'opencv-python-headless',
  bs4: 'beautifulsoup4',
  sklearn: 'scikit-learn',
  dateutil: 'python-dateutil'
}

/** The pip package a "No module named 'x'" error asks for, if any. */
export function missingPackage(stderr: string): string | null {
  const m = /ModuleNotFoundError: No module named '([\w.]+)'/.exec(stderr)
  if (!m) return null
  const top = m[1].split('.')[0]
  return PIP_NAMES[top] ?? top
}

/** A skill's name as a /command: lowercase, with hyphens for spaces. */
export function commandName(name: string): string {
  return name.trim().toLowerCase().replace(/[^a-z0-9_:.-]+/g, '-').replace(/^-+|-+$/g, '') || 'skill'
}

/** Splits arguments like a shell: spaces separate them, quotes group them. */
export function splitArguments(args: string): string[] {
  return [...args.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3])
}

/** Fills in $ARGUMENTS and friends; with no placeholder, appends "ARGUMENTS: …" as Claude Code does. */
export function renderArguments(text: string, args: string, declared?: string): string {
  const list = splitArguments(args)
  const names = (declared ?? '').replace(/^\[|\]$/g, '').split(',').map((n) => n.trim()).filter(Boolean)
  let used = false
  const at = (i: number): string => {
    used = true
    return list[i] ?? ''
  }
  let out = text
    .replace(/\$ARGUMENTS\[(\d+)\]/g, (_m, n: string) => at(Number(n)))
    .replace(/\$ARGUMENTS\b/g, () => ((used = true), args))
    .replace(/\$(\d+)\b/g, (_m, n: string) => at(Number(n)))
  for (const [i, name] of names.entries()) {
    if (/^\w+$/.test(name)) out = out.replace(new RegExp(`\\$${name}\\b`, 'g'), () => at(i))
  }
  return !used && args ? `${out}\n\nARGUMENTS: ${args}` : out
}

export function cut(text: string, limit = MAX_READ_CHARS): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}\n…[truncated ${text.length - limit} characters]`
}

/** Reads a small file through `parse`, again only once it has changed on disk. */
function cachedRead<T>(parse: (path: string) => T): (path: string) => T | null {
  const cache = new Map<string, { stamp: string; value: T }>()
  return (path) => {
    const st = statSync(path, { throwIfNoEntry: false })
    if (!st) {
      cache.delete(path)
      return null
    }
    const stamp = `${st.mtimeMs}:${st.size}`
    const known = cache.get(path)
    if (known?.stamp === stamp) return known.value
    const value = parse(path)
    cache.set(path, { stamp, value })
    return value
  }
}

const readHeader = cachedRead((file) => parseFrontMatter(readFileSync(file, 'utf8')).data)
const readMeta = cachedRead((file) => readJson<SkillMeta>(file, {}))

/** Installed skills: Skills/<id>/SKILL.md, looked up again each time (other apps write to these folders too). */
class SkillStore extends EventEmitter<{ changed: [SkillInfo[]] }> {
  /** The skills/ folders of turned-on plugins (set by the plugin host). */
  private pluginRoots: () => { dir: string; plugin: string }[] = () => []

  setPluginRoots(roots: () => { dir: string; plugin: string }[]): void {
    this.pluginRoots = roots
  }

  list(): SkillInfo[] {
    const disabled = settings.get('skillsDisabled') ?? {}
    const trusted = settings.get('skillsTrusted') ?? {}
    const skills = new Map<string, SkillInfo>()
    const roots: { dir: string; location: SkillLocation; plugin?: string }[] = [...skillRoots(), ...this.pluginRoots().map((r) => ({ dir: r.dir, location: 'plugin' as const, plugin: r.plugin }))]
    for (const { dir, location, plugin } of roots) {
      if (!existsSync(dir)) continue
      for (const id of readdirSync(dir)) {
        const folder = join(dir, id)
        const data = skills.has(id) ? null : readHeader(join(folder, 'SKILL.md'))
        if (!data) continue
        const meta = readMeta(join(folder, SKILL_META)) ?? {}
        // Walking the folder is the slow part, and most uses of the list never look at the files.
        let found: string[] | undefined
        const files = (): string[] => (found ??= listFiles(folder))
        const name = data.name || id
        skills.set(id, {
          id,
          name,
          description: [data.description, data.when_to_use].filter(Boolean).join(' ') || '',
          command: commandName(name),
          argumentHint: data['argument-hint'] || undefined,
          userInvocable: data['user-invocable'] !== 'false',
          modelInvocable: data['disable-model-invocation'] !== 'true',
          enabled: !disabled[id],
          trusted: !!trusted[id],
          ...(meta.syncedUnopened ? { unopenedFromSync: true } : {}),
          folder,
          location,
          ...(plugin ? { plugin } : {}),
          source: meta.source,
          installedAt: meta.installedAt,
          requirementsError: meta.requirementsError,
          get scripts() {
            return files().filter((f) => extname(f).toLowerCase() === '.py')
          },
          get files() {
            return files()
          },
          get hasRequirements() {
            return existsSync(join(folder, 'requirements.txt'))
          }
        })
      }
    }
    return [...skills.values()].sort((a, b) => a.name.localeCompare(b.name))
  }

  /** Enabled skills (the model is told about the modelInvocable ones). */
  active(): SkillInfo[] {
    return settings.get('skillsEnabled') === false ? [] : this.list().filter((s) => s.enabled)
  }

  /** Skills the user can run from the chat box, as Claude Code lists them in its / menu. */
  commands(): SlashCommand[] {
    const from: Record<SkillLocation, string> = { shared: 'Skill', claude: 'Skill · Claude Code', app: 'Skill', plugin: 'Skill' }
    return this.active()
      .filter((s) => s.userInvocable)
      .map((s) => ({
        name: s.command,
        description: s.description,
        kind: 'skill' as const,
        plugin: s.plugin ? `Skill · ${s.plugin}` : from[s.location],
        ...(s.argumentHint ? { args: s.argumentHint } : {})
      }))
  }

  /** The enabled skill a typed "/command args" runs, if any. */
  matchCommand(text: string): { skill: SkillInfo; args: string } | null {
    const m = /^\/([\w:.-]+)(?:\s+([\s\S]*))?$/.exec(text.trim())
    if (!m) return null
    const skill = this.active().find((s) => s.userInvocable && s.command === m[1].toLowerCase())
    return skill ? { skill, args: (m[2] ?? '').trim() } : null
  }

  /**
   * What the model gets when the user runs a skill: its SKILL.md (with the
   * same header skill_load gives) with the arguments filled in, the way Claude
   * Code renders $ARGUMENTS, $ARGUMENTS[N], $N and named arguments.
   */
  invoke(skill: SkillInfo, args: string): string {
    const text = this.load(skill.id)
    const { data } = parseFrontMatter(readFileSync(join(skill.folder, 'SKILL.md'), 'utf8'))
    return renderArguments(text, args, data.arguments)
  }

  /** A skill by folder id or by its front-matter name. */
  find(name: string): SkillInfo | undefined {
    const key = name.trim().toLowerCase()
    return this.active().find((s) => s.id.toLowerCase() === key || s.name.toLowerCase() === key)
  }

  private need(name: string): SkillInfo {
    const skill = this.find(name)
    if (!skill) {
      const names = this.active().map((s) => s.name).join(', ') || 'none'
      throw new Error(`No enabled skill called "${name}". Available: ${names}`)
    }
    return skill
  }

  /** A path inside the skill's folder; anything that escapes it is refused. */
  private inside(skill: SkillInfo, path: string): string {
    const full = resolve(skill.folder, path)
    if (full !== skill.folder && !full.startsWith(skill.folder + sep)) throw new Error(`${path} is outside the skill`)
    return full
  }

  /** SKILL.md without its front matter, plus the list of files the skill ships. */
  load(name: string): string {
    const skill = this.need(name)
    const { body } = parseFrontMatter(readFileSync(join(skill.folder, 'SKILL.md'), 'utf8'))
    const others = skill.files.filter((f) => f !== 'SKILL.md')
    return [
      `# Skill: ${skill.name}`,
      `Skill folder: ${skill.folder}`,
      `Scripts run with ${skillWorkspace()} as the working directory, so relative output paths land there.`,
      '',
      cut(body.trim()),
      others.length ? `\nFiles in this skill:\n${others.map((f) => `- ${f}`).join('\n')}` : ''
    ].join('\n')
  }

  readFile(name: string, path: string): string {
    const skill = this.need(name)
    const full = this.inside(skill, path)
    if (!existsSync(full) || !statSync(full).isFile()) throw new Error(`${skill.name} has no file ${path}`)
    return cut(readFileSync(full, 'utf8'))
  }

  /**
   * Runs one of the skill's Python scripts with the bundled interpreter and
   * returns what it printed. Asks the user first unless they trust the skill.
   */
  async runScript(name: string, script: string, args: string[] = [], stdin?: string, chatId?: string, signal?: AbortSignal): Promise<string> {
    const skill = this.need(name)
    const full = this.inside(skill, script)
    if (extname(full).toLowerCase() !== '.py' || !existsSync(full)) {
      throw new Error(`${script} is not a Python script in ${skill.name}. Scripts: ${skill.scripts.join(', ') || 'none'}`)
    }
    // Synced from another computer: the user looks at it here before anything runs it, trusted or not.
    const unopened = (): Error =>
      new Error(`${skill.name} came from the user's other computer, and its scripts don't run here until they open it in Settings › Skills (Open folder). Tell them that.`)
    if (skill.unopenedFromSync) throw unopened()
    // What the user is asked to run is these bytes: if sync (or anything) replaces the script while the
    // question is open, or the skill becomes unopened, the answer doesn't carry over to the new file.
    const revision = (): string => createHash('sha256').update(readFileSync(full)).digest('hex')
    const asked = revision()
    const stillAsked = (): void => {
      if (this.find(skill.id)?.unopenedFromSync) throw unopened()
      if (!existsSync(full) || revision() !== asked) throw new Error(`${script} changed while the user was being asked about it, so it didn't run. Run it again to ask about the new version.`)
    }
    if (!skill.trusted) {
      const answer = await askApproval(chatId, {
        title: `Run a script from the ${skill.name} skill?`,
        command: `python ${relative(skill.folder, full).split(sep).join('/')} ${args.join(' ')}`.trim(),
        detail: `Runs with Llama Run's Python in ${skillWorkspace()}`,
        alwaysLabel: 'Always allow this skill'
      }, signal)
      if (answer === 'deny') throw new Error('The user denied running this script. Ask them what to do instead.')
      if (answer === 'always') this.setTrusted(skill.id, true)
    }
    stillAsked()
    let result = await this.spawnScript(skill, full, args, stdin, signal)
    // Skills written for Claude expect its sandbox's packages (pypdf, openpyxl…). Offer to add the missing one.
    const missing = missingPackage(result.err)
    if (missing) {
      const answer = await askApproval(chatId, {
        title: `Install ${missing} for the ${skill.name} skill?`,
        command: `pip install ${missing}`,
        detail: `The script needs the Python package ${missing}. It is installed into this skill's own folder (prebuilt wheels only), then the script runs again.`,
        alwaysLabel: 'Install and trust this skill'
      }, signal)
      if (answer !== 'deny') {
        if (answer === 'always') this.setTrusted(skill.id, true)
        try {
          await pipInstall(join(skill.folder, '.deps'), [missing], signal)
        } catch (err) {
          const why = (err as Error).message.split('\n').slice(-5).join('\n')
          return cut(`${result.text}\n\nInstalling ${missing} failed:\n${why}`, MAX_OUTPUT_CHARS)
        }
        stillAsked()
        result = await this.spawnScript(skill, full, args, stdin, signal)
      }
    }
    return result.text
  }

  private spawnScript(skill: SkillInfo, full: string, args: string[], stdin?: string, signal?: AbortSignal): Promise<{ text: string; err: string }> {
    if (signal?.aborted) return Promise.reject(new Error('Stopped'))
    const cwd = skillWorkspace()
    mkdirSync(cwd, { recursive: true })
    const paths = [join(skill.folder, '.deps'), skill.folder, process.env.PYTHONPATH].filter(Boolean)
    return new Promise((done, fail) => {
      const proc = spawn(pythonExecutable(), ['-s', full, ...args.map(String)], {
        cwd,
        windowsHide: true,
        env: {
          ...process.env,
          PYTHONPATH: paths.join(delimiter),
          PYTHONIOENCODING: 'utf-8',
          PYTHONUTF8: '1',
          PYTHONNOUSERSITE: '1',
          LLAMARUN_SKILL_DIR: skill.folder
        }
      })
      let out = ''
      let err = ''
      let timedOut = false
      const stop = (): void => killTree(proc)
      const timer = setTimeout(() => {
        timedOut = true
        stop()
      }, SCRIPT_TIMEOUT_MS)
      signal?.addEventListener('abort', stop, { once: true })
      const ended = (): void => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', stop)
      }
      proc.stdout.setEncoding('utf8').on('data', (d: string) => (out += d))
      proc.stderr.setEncoding('utf8').on('data', (d: string) => (err += d))
      // A script that ends without reading its input closes the pipe: not an error.
      proc.stdin.on('error', () => {})
      proc.on('error', (e) => {
        ended()
        fail(e)
      })
      proc.on('close', (code) => {
        ended()
        if (signal?.aborted) return fail(new Error('Stopped'))
        const parts = [`exit code: ${code}`]
        if (out.trim()) parts.push(`stdout:\n${out.trim()}`)
        if (err.trim()) parts.push(`stderr:\n${err.trim()}`)
        if (timedOut) parts.push(`(stopped after ${SCRIPT_TIMEOUT_MS / 60_000} minutes)`)
        done({ text: cut(parts.join('\n\n'), MAX_OUTPUT_CHARS), err })
      })
      proc.stdin.end(stdin ?? '')
    })
  }

  setEnabled(ids: string[], enabled: boolean): SkillInfo[] {
    const disabled = { ...settings.get('skillsDisabled') }
    for (const id of ids) {
      if (enabled) delete disabled[id]
      else disabled[id] = true
    }
    settings.set({ skillsDisabled: disabled })
    return this.changed()
  }

  /** The user opened the skill here: scripts that came from another computer may now run (asking first, as always). */
  markOpened(id: string): void {
    const skill = this.list().find((s) => s.id === id)
    if (!skill?.unopenedFromSync) return
    const path = join(skill.folder, SKILL_META)
    const { syncedUnopened: _s, ...meta } = readJson<SkillMeta>(path, {})
    writeFileSync(path, JSON.stringify(meta, null, 2))
    this.changed()
  }

  setTrusted(id: string, trusted: boolean): void {
    const all = { ...settings.get('skillsTrusted') }
    if (trusted) all[id] = true
    else delete all[id]
    settings.set({ skillsTrusted: all })
    this.changed()
  }

  /** Deletes a skill's folder. Claude Code's own skills are left alone; turn them off instead. */
  remove(id: string): void {
    const skill = this.list().find((s) => s.id === id)
    if (!skill) return
    if (skill.location === 'claude') throw new Error(`${skill.name} belongs to Claude Code. Turn it off here, or remove it from ${skill.folder}.`)
    if (skill.location === 'plugin') throw new Error(`${skill.name} comes with the ${skill.plugin} plugin. Turn it off here, or turn the plugin off.`)
    const root = skillRoots().find((r) => r.location === skill.location)!.dir
    const folder = resolve(skill.folder)
    if (!folder.startsWith(resolve(root) + sep)) throw new Error('Not a skill folder')
    rmSync(folder, { recursive: true, force: true })
    this.setTrusted(id, false)
  }

  /** Tells the app the skills changed, and returns them as they are now. */
  changed(): SkillInfo[] {
    const list = this.list()
    this.emit('changed', list)
    return list
  }

  /**
   * Saves a new skill the model wrote, in the shared skills folder, marked as
   * made by Llama Run so it may improve it later (Hermes' skill_manage).
   */
  create(name: string, description: string, body: string): SkillInfo {
    const id = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64)
    if (!id) throw new Error('Give the skill a name made of letters or digits')
    if (this.list().some((s) => s.id === id)) throw new Error(`A skill called ${id} already exists. Improve it with skill_edit, or pick another name.`)
    const oneLine = description.replace(/\s+/g, ' ').trim()
    if (!oneLine) throw new Error('Give the skill a description: it decides when the skill is loaded')
    const folder = join(skillsDir(), id)
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, 'SKILL.md'), `---\nname: ${id}\ndescription: ${JSON.stringify(oneLine)}\n---\n\n${body.trim()}\n`, 'utf8')
    writeFileSync(join(folder, SKILL_META), JSON.stringify({ source: 'Llama Run', createdBy: 'model', installedAt: Date.now() } satisfies SkillMeta, null, 2))
    this.changed()
    return this.list().find((s) => s.id === id)!
  }

  /** A skill the model may change: only ones Llama Run's model made, never installed or Claude Code skills. */
  private own(name: string): SkillInfo {
    const key = name.trim().toLowerCase()
    const skill = this.list().find((s) => s.id.toLowerCase() === key || s.name.toLowerCase() === key)
    if (!skill) throw new Error(`No skill called "${name}"`)
    if (readJson<SkillMeta>(join(skill.folder, SKILL_META), {}).createdBy !== 'model') {
      throw new Error(`${skill.name} wasn't made by Llama Run, so it isn't changed here. Make a new skill with skill_create instead.`)
    }
    return skill
  }

  /** Replaces one exact passage of a Llama Run skill's SKILL.md (or every one, with all). */
  edit(name: string, from: string, to: string, all = false): string {
    const skill = this.own(name)
    const file = join(skill.folder, 'SKILL.md')
    const text = readFileSync(file, 'utf8')
    if (!from) throw new Error('old_string is empty')
    const count = text.split(from).length - 1
    if (!count) throw new Error(`old_string is not in ${skill.name}'s SKILL.md. Load the skill again and copy the text exactly.`)
    if (count > 1 && !all) throw new Error(`old_string appears ${count} times; add surrounding text to make it unique.`)
    writeFileSync(file, all ? text.split(from).join(to) : text.replace(from, () => to), 'utf8')
    this.changed()
    return `Updated ${skill.name} (${file}).`
  }

  /** Adds or replaces a file in a Llama Run skill: a script, a template, a reference. */
  writeSkillFile(name: string, path: string, content: string): string {
    const skill = this.own(name)
    const full = this.inside(skill, path)
    if (full === join(skill.folder, SKILL_META)) throw new Error(`${SKILL_META} is Llama Run's own file`)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content, 'utf8')
    this.changed()
    return `Wrote ${full}.`
  }
}

export const skillStore = new SkillStore()

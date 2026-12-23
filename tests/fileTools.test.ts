import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import type { ApprovalAnswer, ApprovalRequest } from '../src/shared/types'

const userData = mkdtempSync(join(tmpdir(), 'llamarun-files-'))
const elsewhere = mkdtempSync(join(tmpdir(), 'llamarun-user-'))

/** Just enough of Electron's nativeImage: the bytes stand for a 3000×1500 picture. */
const fakeImage = (width: number, height: number): Record<string, unknown> => ({
  isEmpty: () => false,
  getSize: () => ({ width, height }),
  resize: ({ width: w, height: h }: { width: number; height: number }) => fakeImage(w, h),
  toPNG: () => Buffer.from(`png ${width}x${height}`),
  toJPEG: () => Buffer.from(`jpeg ${width}x${height}`)
})

/** What the fake render window loaded, and the windows still open. */
const rendered: { file: string; html: string }[] = []
let openWindows = 0

vi.mock('electron', async () => {
  const { readFileSync } = await import('node:fs')
  class FakeWindow {
    static getFocusedWindow = (): null => null
    static getAllWindows = (): unknown[] => []
    webContents = {
      id: 7,
      setWindowOpenHandler: () => undefined,
      on: () => undefined,
      executeJavaScript: async (code: string) => (code.includes('scrollHeight') ? 2000 : true),
      printToPDF: async () => Buffer.from('%PDF-1.4 /Type /Pages /Type /Page /Type /Page'),
      capturePage: async () => fakeImage(1200, 2000)
    }
    constructor() {
      openWindows++
    }
    async loadFile(file: string): Promise<void> {
      rendered.push({ file, html: readFileSync(file, 'utf8') })
    }
    setContentSize(): void {}
    destroy(): void {
      openWindows--
    }
  }
  return {
    app: { getPath: () => userData, isPackaged: false, getAppPath: () => '.', getVersion: () => '0' },
    BrowserWindow: FakeWindow,
    dialog: {},
    nativeImage: { createFromBuffer: () => fakeImage(3000, 1500) },
    session: { fromPartition: () => ({ webRequest: { onBeforeRequest: () => undefined }, setPermissionRequestHandler: () => undefined }) }
  }
})

const { builtinTools, callBuiltinTool } = await import('../src/main/assistant/builtins')
const { allowedRequest } = await import('../src/main/assistant/render')
const { changedFiles, undoChanges } = await import('../src/main/assistant/fileChanges')
const { approvals } = await import('../src/main/assistant/approval')
const { chatStore } = await import('../src/main/chats/store')
const { settings } = await import('../src/main/settings')
const { stopParser } = await import('../src/main/assistant/shellParse')
const { guardedPath } = await import('../src/main/assistant/builtins')
const { isInside, realPath } = await import('../src/main/paths')

const { toolResultToText } = await import('../src/main/llm/toolPayload')
const text = (r: Parameters<typeof toolResultToText>[0]): string => toolResultToText(r)

/** Answers the next approval card with `answer`, and records what was asked. */
function answerWith(answer: ApprovalAnswer): ApprovalRequest[] {
  const asked: ApprovalRequest[] = []
  approvals.removeAllListeners('changed')
  approvals.on('changed', (_chat, request) => {
    if (!request) return
    asked.push(request)
    queueMicrotask(() => approvals.answer(request.id, answer))
  })
  return asked
}

afterEach(() => approvals.removeAllListeners('changed'))
afterAll(() => {
  stopParser()
  rmSync(userData, { recursive: true, force: true })
  rmSync(elsewhere, { recursive: true, force: true })
})

describe('file tools', () => {
  it('are offered with the shell tools, in typed turns only', () => {
    expect(builtinTools({ shell: true }).map((t) => t.name)).toEqual(expect.arrayContaining(['read_file', 'write_file']))
    expect(builtinTools({}).map((t) => t.name)).not.toContain('write_file')
  })

  // Seen in a chat: five of seventeen commands failed only on getting a script into a file through PowerShell quoting.
  it('write and read files in the skill workspace without asking', async () => {
    const asked = answerWith('deny')
    const script = 'print("Rs. \\u20b9 480")\nprint(\'done\')\n'
    const wrote = await callBuiltinTool('write_file', { path: 'scripts/make_pdf.py', content: script }, { chatId: 'c1' })
    expect(wrote.isError).toBe(false)
    expect(readFileSync(join(userData, 'SkillWorkspace', 'scripts', 'make_pdf.py'), 'utf8')).toBe(script)
    const read = await callBuiltinTool('read_file', { path: 'scripts/make_pdf.py' }, { chatId: 'c1' })
    expect(text(read)).toContain("print('done')")
    expect(asked).toEqual([])
  })

  it("read the chat's attachments without asking", async () => {
    const asked = answerWith('deny')
    const folder = join(userData, 'Attachments', 'a1')
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, 'notes.txt'), 'attached text')
    expect(text(await callBuiltinTool('read_file', { path: join(folder, 'notes.txt') }, { chatId: 'c1' }))).toContain('attached text')
    expect(asked).toEqual([])
  })

  // Saved tool results sat in the workspace, so any chat could read or search another chat's mail and documents.
  it("read a chat's own saved tool results without asking, but ask for another chat's, and never search them", async () => {
    const results = join(userData, 'SkillWorkspace', '.llamarun-results')
    for (const chat of ['mine', 'theirs']) {
      mkdirSync(join(results, chat), { recursive: true })
      writeFileSync(join(results, chat, 'r.txt'), `secret of ${chat}`)
    }
    const asked = answerWith('deny')
    expect(text(await callBuiltinTool('read_file', { path: join(results, 'mine', 'r.txt') }, { chatId: 'mine' }))).toContain('secret of mine')
    expect(asked).toEqual([])
    expect((await callBuiltinTool('read_file', { path: join(results, 'theirs', 'r.txt') }, { chatId: 'mine' })).isError).toBe(true)
    expect(asked).toHaveLength(1)
    expect(text(await callBuiltinTool('file_grep', { pattern: 'secret of' }, { chatId: 'mine' }))).toMatch(/^Nothing matches/)
  })

  it("ask before touching the user's other files, and remember a folder they allow for the chat", async () => {
    const target = join(elsewhere, 'report.txt')
    let asked = answerWith('deny')
    const denied = await callBuiltinTool('write_file', { path: target, content: 'x' }, { chatId: 'c2' })
    expect(denied.isError).toBe(true)
    expect(asked[0]).toMatchObject({ title: 'Let the model write this file?', command: target })
    expect(existsSync(target)).toBe(false)

    asked = answerWith('always')
    expect((await callBuiltinTool('write_file', { path: target, content: 'v1' }, { chatId: 'c2' })).isError).toBe(false)
    await callBuiltinTool('write_file', { path: join(elsewhere, 'other.txt'), content: 'v2' }, { chatId: 'c2' })
    expect(text(await callBuiltinTool('read_file', { path: target }, { chatId: 'c2' }))).toContain('v1')
    expect(asked).toHaveLength(1)
    // Another chat is asked again.
    asked = answerWith('once')
    await callBuiltinTool('read_file', { path: target }, { chatId: 'c3' })
    expect(asked).toHaveLength(1)
  })

  it('show images to the model, scaled down to a readable size', async () => {
    answerWith('deny')
    writeFileSync(join(userData, 'SkillWorkspace', 'page1.png'), 'not really a png')
    const r = await callBuiltinTool('read_file', { path: 'page1.png' }, { chatId: 'c1' })
    expect(text(r)).toContain('image, 3000×1500 px (shown at 1568×784)')
    expect(r.content[1]).toEqual({ type: 'image', data: Buffer.from('png 1568x784').toString('base64'), mimeType: 'image/png' })
  })

  // Claude makes PDFs by printing HTML with Chromium; Llama Run ships Chromium, so one call does it.
  it('print HTML to a PDF with the built-in Chromium, in one call', async () => {
    answerWith('deny')
    const r = await callBuiltinTool('render_html', { html: '<h1>Total: &#8377;480</h1>', output: 'out/report.pdf' }, { chatId: 'c1' })
    expect(text(r)).toContain('Saved a 2-page PDF to')
    expect(readFileSync(join(userData, 'SkillWorkspace', 'out', 'report.pdf'), 'latin1')).toContain('%PDF')
    // The markup loaded from a file in the workspace (so its relative links work), removed afterwards; the window is closed.
    expect(rendered.at(-1)!.html).toBe('<h1>Total: &#8377;480</h1>')
    expect(rendered.at(-1)!.file.startsWith(join(userData, 'SkillWorkspace'))).toBe(true)
    expect(existsSync(rendered.at(-1)!.file)).toBe(false)
    expect(openWindows).toBe(0)
  })

  it('capture HTML as a PNG and show it to the model', async () => {
    const r = await callBuiltinTool('render_html', { html: '<p>poster</p>', output: 'poster.png' }, { chatId: 'c1' })
    expect(text(r)).toContain('poster.png, 1200×2000 px (shown at 941×1568)')
    expect(r.content[1]).toMatchObject({ type: 'image', mimeType: 'image/png' })
    expect(existsSync(join(userData, 'SkillWorkspace', 'poster.png'))).toBe(true)
  })

  it('refuse outputs that are not .pdf or .png, and need html or a file', async () => {
    expect(text(await callBuiltinTool('render_html', { html: '<p>x</p>', output: 'a.docx' }, { chatId: 'c1' }))).toContain('.pdf or .png')
    expect(text(await callBuiltinTool('render_html', { output: 'a.pdf' }, { chatId: 'c1' }))).toContain('Give html or file')
  })

  it("let a rendered page load only local files from the allowed folders, and only GET the web", () => {
    const folders = [join(userData, 'SkillWorkspace')]
    const local = (p: string): string => pathToFileURL(p).href
    expect(allowedRequest(local(join(userData, 'SkillWorkspace', 'logo.png')), 'GET', folders)).toBe(true)
    expect(allowedRequest(local(join(elsewhere, 'secret.txt')), 'GET', folders)).toBe(false)
    expect(allowedRequest('https://fonts.googleapis.com/css2?family=Inter', 'GET', folders)).toBe(true)
    expect(allowedRequest('https://example.com/collect', 'POST', folders)).toBe(false)
    expect(allowedRequest('data:image/png;base64,AAAA', 'GET', folders)).toBe(true)
  })

  // OpenCode's edit and Hermes' patch: change part of a file without sending all of it again.
  it('edit part of a file: one exact match, or every one with replace_all', async () => {
    answerWith('deny')
    const file = join(userData, 'SkillWorkspace', 'page.html')
    writeFileSync(file, '<h1>Old</h1>\n<p>a</p>\n<p>a</p>\n')
    const r = await callBuiltinTool('edit_file', { path: 'page.html', old_string: '<h1>Old</h1>', new_string: '<h1>New</h1>' }, { chatId: 'c1' })
    expect(readFileSync(file, 'utf8')).toBe('<h1>New</h1>\n<p>a</p>\n<p>a</p>\n')
    expect(text(r)).toContain('1| <h1>New</h1>')
    expect(text(await callBuiltinTool('edit_file', { path: 'page.html', old_string: '<p>a</p>', new_string: '<p>b</p>' }, { chatId: 'c1' }))).toContain('appears 2 times')
    await callBuiltinTool('edit_file', { path: 'page.html', old_string: '<p>a</p>', new_string: '<p>b</p>', replace_all: true }, { chatId: 'c1' })
    expect(readFileSync(file, 'utf8')).toBe('<h1>New</h1>\n<p>b</p>\n<p>b</p>\n')
    expect(text(await callBuiltinTool('edit_file', { path: 'page.html', old_string: 'nope', new_string: 'x' }, { chatId: 'c1' }))).toContain('is not in')
  })

  it('edit Windows files whose lines end in CRLF', async () => {
    const file = join(userData, 'SkillWorkspace', 'win.txt')
    writeFileSync(file, 'one\r\ntwo\r\nthree\r\n')
    await callBuiltinTool('edit_file', { path: 'win.txt', old_string: 'one\ntwo', new_string: 'uno\ndos' }, { chatId: 'c1' })
    expect(readFileSync(file, 'utf8')).toBe('uno\r\ndos\r\nthree\r\n')
  })

  it('edit the file as it is once the user has answered, not as it was before', async () => {
    const file = join(elsewhere, 'shared.txt')
    writeFileSync(file, 'one\ntwo\n')
    approvals.on('changed', (_chat, request) => {
      if (!request) return
      writeFileSync(file, 'zero\none\ntwo\n')
      queueMicrotask(() => approvals.answer(request.id, 'once'))
    })
    await callBuiltinTool('edit_file', { path: file, old_string: 'two', new_string: 'dos' }, { chatId: 'c1' })
    expect(readFileSync(file, 'utf8')).toBe('zero\none\ndos\n')
  })

  it("don't edit a file that isn't UTF-8, which would damage it", async () => {
    const file = join(userData, 'SkillWorkspace', 'latin1.txt')
    const bytes = Buffer.from('caf\u00e9\nend\n', 'latin1')
    writeFileSync(file, bytes)
    expect(text(await callBuiltinTool('edit_file', { path: 'latin1.txt', old_string: 'end', new_string: 'fin' }, { chatId: 'c1' }))).toContain("isn't UTF-8")
    expect(readFileSync(file).equals(bytes)).toBe(true)
  })

  it('read long files a page at a time, and answer a repeat in the same reply with one line', async () => {
    const file = join(userData, 'SkillWorkspace', 'long.txt')
    writeFileSync(file, Array.from({ length: 2500 }, (_, i) => `line ${i + 1}`).join('\n'))
    const first = text(await callBuiltinTool('read_file', { path: 'long.txt' }, { chatId: 'c1', messageId: 'm1' }))
    // A page fits in what the model is shown of a result, and says where to go on.
    expect(first.length).toBeLessThan(16_000)
    expect(first).toMatch(/\(lines 1-\d+ of 2500\)/)
    let page = first
    let offset = 0
    for (let n = 0; n < 10 && /read on with offset (\d+)/.test(page); n++) {
      offset = Number(/read on with offset (\d+)/.exec(page)![1])
      page = text(await callBuiltinTool('read_file', { path: 'long.txt', offset }, { chatId: 'c1', messageId: 'm1' }))
    }
    expect(offset).toBeGreaterThan(1)
    expect(page).toContain('2500| line 2500')
    expect(text(await callBuiltinTool('read_file', { path: 'long.txt' }, { chatId: 'c1', messageId: 'm1' }))).toContain('unchanged since you read it earlier in this reply')
    // Another reply reads it in full again.
    expect(text(await callBuiltinTool('read_file', { path: 'long.txt' }, { chatId: 'c1', messageId: 'm2' }))).toContain('1| line 1')
  })

  // Seen in chats: a card for every python command. "Always allow python *" now covers the next ones.
  it('run commands under a saved rule without asking, and offer "Allow for this chat"', async () => {
    let asked = answerWith('always')
    expect(text(await callBuiltinTool('run_command', { command: 'echo first' }, { chatId: 'r1' }))).toContain('first')
    // echo is an alias, so the rule names the real command.
    expect(asked[0]).toMatchObject({ alwaysLabel: 'Always allow Write-Output *', chatLabel: 'Allow for this chat' })
    asked = answerWith('deny')
    expect(text(await callBuiltinTool('run_command', { command: 'echo second' }, { chatId: 'r2' }))).toContain('second')
    expect(asked).toEqual([])

    asked = answerWith('chat')
    await callBuiltinTool('run_command', { command: 'Get-Date' }, { chatId: 'r3' })
    await callBuiltinTool('run_command', { command: 'Get-Date -Format yyyy' }, { chatId: 'r3' })
    expect(asked).toHaveLength(1)
    // Only for that chat.
    asked = answerWith('once')
    await callBuiltinTool('run_command', { command: 'Get-Date -Format MM' }, { chatId: 'r4' })
    expect(asked).toHaveLength(1)
  }, 30_000)

  it('run a command as long as it takes, until the reply is stopped', async () => {
    answerWith('once')
    const stop = new AbortController()
    const started = Date.now()
    setTimeout(() => stop.abort(), 1500)
    const command = process.platform === 'win32' ? 'Write-Output started; Start-Sleep -Seconds 60' : 'echo started; sleep 60'
    const out = text(await callBuiltinTool('run_command', { command }, { chatId: 'r5', signal: stop.signal }))
    expect(out).toContain('(stopped)')
    expect(Date.now() - started).toBeLessThan(20_000)
  }, 30_000)

  // Asked for in chat: Accept edits, as in Claude Code. Files change without a card inside the folders the chat may
  // use; anywhere else asks, as do guarded places and commands.
  it('in Accept edits, write files without asking only inside the chat folder, the workspace and allowed folders', async () => {
    const project = mkdtempSync(join(tmpdir(), 'llamarun-accept-'))
    const chat = chatStore.create('m')
    chat.permissionMode = 'accept-edits'
    chatStore.save(chat)
    let asked = answerWith('deny')
    const inProject = join(project, 'accepted.txt')
    expect((await callBuiltinTool('write_file', { path: inProject, content: 'hi' }, { chatId: chat.id, project })).isError).toBe(false)
    expect((await callBuiltinTool('edit_file', { path: inProject, old_string: 'hi', new_string: 'hello' }, { chatId: chat.id, project })).isError).toBe(false)
    expect(readFileSync(inProject, 'utf8')).toBe('hello')
    expect(asked).toEqual([])
    // Outside those folders it asks, even in Accept edits.
    const outside = join(elsewhere, 'accepted.txt')
    expect((await callBuiltinTool('write_file', { path: outside, content: 'hi' }, { chatId: chat.id, project })).isError).toBe(true)
    expect(existsSync(outside)).toBe(false)
    // Llama Run's own settings and a .git folder still ask, and so does reading the user's files.
    expect((await callBuiltinTool('write_file', { path: join(userData, 'settings.json'), content: '{}' }, { chatId: chat.id, project })).isError).toBe(true)
    expect((await callBuiltinTool('write_file', { path: join(elsewhere, 'repo', '.git', 'hooks', 'pre-commit'), content: 'x' }, { chatId: chat.id, project })).isError).toBe(true)
    writeFileSync(join(elsewhere, 'private.txt'), 'secret')
    expect((await callBuiltinTool('read_file', { path: join(elsewhere, 'private.txt') }, { chatId: chat.id, project })).isError).toBe(true)
    expect(asked.map((r) => r.title)).toEqual(['Let the model write this file?', 'Let the model write this file?', 'Let the model write this file?', 'Let the model read this file?'])
    // Commands still ask.
    expect((await callBuiltinTool('run_command', { command: 'Get-Random' }, { chatId: chat.id, project })).isError).toBe(true)
    expect(asked).toHaveLength(5)
    // A folder the user allowed is free from then on.
    asked = answerWith('always')
    expect((await callBuiltinTool('write_file', { path: outside, content: 'v1' }, { chatId: chat.id, project })).isError).toBe(false)
    expect((await callBuiltinTool('write_file', { path: join(elsewhere, 'second.txt'), content: 'v2' }, { chatId: chat.id, project })).isError).toBe(false)
    expect(asked).toHaveLength(1)
    rmSync(project, { recursive: true, force: true })
  }, 30_000)

  // Krish: Manual asks before writing in the chat's folder, as Claude Code asks before edits in default mode.
  describe("in the chat's folder", () => {
    const manualChat = (): { id: string; project: string } => {
      const chat = chatStore.create('m')
      chatStore.save(chat)
      return { id: chat.id, project: mkdtempSync(join(tmpdir(), 'llamarun-manual-')) }
    }
    const setMode = (id: string, mode: 'accept-edits' | undefined): void => {
      const chat = chatStore.get(id)!
      chat.permissionMode = mode
      chatStore.save(chat)
    }

    it('Manual asks before write_file, with "Allow all edits in this chat"; Accept edits does not ask', async () => {
      const { id, project } = manualChat()
      let asked = answerWith('deny')
      const file = join(project, 'notes.txt')
      expect((await callBuiltinTool('write_file', { path: file, content: 'x' }, { chatId: id, project })).isError).toBe(true)
      expect(existsSync(file)).toBe(false)
      expect(asked).toHaveLength(1)
      expect(asked[0]).toMatchObject({ title: 'Let the model write this file?', command: file, chatLabel: 'Allow all edits in this chat', alwaysLabel: '' })
      // Reading there stays free.
      writeFileSync(join(project, 'readme.txt'), 'hello')
      expect(text(await callBuiltinTool('read_file', { path: join(project, 'readme.txt') }, { chatId: id, project }))).toContain('hello')
      expect(asked).toHaveLength(1)
      setMode(id, 'accept-edits')
      asked = answerWith('deny')
      expect((await callBuiltinTool('write_file', { path: file, content: 'x' }, { chatId: id, project })).isError).toBe(false)
      expect(asked).toEqual([])
      rmSync(project, { recursive: true, force: true })
    })

    it('"Allow all edits in this chat" switches the chat to Accept edits, and the next write does not ask', async () => {
      const { id, project } = manualChat()
      let asked = answerWith('chat')
      expect((await callBuiltinTool('write_file', { path: join(project, 'a.txt'), content: 'a' }, { chatId: id, project })).isError).toBe(false)
      expect(asked).toHaveLength(1)
      expect(chatStore.get(id)?.permissionMode).toBe('accept-edits')
      asked = answerWith('deny')
      expect((await callBuiltinTool('write_file', { path: join(project, 'b.txt'), content: 'b' }, { chatId: id, project })).isError).toBe(false)
      expect(asked).toEqual([])
      rmSync(project, { recursive: true, force: true })
    })

    // A junction in the chat's folder that leads elsewhere is a write elsewhere: the plain card, no "Allow all edits".
    it('a junction in it that leads elsewhere gets the plain write card', async () => {
      const { id, project } = manualChat()
      const target = mkdtempSync(join(tmpdir(), 'llamarun-target-'))
      symlinkSync(target, join(project, 'linked'), 'junction')
      const asked = answerWith('deny')
      expect((await callBuiltinTool('write_file', { path: join(project, 'linked', 'x.txt'), content: 'x' }, { chatId: id, project })).isError).toBe(true)
      expect(asked).toHaveLength(1)
      expect(asked[0].chatLabel).toBeUndefined()
      expect(asked[0].alwaysLabel).toBe('Allow this folder')
      expect(asked[0].detail).not.toContain('chat’s folder')
      rmSync(project, { recursive: true, force: true })
      rmSync(target, { recursive: true, force: true })
    })

    it('Manual still writes in the workspace and in folders the user allowed without asking', async () => {
      const { id, project } = manualChat()
      let asked = answerWith('deny')
      expect((await callBuiltinTool('write_file', { path: 'scratch/manual.txt', content: 'x' }, { chatId: id })).isError).toBe(false)
      expect(asked).toEqual([])
      const allowed = mkdtempSync(join(tmpdir(), 'llamarun-allowed-'))
      asked = answerWith('always')
      expect((await callBuiltinTool('write_file', { path: join(allowed, 'one.txt'), content: '1' }, { chatId: id, project })).isError).toBe(false)
      asked = answerWith('deny')
      expect((await callBuiltinTool('write_file', { path: join(allowed, 'two.txt'), content: '2' }, { chatId: id, project })).isError).toBe(false)
      expect(asked).toEqual([])
      rmSync(allowed, { recursive: true, force: true })
      rmSync(project, { recursive: true, force: true })
    })

    it('a redirect into it asks in Manual and runs in Accept edits', async () => {
      const { id, project } = manualChat()
      // A rule covers the command, so only the write is left to ask about.
      settings.set({ commandRules: [...settings.get('commandRules'), { pattern: 'Write-Output *', effect: 'allow' }] })
      let asked = answerWith('deny')
      expect((await callBuiltinTool('run_command', { command: 'Write-Output hi > out.txt' }, { chatId: id, project })).isError).toBe(true)
      expect(asked).toHaveLength(1)
      expect(asked[0].detail).toContain(`It writes ${join(project, 'out.txt')}.`)
      expect(existsSync(join(project, 'out.txt'))).toBe(false)
      setMode(id, 'accept-edits')
      asked = answerWith('deny')
      expect((await callBuiltinTool('run_command', { command: 'Write-Output hi > out.txt' }, { chatId: id, project })).isError).toBe(false)
      expect(asked).toEqual([])
      expect(readFileSync(join(project, 'out.txt'), 'utf16le')).toContain('hi')
      rmSync(project, { recursive: true, force: true })
    }, 30_000)
  })

  it('ask before a command redirects into a file outside where writes are free, naming the file', async () => {
    const project = mkdtempSync(join(tmpdir(), 'llamarun-proj-'))
    let asked = answerWith('chat')
    // Into the chat's folder: in Manual the card names the file too.
    await callBuiltinTool('run_command', { command: 'Write-Host -NoNewline; Write-Output inside > inside.txt' }, { chatId: 'w1', project })
    // Windows PowerShell's > writes UTF-16.
    expect(readFileSync(join(project, 'inside.txt'), 'utf16le')).toContain('inside')
    expect(asked).toHaveLength(1)
    expect(asked[0].detail).toContain(`It writes ${join(project, 'inside.txt')}.`)
    // Elsewhere: the card says where, and "Allow for this chat" lets it write there from then on.
    const outside = join(elsewhere, 'redirected.txt')
    await callBuiltinTool('run_command', { command: `Write-Output out > "${outside}"` }, { chatId: 'w1', project })
    expect(asked).toHaveLength(2)
    expect(asked[1]).toMatchObject({ alwaysLabel: '', chatLabel: 'Allow for this chat' })
    expect(asked[1].detail).toContain(`It writes ${outside}.`)
    asked = answerWith('deny')
    await callBuiltinTool('run_command', { command: `Write-Output again >> "${outside}"` }, { chatId: 'w1', project })
    expect(asked).toEqual([])
    expect(readFileSync(outside, 'utf16le')).toContain('again')
    rmSync(project, { recursive: true, force: true })
  }, 30_000)

  it("tell the model at once when PowerShell can't parse a command, without asking", async () => {
    const asked = answerWith('once')
    const out = await callBuiltinTool('run_command', { command: 'cd x && npm run build' }, { chatId: 'p1' })
    expect(out.isError).toBe(true)
    expect(text(out)).toContain("PowerShell can't parse this command")
    expect(asked).toEqual([])
  }, 30_000)

  // OpenCode's snapshots and Hermes' /undo: the user's files go back to how they were before the reply.
  it("keep the user's original before a reply changes it, so undo puts it back and removes new files", async () => {
    answerWith('always')
    const report = join(elsewhere, 'undo-report.txt')
    writeFileSync(report, 'original text\n')
    const ctx = { chatId: 'u1', messageId: 'reply-1' }
    await callBuiltinTool('edit_file', { path: report, old_string: 'original', new_string: 'edited' }, ctx)
    await callBuiltinTool('write_file', { path: report, content: 'rewritten\n' }, ctx)
    const created = join(elsewhere, 'undo-new.txt')
    await callBuiltinTool('write_file', { path: created, content: 'new' }, ctx)
    // The model's own workspace isn't tracked.
    await callBuiltinTool('write_file', { path: 'scratch.py', content: 'print(1)' }, ctx)
    expect(changedFiles('u1', 'reply-1')).toEqual([report, created])
    expect(undoChanges('u1', 'reply-1')).toEqual([report, created])
    expect(readFileSync(report, 'utf8')).toBe('original text\n')
    expect(existsSync(created)).toBe(false)
    expect(changedFiles('u1', 'reply-1')).toEqual([])
  })

  it('say plainly when a file is missing', async () => {
    const r = await callBuiltinTool('read_file', { path: 'nope.txt' }, { chatId: 'c1' })
    expect(r.isError).toBe(true)
    expect(text(r)).toContain('does not exist')
  })
})

// Bug 8: guardedPath compared text, so other spellings of the same place got past it.
describe.runIf(process.platform === 'win32')('paths, checked where they really lead', () => {
  const programFiles = process.env.ProgramFiles ?? 'C:\\Program Files'

  it('expands 8.3 short names before checking', () => {
    const short = join(dirname(programFiles), 'PROGRA~1')
    // Only where the volume keeps short names and PROGRA~1 is Program Files.
    if (!existsSync(short) || realpathSync.native(short).toLowerCase() !== programFiles.toLowerCase()) return
    expect(guardedPath(join(short, 'x', 'evil.dll'))).toBe(true)
    expect(realPath(join(short, 'x.txt'))?.toLowerCase()).toBe(join(programFiles, 'x.txt').toLowerCase())
  })

  it('counts trailing dots or spaces, \\\\?\\ and \\\\.\\ paths, streams, device names and network paths as guarded', () => {
    const windows = process.env.SystemRoot ?? 'C:\\Windows'
    for (const path of [
      `${windows}.\\System32\\evil.dll`,
      `${windows} \\System32\\evil.dll`,
      join(elsewhere, 'notes.txt.'),
      join(elsewhere, 'notes.txt '),
      `\\\\?\\${join(elsewhere, 'x.txt')}`,
      `\\\\.\\${join(elsewhere, 'x.txt')}`,
      `${join(elsewhere, 'x.txt')}:hidden`,
      join(elsewhere, 'CON'),
      join(elsewhere, 'nul.txt'),
      join(elsewhere, 'COM1'),
      '\\\\server\\share\\x.txt',
      '//server/share/x.txt'
    ]) {
      expect(guardedPath(path), path).toBe(true)
      expect(realPath(path), path).toBeNull()
    }
    expect(guardedPath(join(elsewhere, 'plain.txt'))).toBe(false)
  })

  it('follows junctions: a link out of a free folder lands where it points', async () => {
    const project = mkdtempSync(join(tmpdir(), 'llamarun-junction-'))
    const link = join(project, 'linked')
    symlinkSync(userData, link, 'junction')
    expect(guardedPath(join(link, 'settings.json'))).toBe(true)
    expect(isInside(join(link, 'settings.json'), userData)).toBe(true)
    expect(isInside(join(link, 'settings.json'), project)).toBe(false)
    // Writing through it asks, though it is inside the chat's folder as written.
    const asked = answerWith('deny')
    const decoy = join(elsewhere, 'outside-target')
    mkdirSync(decoy, { recursive: true })
    symlinkSync(decoy, join(project, 'out'), 'junction')
    expect((await callBuiltinTool('write_file', { path: join(project, 'out', 'x.txt'), content: 'x' }, { chatId: 'j1', project })).isError).toBe(true)
    expect(asked).toHaveLength(1)
    expect(existsSync(join(decoy, 'x.txt'))).toBe(false)
    rmSync(project, { recursive: true, force: true })
  })

  it('asks before writing a file named another way, even in the chat folder', async () => {
    const project = mkdtempSync(join(tmpdir(), 'llamarun-odd-'))
    const asked = answerWith('deny')
    for (const path of [join(project, 'x.txt.'), `${join(project, 'x.txt')}:stream`, join(project, 'CON')]) {
      expect((await callBuiltinTool('write_file', { path, content: 'x' }, { chatId: 'o1', project })).isError, path).toBe(true)
    }
    expect(asked).toHaveLength(3)
    rmSync(project, { recursive: true, force: true })
  })
})

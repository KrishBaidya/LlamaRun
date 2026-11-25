import { describe, expect, it } from 'vitest'

const { parseFrontMatter } = await import('../src/main/skills/frontMatter')
const { resolveSource } = await import('../src/main/skills/source')
const { missingPackage } = await import('../src/main/skills/store')

describe('SKILL.md front matter', () => {
  it('reads front matter, including folded descriptions', () => {
    const { data, body } = parseFrontMatter('---\nname: pdf\ndescription: >\n  Fill and merge\n  PDF forms.\nlicense: "MIT"\n---\n# PDF\nBody')
    expect(data).toEqual({ name: 'pdf', description: 'Fill and merge PDF forms.', license: 'MIT' })
    expect(body).toBe('# PDF\nBody')
    expect(parseFrontMatter('# No front matter').data).toEqual({})
  })
})

describe('skill install sources', () => {
  it('understands the links and files Claude installs skills from', () => {
    expect(resolveSource('anthropics/skills')).toEqual({ kind: 'github', owner: 'anthropics', repo: 'skills', path: '' })
    expect(resolveSource('https://github.com/anthropics/skills/tree/main/skills/pdf')).toEqual({
      kind: 'github',
      owner: 'anthropics',
      repo: 'skills',
      ref: 'main',
      path: 'skills/pdf'
    })
    expect(resolveSource('https://github.com/o/r/blob/dev/x/SKILL.md')).toMatchObject({ kind: 'github', ref: 'dev', path: 'x' })
    expect(resolveSource('https://gitlab.com/group/proj/-/tree/main/skills/a')).toEqual({
      kind: 'git',
      url: 'https://gitlab.com/group/proj.git',
      ref: 'main',
      path: 'skills/a'
    })
    expect(resolveSource('https://example.com/me/tools.git')).toMatchObject({ kind: 'git', url: 'https://example.com/me/tools.git' })
    expect(resolveSource('https://example.com/skill.zip')).toEqual({ kind: 'zip-url', url: 'https://example.com/skill.zip' })
    expect(resolveSource('https://example.com/raw/SKILL.md')).toEqual({ kind: 'skill-md', url: 'https://example.com/raw/SKILL.md' })
    expect(resolveSource('C:\\skills\\x.zip', { isDir: () => false, isFile: () => true })).toEqual({ kind: 'zip-file', path: 'C:\\skills\\x.zip' })
    expect(resolveSource('C:\\skills\\x', { isDir: () => true, isFile: () => false })).toEqual({ kind: 'folder', path: 'C:\\skills\\x' })
    expect(() => resolveSource('https://example.com/page')).toThrow(/Install with AI/)
  })
})

describe('skill script packages', () => {
  it('names the pip package a script is missing', () => {
    expect(missingPackage("Traceback…\nModuleNotFoundError: No module named 'pypdf'")).toBe('pypdf')
    expect(missingPackage("ModuleNotFoundError: No module named 'docx.shared'")).toBe('python-docx')
    expect(missingPackage('ValueError: nope')).toBeNull()
  })
})

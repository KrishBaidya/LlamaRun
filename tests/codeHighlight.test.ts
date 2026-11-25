import { describe, expect, it } from 'vitest'
import { rehypeCode } from '../src/shared/codeHighlight'

interface Node {
  type: string
  tagName?: string
  value?: string
  properties?: { className?: string[] }
  children?: Node[]
}

const block = (lang: string | null, code: string): Node => ({
  type: 'root',
  children: [
    {
      type: 'element',
      tagName: 'pre',
      children: [{ type: 'element', tagName: 'code', properties: lang ? { className: [`language-${lang}`] } : {}, children: [{ type: 'text', value: code }] }]
    }
  ]
})
const codeOf = (tree: Node): Node => tree.children![0].children![0]
const classesIn = (node: Node): string[] => [...(node.properties?.className ?? []), ...(node.children ?? []).flatMap(classesIn)]
const textIn = (node: Node): string => (node.type === 'text' ? node.value! : (node.children ?? []).map(textIn).join(''))

describe('code highlighting in replies', () => {
  it('highlights a known language, keeping the text', () => {
    const tree = block('python', 'def f(x):\n    return "hi"')
    rehypeCode()(tree)
    expect(classesIn(codeOf(tree))).toEqual(expect.arrayContaining(['hljs', 'hljs-keyword', 'hljs-string']))
    expect(textIn(codeOf(tree))).toBe('def f(x):\n    return "hi"')
  })

  it('knows common aliases like ts and sh', () => {
    const tree = block('ts', 'const a: number = 1')
    rehypeCode()(tree)
    expect(classesIn(codeOf(tree))).toContain('hljs-keyword')
  })

  it('leaves unknown or unlabelled blocks plain instead of guessing', () => {
    for (const lang of ['brainfuck', null]) {
      const tree = block(lang, 'const a = 1')
      rehypeCode()(tree)
      expect(codeOf(tree).children).toEqual([{ type: 'text', value: 'const a = 1' }])
    }
  })
})

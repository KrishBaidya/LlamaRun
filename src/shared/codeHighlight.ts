import { createLowlight } from 'lowlight'
import bash from 'highlight.js/lib/languages/bash'
import c from 'highlight.js/lib/languages/c'
import cpp from 'highlight.js/lib/languages/cpp'
import csharp from 'highlight.js/lib/languages/csharp'
import css from 'highlight.js/lib/languages/css'
import diff from 'highlight.js/lib/languages/diff'
import go from 'highlight.js/lib/languages/go'
import java from 'highlight.js/lib/languages/java'
import javascript from 'highlight.js/lib/languages/javascript'
import json from 'highlight.js/lib/languages/json'
import markdown from 'highlight.js/lib/languages/markdown'
import powershell from 'highlight.js/lib/languages/powershell'
import python from 'highlight.js/lib/languages/python'
import rust from 'highlight.js/lib/languages/rust'
import sql from 'highlight.js/lib/languages/sql'
import typescript from 'highlight.js/lib/languages/typescript'
import xml from 'highlight.js/lib/languages/xml'
import yaml from 'highlight.js/lib/languages/yaml'

/**
 * The languages models write most. A block in another language, or with none,
 * stays plain: no guessing, which was the slow part of highlighting.
 */
const lowlight = createLowlight({ bash, c, cpp, csharp, css, diff, go, java, javascript, json, markdown, powershell, python, rust, sql, typescript, xml, yaml })

interface HastNode {
  type: string
  value?: string
  tagName?: string
  properties?: { className?: unknown }
  children?: HastNode[]
}

const textOf = (node: HastNode): string => (node.type === 'text' ? (node.value ?? '') : (node.children ?? []).map(textOf).join(''))

function highlightCode(code: HastNode): void {
  const classes = Array.isArray(code.properties?.className) ? (code.properties!.className as string[]) : []
  const lang = classes.find((c) => c.startsWith('language-'))?.slice('language-'.length)
  if (!lang || !lowlight.registered(lang)) return
  const tree = lowlight.highlight(lang, textOf(code))
  code.children = tree.children as HastNode[]
  code.properties = { ...code.properties, className: [...classes, 'hljs'] }
}

function walk(node: HastNode, parent: HastNode | null): void {
  if (node.tagName === 'code' && parent?.tagName === 'pre') return highlightCode(node)
  for (const child of node.children ?? []) walk(child, node)
}

/** rehype plugin: highlights fenced code blocks in the languages above. */
export function rehypeCode() {
  return (tree: HastNode): void => walk(tree, null)
}

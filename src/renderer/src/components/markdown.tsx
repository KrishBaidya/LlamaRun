import { memo, useMemo, useState, type ReactNode } from 'react'
import { Check, Copy } from 'lucide-react'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import { mayHaveMath, normalizeMath } from '@shared/mathText'
import { rehypeCode } from '@shared/codeHighlight'
import { cn } from '@/lib/utils'
import { MermaidDiagram, SvgImage } from './Diagram'
import { HtmlPreview, ZoomableImage } from './HtmlPreview'
import { PluginCodeBlock } from './plugins/surfaces'
import { imageLoads } from '@shared/offlineMessage'
import { Tex } from './Tex'

interface HastNode {
  type: string
  value?: string
  tagName?: string
  properties?: { className?: unknown }
  children?: HastNode[]
}

/** The plain text of a hast node (code highlighting splits it into spans). */
function textOf(node: HastNode | undefined): string {
  if (!node) return ''
  if (node.type === 'text') return node.value ?? ''
  return (node.children ?? []).map(textOf).join('')
}

/** A fenced block's language and text. */
function codeOf(pre: HastNode | undefined): { lang: string | undefined; text: string } {
  const code = pre?.children?.find((c) => c.tagName === 'code')
  const classes = Array.isArray(code?.properties?.className) ? (code!.properties!.className as string[]) : []
  return { lang: classes.find((c) => c.startsWith('language-'))?.slice('language-'.length), text: textOf(code) }
}

/** Fenced code a model wrote to be seen: ```html, ```mermaid, or ```svg / an <svg> in ```xml. */
function previewable(pre: HastNode | undefined): { kind: 'html' | 'svg' | 'mermaid'; text: string } | null {
  const { lang, text } = codeOf(pre)
  if (lang === 'html' || lang === 'htm') return { kind: 'html', text }
  if (lang === 'mermaid') return { kind: 'mermaid', text }
  if (lang === 'svg' || ((lang === 'xml' || !lang) && /^\s*<svg[\s>]/i.test(text))) return { kind: 'svg', text }
  return null
}

/** A code block in a reply: a quiet header with its language and a copy button, then the code. */
function CodeFrame({ lang, text, children }: { lang: string | undefined; text: string; children: ReactNode }) {
  const [copied, setCopied] = useState(false)
  return (
    <div className="code-frame overflow-hidden rounded-[12px] border border-(--glass-edge) bg-(--code-background) shadow-[inset_0_1px_0_var(--glass-hl)]">
      <div className="flex h-8 items-center justify-between border-b border-border ps-3 pe-1 font-mono text-[11.5px] text-muted-foreground">
        <span>{lang || 'code'}</span>
        <button
          type="button"
          title="Copy"
          aria-label="Copy code"
          className="grid size-6 place-items-center rounded-md hover:bg-accent hover:text-foreground"
          onClick={() => {
            void navigator.clipboard.writeText(text)
            setCopied(true)
            setTimeout(() => setCopied(false), 1200)
          }}
        >
          {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
        </button>
      </div>
      {children}
    </div>
  )
}

/** The parts of a message; `offline`: one that must not reach the internet (see @shared/offlineMessage). */
function componentsFor(offline: boolean): Components {
  return {
  a: (props) => <a {...props} target="_blank" rel="noreferrer" />,
  // Wide tables scroll inside a rounded frame instead of pushing the reply sideways.
  table: ({ node: _node, ...props }) => (
    <div className="table-frame">
      <table {...props} />
    </div>
  ),
  img: ({ src, alt }) =>
    typeof src === 'string' && src ? (
      imageLoads(src, offline) ? (
        <ZoomableImage src={src} alt={alt} className="my-2 inline-block max-h-96 max-w-full rounded-lg border border-border/60" />
      ) : (
        // Not loaded: a link the user can choose to open.
        <a href={src} target="_blank" rel="noreferrer" title={src}>
          {alt || src}
        </a>
      )
    ) : null,
  // Inline maths ($$x$$ in a sentence) arrives as code marked math-inline.
  code: ({ node, className, children, ...props }) =>
    typeof className === 'string' && className.includes('math-inline') ? (
      <Tex tex={textOf(node as HastNode | undefined)} display={false} />
    ) : (
      <code className={className} {...props}>
        {children}
      </code>
    ),
  pre: ({ node, children, ...props }) => {
    // A maths block ($$ on its own lines).
    const math = (node as HastNode | undefined)?.children?.find((c) => c.tagName === 'code')
    if (Array.isArray(math?.properties?.className) && (math!.properties!.className as string[]).includes('math-display')) return <Tex tex={textOf(math)} display />
    const pre = <pre {...props}>{children as ReactNode}</pre>
    const preview = previewable(node as HastNode | undefined)
    if (preview?.kind === 'html') return <HtmlPreview html={preview.text} code={pre} offline={offline} />
    if (preview?.kind === 'mermaid') return <MermaidDiagram source={preview.text} code={pre} />
    if (preview?.kind === 'svg') return <SvgImage svg={preview.text} code={pre} />
    const { lang, text } = codeOf(node as HastNode | undefined)
    // Offline, as code: a plugin that draws the language may reach the internet.
    if (offline)
      return (
        <CodeFrame lang={lang} text={text}>
          {pre}
        </CodeFrame>
      )
    // A language a plugin draws (```chart), SDK 1.6.
    return (
      <PluginCodeBlock
        language={lang}
        code={text}
        pre={
          <CodeFrame lang={lang} text={text}>
            {pre}
          </CodeFrame>
        }
      />
    )
  }
  }
}

const online = componentsFor(false)
const offlineParts = componentsFor(true)

export const Markdown = memo(function Markdown({ text, className, offline = false }: { text: string; className?: string; offline?: boolean }) {
  const components = useMemo(() => (offline ? offlineParts : online), [offline])
  return (
    <div className={cn('markdown', className)} data-selectable>
      <ReactMarkdown
        // Single dollars stay text (prices); normalizeMath turns $x$, \(x\) and \[x\] into $$x$$ first.
        remarkPlugins={[remarkGfm, [remarkMath, { singleDollarTextMath: false }]]}
        rehypePlugins={[rehypeCode]}
        components={components}
        // data: images are allowed so plugins and models can show pictures inline.
        urlTransform={(url) => (/^(https?:|mailto:|data:image\/)/i.test(url) || !/^[a-z][a-z0-9+.-]*:/i.test(url) ? url : '')}
      >
        {mayHaveMath(text) ? normalizeMath(text) : text}
      </ReactMarkdown>
    </div>
  )
})

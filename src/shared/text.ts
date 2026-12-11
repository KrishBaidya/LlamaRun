/** Text safe to put between HTML tags (quotes left as they are). */
export const escapeHtmlText = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/** Text safe to put inside HTML, attribute values included. */
export const escapeHtml = (s: string): string =>
  s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!)

/** 950, 12K, 1.2M */
export const formatTokens = (n: number): string =>
  n >= 1_000_000 ? `${Math.round(n / 100_000) / 10}M` : n >= 1000 ? `${Math.round(n / 1000)}K` : String(n)

/** 512 B, 40 KB, 3.2 MB, 4.9 GB */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 ** 2) return `${Math.round(bytes / 1024)} KB`
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`
}

/** A tool result without the "[image image/png]" lines that stand in for images shown apart. */
export function withoutImageMarks(text: string): string {
  return text
    .replace(/^\[(?:image|audio)(?: [^\]\n]*)?\]$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

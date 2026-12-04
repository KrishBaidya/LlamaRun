// An app icon for a plugin that ships none: its initial, drawn in white on a rounded square whose colour comes from
// its id. Drawn here, without a font or a browser window (the main process can't render text), from a small stroke
// font: each glyph is a few polylines on a 4×6 grid, stroked with round ends and antialiased.

type Point = [number, number]
type Glyph = Point[][]

const O: Point[] = [[1, 0], [3, 0], [4, 1], [4, 5], [3, 6], [1, 6], [0, 5], [0, 1], [1, 0]]
const P: Point[] = [[0, 6], [0, 0], [3, 0], [4, 1], [4, 2], [3, 3], [0, 3]]

const GLYPHS: Record<string, Glyph> = {
  A: [[[0, 6], [2, 0], [4, 6]], [[0.7, 4], [3.3, 4]]],
  B: [[[0, 0], [0, 6], [3, 6], [4, 5], [4, 4], [3, 3], [0, 3]], [[0, 0], [3, 0], [4, 1], [4, 2], [3, 3]]],
  C: [[[4, 1], [3, 0], [1, 0], [0, 1], [0, 5], [1, 6], [3, 6], [4, 5]]],
  D: [[[0, 0], [0, 6], [2.5, 6], [4, 4.5], [4, 1.5], [2.5, 0], [0, 0]]],
  E: [[[4, 0], [0, 0], [0, 6], [4, 6]], [[0, 3], [3, 3]]],
  F: [[[4, 0], [0, 0], [0, 6]], [[0, 3], [3, 3]]],
  G: [[[4, 1], [3, 0], [1, 0], [0, 1], [0, 5], [1, 6], [3, 6], [4, 5], [4, 3], [2, 3]]],
  H: [[[0, 0], [0, 6]], [[4, 0], [4, 6]], [[0, 3], [4, 3]]],
  I: [[[2, 0], [2, 6]], [[1, 0], [3, 0]], [[1, 6], [3, 6]]],
  J: [[[4, 0], [4, 5], [3, 6], [1, 6], [0, 5]]],
  K: [[[0, 0], [0, 6]], [[4, 0], [0, 3.5]], [[1.3, 2.7], [4, 6]]],
  L: [[[0, 0], [0, 6], [4, 6]]],
  M: [[[0, 6], [0, 0], [2, 3.5], [4, 0], [4, 6]]],
  N: [[[0, 6], [0, 0], [4, 6], [4, 0]]],
  O: [O],
  P: [P],
  Q: [O, [[2.5, 4.5], [4, 6]]],
  R: [P, [[2, 3], [4, 6]]],
  S: [[[4, 1], [3, 0], [1, 0], [0, 1], [0, 2], [1, 3], [3, 3], [4, 4], [4, 5], [3, 6], [1, 6], [0, 5]]],
  T: [[[0, 0], [4, 0]], [[2, 0], [2, 6]]],
  U: [[[0, 0], [0, 5], [1, 6], [3, 6], [4, 5], [4, 0]]],
  V: [[[0, 0], [2, 6], [4, 0]]],
  W: [[[0, 0], [1, 6], [2, 2.5], [3, 6], [4, 0]]],
  X: [[[0, 0], [4, 6]], [[4, 0], [0, 6]]],
  Y: [[[0, 0], [2, 3], [4, 0]], [[2, 3], [2, 6]]],
  Z: [[[0, 0], [4, 0], [0, 6], [4, 6]]],
  '0': [O, [[3.5, 0.8], [0.5, 5.2]]],
  '1': [[[1, 1], [2, 0], [2, 6]], [[1, 6], [3, 6]]],
  '2': [[[0, 1], [1, 0], [3, 0], [4, 1], [4, 2], [0, 6], [4, 6]]],
  '3': [[[0, 1], [1, 0], [3, 0], [4, 1], [4, 2], [3, 3], [1.5, 3]], [[3, 3], [4, 4], [4, 5], [3, 6], [1, 6], [0, 5]]],
  '4': [[[3, 6], [3, 0], [0, 4], [4, 4]]],
  '5': [[[4, 0], [0, 0], [0, 3], [3, 3], [4, 4], [4, 5], [3, 6], [1, 6], [0, 5]]],
  '6': [[[4, 1], [3, 0], [1, 0], [0, 1], [0, 5], [1, 6], [3, 6], [4, 5], [4, 4], [3, 3], [0, 3]]],
  '7': [[[0, 0], [4, 0], [1.5, 6]]],
  '8': [[[1, 3], [0, 2], [0, 1], [1, 0], [3, 0], [4, 1], [4, 2], [3, 3], [1, 3], [0, 4], [0, 5], [1, 6], [3, 6], [4, 5], [4, 4], [3, 3]]],
  '9': [[[4, 3], [1, 3], [0, 2], [0, 1], [1, 0], [3, 0], [4, 1], [4, 5], [3, 6], [1, 6], [0, 5]]],
  '+': [[[2, 1.2], [2, 4.8]], [[0.2, 3], [3.8, 3]]]
}

/** Background colours, dark enough for white letters (each at least 4.5:1). */
export const MONOGRAM_COLOURS: [number, number, number][] = [
  [0x6b, 0x3f, 0xa0], // plum
  [0x2f, 0x5d, 0xa8], // blue
  [0x1f, 0x7a, 0x6d], // teal
  [0x2e, 0x7d, 0x32], // green
  [0xa1, 0x4e, 0x0d], // amber
  [0xb0, 0x30, 0x4a], // rose
  [0x5b, 0x4b, 0x8a], // indigo
  [0x45, 0x5a, 0x64] // slate
]

/** The letter drawn for a plugin: the first letter or digit of its name, else of its id; null when neither has one. */
export function monogramLetter(name: string, id: string): string | null {
  for (const text of [name, id]) {
    // "Édith" draws E: accents come off first.
    const m = /[A-Za-z0-9]/.exec(text.normalize('NFD'))
    if (m) return m[0].toUpperCase()
  }
  return null
}

/** The colour for an id: the same id always gets the same colour. */
export function monogramColour(id: string): [number, number, number] {
  let h = 2166136261
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619)
  return MONOGRAM_COLOURS[(h >>> 0) % MONOGRAM_COLOURS.length]
}

function distanceToSegment(px: number, py: number, a: Point, b: Point): number {
  const dx = b[0] - a[0]
  const dy = b[1] - a[1]
  const len = dx * dx + dy * dy
  const t = len ? Math.max(0, Math.min(1, ((px - a[0]) * dx + (py - a[1]) * dy) / len)) : 0
  return Math.hypot(px - (a[0] + t * dx), py - (a[1] + t * dy))
}

/** Signed distance to a rounded square filling [0, size]² (negative inside). */
function roundedSquare(px: number, py: number, size: number, radius: number): number {
  const half = size / 2
  const qx = Math.abs(px - half) - (half - radius)
  const qy = Math.abs(py - half) - (half - radius)
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - radius
}

/**
 * The icon as `size`×`size` BGRA pixels (what nativeImage.createFromBitmap takes on Windows), or null when the letter
 * has no glyph.
 */
export function monogramBitmap(letter: string, colour: [number, number, number], size = 256): Buffer | null {
  const glyph = GLYPHS[letter]
  if (!glyph) return null
  const unit = (size * 0.5) / 6
  const ox = (size - 4 * unit) / 2
  const oy = (size - 6 * unit) / 2
  const half = size * 0.045
  const segments: [Point, Point][] = []
  for (const line of glyph) {
    const pts = line.map(([x, y]): Point => [ox + x * unit, oy + y * unit])
    for (let i = 1; i < pts.length; i++) segments.push([pts[i - 1], pts[i]])
  }
  const radius = size * 0.22
  const out = Buffer.alloc(size * size * 4)
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const px = x + 0.5
      const py = y + 0.5
      const bg = Math.max(0, Math.min(1, 0.5 - roundedSquare(px, py, size, radius)))
      if (!bg) continue
      let d = Infinity
      for (const [a, b] of segments) d = Math.min(d, distanceToSegment(px, py, a, b))
      const ink = Math.max(0, Math.min(1, half - d + 0.5))
      const i = (y * size + x) * 4
      // Premultiplied BGRA.
      out[i] = Math.round((colour[2] * (1 - ink) + 255 * ink) * bg)
      out[i + 1] = Math.round((colour[1] * (1 - ink) + 255 * ink) * bg)
      out[i + 2] = Math.round((colour[0] * (1 - ink) + 255 * ink) * bg)
      out[i + 3] = Math.round(255 * bg)
    }
  }
  return out
}

/** What a taskbar badge shows for a count: 1 to 9, then "9+". Null for none. */
export function badgeText(count: number): string | null {
  if (!Number.isFinite(count) || count < 1) return null
  return count > 9 ? '9+' : String(Math.floor(count))
}

/**
 * A taskbar badge (an overlay on the app's taskbar button): the count in white on a red circle, as `size`×`size`
 * premultiplied BGRA pixels. Null for no count.
 */
export function badgeBitmap(count: number, size = 32): Buffer | null {
  const text = badgeText(count)
  if (!text) return null
  const chars = [...text]
  // Glyphs are 4 units wide with a 1.2 unit gap, 6 tall; fit them in the middle of the circle.
  const widthUnits = chars.length * 4 + (chars.length - 1) * 1.2
  const unit = Math.min((size * 0.52) / 6, (size * 0.62) / widthUnits)
  const ox = (size - widthUnits * unit) / 2
  const oy = (size - 6 * unit) / 2
  const segments: [Point, Point][] = []
  chars.forEach((c, i) => {
    for (const line of GLYPHS[c] ?? []) {
      const pts = line.map(([x, y]): Point => [ox + (x + i * 5.2) * unit, oy + y * unit])
      for (let j = 1; j < pts.length; j++) segments.push([pts[j - 1], pts[j]])
    }
  })
  const half = Math.max(1, size * 0.06)
  const r = size / 2
  const red: [number, number, number] = [0xd3, 0x2f, 0x2f]
  const out = Buffer.alloc(size * size * 4)
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const px = x + 0.5
      const py = y + 0.5
      const bg = Math.max(0, Math.min(1, r - Math.hypot(px - r, py - r) + 0.5))
      if (!bg) continue
      let d = Infinity
      for (const [a, b] of segments) d = Math.min(d, distanceToSegment(px, py, a, b))
      const ink = Math.max(0, Math.min(1, half - d + 0.5))
      const i = (y * size + x) * 4
      out[i] = Math.round((red[2] * (1 - ink) + 255 * ink) * bg)
      out[i + 1] = Math.round((red[1] * (1 - ink) + 255 * ink) * bg)
      out[i + 2] = Math.round((red[0] * (1 - ink) + 255 * ink) * bg)
      out[i + 3] = Math.round(255 * bg)
    }
  }
  return out
}

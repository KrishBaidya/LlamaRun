/** Orders two versions the semver way; build metadata (`+…`) is ignored. Negative when a < b. */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string): { nums: number[]; pre: string[] } => {
    const noBuild = v.trim().replace(/^v/, '').split('+', 1)[0]
    const dash = noBuild.indexOf('-')
    const core = dash < 0 ? noBuild : noBuild.slice(0, dash)
    const pre = dash < 0 ? '' : noBuild.slice(dash + 1)
    return { nums: core.split('.').map((n) => Number(n) || 0), pre: pre ? pre.split('.') : [] }
  }
  const x = parse(a)
  const y = parse(b)
  for (let i = 0; i < 3; i++) if ((x.nums[i] ?? 0) !== (y.nums[i] ?? 0)) return (x.nums[i] ?? 0) - (y.nums[i] ?? 0)
  // A release is newer than its pre-releases.
  if (!x.pre.length || !y.pre.length) return (x.pre.length ? -1 : 0) - (y.pre.length ? -1 : 0)
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i]
    const q = y.pre[i]
    if (p === undefined) return -1
    if (q === undefined) return 1
    const pn = /^\d+$/.test(p)
    const qn = /^\d+$/.test(q)
    // Numbers compare as numbers (beta.10 > beta.2) and come before words.
    if (pn && qn) {
      if (Number(p) !== Number(q)) return Number(p) - Number(q)
    } else if (pn !== qn) return pn ? -1 : 1
    else if (p !== q) return p < q ? -1 : 1
  }
  return 0
}

/** Is `candidate` newer than `installed`? 1.10.0 > 1.9.9, a release > its pre-release, beta.10 > beta.2. */
export function isNewer(candidate: string, installed: string): boolean {
  return compareVersions(candidate, installed) > 0
}

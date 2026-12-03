/** Is `candidate` newer than `installed`? 1.10.0 > 1.9.9, and a release > its pre-release (1.5.0 > 1.5.0-beta.1). */
export function isNewer(candidate: string, installed: string): boolean {
  const parse = (v: string): { nums: number[]; pre: string } => {
    const [core, pre] = v.trim().replace(/^v/, '').split(/[-+]/, 2)
    return { nums: core.split('.').map((n) => Number(n) || 0), pre: pre ?? '' }
  }
  const a = parse(candidate)
  const b = parse(installed)
  for (let i = 0; i < 3; i++) if ((a.nums[i] ?? 0) !== (b.nums[i] ?? 0)) return (a.nums[i] ?? 0) > (b.nums[i] ?? 0)
  if (a.pre === b.pre) return false
  return !a.pre || (!!b.pre && a.pre > b.pre)
}

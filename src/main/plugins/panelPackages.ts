import { cpSync, existsSync, lstatSync, readdirSync } from 'node:fs'
import { basename, join } from 'node:path'

/**
 * A plugin's node_modules: the npm packages its panels bundle (see ui/compile.ts). The author
 * installs them; Llama Run never runs npm. They travel with installs, saved versions and
 * replacements, minus what a panel can't use and shouldn't carry: links and junctions (they
 * could point anywhere), native addons and programs, and npm's command shims.
 */

export const PACKAGES = 'node_modules'
export const PACKAGES_LIMIT = 200 * 1024 * 1024

const DROPPED_FILE = /\.(node|exe|dll|so|dylib|bat|cmd|ps1|sh|com|msi|scr)$/i
const DROPPED_DIR = new Set(['.bin', '.cache'])

/** cpSync filter for a node_modules copy. */
export function keepPackageEntry(src: string): boolean {
  let st
  try {
    st = lstatSync(src)
  } catch {
    return false
  }
  if (st.isSymbolicLink()) return false
  const name = basename(src)
  if (st.isDirectory()) return !DROPPED_DIR.has(name)
  return st.isFile() && !DROPPED_FILE.test(name)
}

/** Bytes of what a copy would carry, stopping once past `limit`. */
export function packagesSize(dir: string, limit = PACKAGES_LIMIT): number {
  let total = 0
  const visit = (d: string): void => {
    for (const entry of readdirSync(d)) {
      if (total > limit) return
      const full = join(d, entry)
      if (!keepPackageEntry(full)) continue
      const st = lstatSync(full)
      if (st.isDirectory()) visit(full)
      else total += st.size
    }
  }
  visit(dir)
  return total
}

/**
 * Copies `from`/node_modules to `to`/node_modules. A node_modules that is itself a link is not
 * copied. Throws when it is over PACKAGES_LIMIT.
 */
export function copyPackages(from: string, to: string): void {
  const source = join(from, PACKAGES)
  if (!existsSync(source) || lstatSync(source).isSymbolicLink() || !lstatSync(source).isDirectory()) return
  const size = packagesSize(source)
  if (size > PACKAGES_LIMIT) {
    throw new Error(
      `Its node_modules is over ${PACKAGES_LIMIT / 1024 / 1024} MB. Ship only the packages its panels import (npm install --omit=dev, or a prebuilt bundle).`
    )
  }
  cpSync(source, join(to, PACKAGES), { recursive: true, filter: keepPackageEntry })
}

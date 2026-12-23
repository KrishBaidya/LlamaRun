import { existsSync, lstatSync } from 'node:fs'
import { cp, readdir } from 'node:fs/promises'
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

/** The files a node_modules copy keeps (a filter for cp). */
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
async function packagesSize(dir: string, limit = PACKAGES_LIMIT): Promise<number> {
  let total = 0
  const visit = async (d: string): Promise<void> => {
    for (const entry of await readdir(d)) {
      if (total > limit) return
      const full = join(d, entry)
      if (!keepPackageEntry(full)) continue
      const st = lstatSync(full)
      if (st.isDirectory()) await visit(full)
      else total += st.size
    }
  }
  await visit(dir)
  return total
}

/**
 * Copies `from`/node_modules to `to`/node_modules. A node_modules that is itself a link is not
 * copied. Throws when it is over PACKAGES_LIMIT.
 */
export async function copyPackages(from: string, to: string): Promise<void> {
  const source = join(from, PACKAGES)
  if (!existsSync(source) || lstatSync(source).isSymbolicLink() || !lstatSync(source).isDirectory()) return
  if ((await packagesSize(source)) > PACKAGES_LIMIT) {
    throw new Error(
      `Its node_modules is over ${PACKAGES_LIMIT / 1024 / 1024} MB. Ship only the packages its panels import (npm install --omit=dev, or a prebuilt bundle).`
    )
  }
  await cp(source, join(to, PACKAGES), { recursive: true, filter: keepPackageEntry })
}

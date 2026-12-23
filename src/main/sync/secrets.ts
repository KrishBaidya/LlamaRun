import type { McpServerConfig } from '@shared/types'

/** MCP server settings leave this device with anything that looks like a secret blanked, and come back with this device's own secrets kept. */

const SECRET = /key|token|secret|passw|pwd|auth|credential|cookie|session|bearer|pat$|^pat|_pat_|dsn|hook|private|signature|conn(ection)?_?str/i
const SECRET_FLAG = /^--?[\w-]*(key|token|secret|passw|pwd|auth|credential|dsn|webhook)[\w-]*$/i
const SECRET_FLAG_VALUE = /^(--?[\w-]*(?:key|token|secret|passw|pwd|auth|credential|dsn|webhook)[\w-]*=).+$/i
/** Values that are credentials whatever they're called: well-known token prefixes, JWTs, and unbroken random-looking strings. */
const TOKEN_LIKE = /^(gh[pousr]_|github_pat_|glpat-|sk-|sk_live_|rk_live_|xox[abprs]-|AKIA|AIza|ya29\.|eyJ[\w-]+\.[\w-]+\.)/
export const looksLikeToken = (value: string): boolean => {
  const v = value.trim()
  if (TOKEN_LIKE.test(v)) return true
  // One run of the characters keys are made of (base64's too), with no path separators.
  if (!/^[\w=+.-]{20,}$/.test(v) || !/\d/.test(v)) return false
  if (/^(?=.*[a-z])[0-9a-f]+$/i.test(v)) return true
  const lower = /[a-z]/.test(v)
  const upper = /[A-Z]/.test(v)
  // Both cases and digits together in 20 characters, or 32 of either case with digits: a key's shape, not a word, version or file name.
  return (lower && upper) || (v.length >= 32 && (lower || upper) && !v.includes('.'))
}
const isUrl = (value: string): boolean => /^[a-z][a-z0-9+.-]*:\/\//i.test(value.trim())

function redactUrl(url: string | null | undefined): string | null | undefined {
  if (!url) return url
  try {
    const u = new URL(url)
    let changed = false
    if (u.username || u.password) {
      u.username = ''
      u.password = ''
      changed = true
    }
    // Every value of a repeated parameter (?id=public&id=<token>), not just the first.
    for (const name of new Set(u.searchParams.keys())) {
      if (SECRET.test(name) || u.searchParams.getAll(name).some(looksLikeToken)) {
        u.searchParams.set(name, '')
        changed = true
      }
    }
    // A fragment written as parameters (#access_token=...) goes whole if any of them is a secret.
    const fragment = new URLSearchParams(u.hash.replace(/^#/, ''))
    if (u.hash.includes('=') && [...fragment].some(([name, value]) => SECRET.test(name) || looksLikeToken(value))) {
      u.hash = ''
      changed = true
    }
    // Unchanged URLs stay exactly as written (no added slash).
    return changed ? u.toString() : url
  } catch {
    return url
  }
}

/**
 * Whether a URL carries a credential where it can't be blanked without breaking the address: a path
 * segment, fragment or part of the host shaped like a key (https://mcp.example.com/s/<token>/sse).
 * Such a server stays on the computer it was added on.
 */
export function urlHasPathSecret(url: string | null | undefined): boolean {
  if (!url) return false
  try {
    const u = new URL(url)
    const parts = [...u.pathname.split('/'), ...u.hash.replace(/^#/, '').split(/[/&=]/)].map((p) => {
      try {
        return decodeURIComponent(p)
      } catch {
        return p
      }
    })
    // In a host, words joined by hyphens are a name (my-team-tools-production-2), however long.
    return parts.some(looksLikeToken) || u.hostname.split('.').some((p) => !p.includes('-') && looksLikeToken(p))
  } catch {
    return false
  }
}

function redactArg(arg: string, previous: string | undefined): string {
  if (SECRET_FLAG_VALUE.test(arg)) return arg.replace(SECRET_FLAG_VALUE, '$1')
  if (previous !== undefined && SECRET_FLAG.test(previous)) return ''
  // Connection strings and URLs in any position (postgres://user:pass@host/db), and bare tokens.
  const eq = arg.indexOf('=')
  if (eq > 0 && /^--?[\w-]+$/.test(arg.slice(0, eq))) {
    const value = arg.slice(eq + 1)
    if (isUrl(value)) return `${arg.slice(0, eq + 1)}${redactUrl(value)}`
    if (looksLikeToken(value)) return arg.slice(0, eq + 1)
    return arg
  }
  if (isUrl(arg)) return redactUrl(arg) ?? arg
  return looksLikeToken(arg) ? '' : arg
}

function redactArgs(args: string[] | undefined): string[] | undefined {
  if (!args) return args
  return args.map((arg, i) => redactArg(arg, i > 0 ? args[i - 1] : undefined))
}

/** One environment variable as it syncs: blank when its name or value says it's a secret, and URLs without their credentials. */
function redactEnv(key: string, value: string): string {
  if (SECRET.test(key) || looksLikeToken(value)) return ''
  if (isUrl(value)) return redactUrl(value) ?? value
  return value
}

/** A server's config as it syncs: environment variables, URL parameters and arguments that look like secrets are blanked. */
export function redactServer(server: McpServerConfig): McpServerConfig {
  const env = server.data.EnvironmentVariables
  return {
    ...server,
    data: {
      ...server.data,
      ...(server.data.Arguments ? { Arguments: redactArgs(server.data.Arguments) } : {}),
      ...(server.data.URL !== undefined ? { URL: redactUrl(server.data.URL) } : {}),
      ...(env ? { EnvironmentVariables: Object.fromEntries(Object.entries(env).map(([k, v]) => [k, redactEnv(k, v)])) } : {})
    }
  }
}

/** A synced config, with this device's own secrets kept where the synced one has blanks. */
export function withLocalSecrets(incoming: McpServerConfig, local: McpServerConfig | undefined): McpServerConfig {
  if (!local) return incoming
  const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)
  const env = incoming.data.EnvironmentVariables
  const localEnv = local.data.EnvironmentVariables ?? {}
  return {
    ...incoming,
    data: {
      ...incoming.data,
      ...(same(redactArgs(local.data.Arguments), incoming.data.Arguments) ? { Arguments: local.data.Arguments } : {}),
      ...(same(redactUrl(local.data.URL), incoming.data.URL) ? { URL: local.data.URL } : {}),
      // This device's value stays wherever the synced one is what this device's would look like once redacted.
      ...(env ? { EnvironmentVariables: Object.fromEntries(Object.entries(env).map(([k, v]) => [k, localEnv[k] !== undefined && redactEnv(k, localEnv[k]) === v ? localEnv[k] : v])) } : {})
    }
  }
}

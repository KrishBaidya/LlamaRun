import type { McpServerConfig } from '@shared/types'

/** MCP server settings leave this device with anything that looks like a secret blanked, and come back with this device's own secrets kept. */

const SECRET = /key|token|secret|passw|pwd|auth|credential|cookie|session|bearer/i
const SECRET_FLAG = /^--?[\w-]*(key|token|secret|passw|pwd|auth|credential)[\w-]*$/i
const SECRET_FLAG_VALUE = /^(--?[\w-]*(?:key|token|secret|passw|pwd|auth|credential)[\w-]*=).+$/i

function redactUrl(url: string | null | undefined): string | null | undefined {
  if (!url) return url
  try {
    const u = new URL(url)
    if (u.username || u.password) {
      u.username = ''
      u.password = ''
    }
    for (const name of [...u.searchParams.keys()]) if (SECRET.test(name)) u.searchParams.set(name, '')
    return u.toString()
  } catch {
    return url
  }
}

function redactArgs(args: string[] | undefined): string[] | undefined {
  if (!args) return args
  return args.map((arg, i) => (SECRET_FLAG_VALUE.test(arg) ? arg.replace(SECRET_FLAG_VALUE, '$1') : i > 0 && SECRET_FLAG.test(args[i - 1]) ? '' : arg))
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
      ...(env ? { EnvironmentVariables: Object.fromEntries(Object.entries(env).map(([k, v]) => [k, SECRET.test(k) ? '' : v])) } : {})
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
      ...(env ? { EnvironmentVariables: Object.fromEntries(Object.entries(env).map(([k, v]) => [k, v === '' && SECRET.test(k) && localEnv[k] ? localEnv[k] : v])) } : {})
    }
  }
}

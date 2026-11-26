import { createHash } from 'node:crypto'

/** JSON with object keys sorted, so the same content always hashes (and uploads) the same. */
export function stableJson(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : v
  )
}

export const hashOf = (value: unknown): string => createHash('sha256').update(stableJson(value)).digest('hex')

/** A record id for something named (an MCP server, a skill): fits any server id rule. */
export const idOf = (kind: string, name: string): string => createHash('sha256').update(`${kind}:${name}`).digest('hex').slice(0, 32)

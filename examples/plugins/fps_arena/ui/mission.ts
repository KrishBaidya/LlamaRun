import fallback from '../arena.json'

export type Drone = 'needle' | 'vane' | 'ballast'
export type Tactic = 'press' | 'crossfire' | 'hold'
export type Zone = 'NW' | 'NE' | 'SW' | 'SE'

export interface Wave {
  roster: Drone[]
  tactic: Tactic
}

export interface Block {
  kind: 'wall' | 'cover' | 'platform'
  x: number
  z: number
  width: number
  depth: number
  height: number
}

export interface Arena {
  title: string
  brief: string
  palette: { sky: string; floor: string; structure: string; accent: string; light: string }
  fog: number
  lighting: number
  blocks: Block[]
  waves: Wave[]
}

export interface Report {
  arena: string
  nextIndex: number
  planned: Wave
  accuracy: number
  seconds: number
  damageZones: Record<Zone, number>
}

export interface Order {
  wave: Wave
  radio: string
}

export const DEFAULT_ARENA = fallback as Arena
export const MAGAZINE = 12
export const ARENA_HALF = 18
export const SPAWN = { x: 0, y: 0.88, z: 16 }

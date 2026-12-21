import RAPIER, { type Collider, type RigidBody, type Vector } from '@dimforge/rapier3d-compat'
import { MathUtils, Vector2, Vector3 } from 'three'
import { ARENA_HALF, MAGAZINE, SPAWN, type Arena, type Block, type Drone, type Order, type Report, type Tactic } from './mission'

export const STEP = 1 / 60
const WORLD = 1
const PLAYER = 2
const DRONE = 4
const groups = (filter: number) => (0xffff << 16) | filter
const REARM = 8

const ENTRANCES = [[-16, -16], [16, -16], [0, -16], [-16, -8], [16, -8], [0, -8]]
const LANES = [-16, -8, 0, 8, 16]
const JUMP = 7.7

export const DRONES = {
  needle: { health: 64, speed: 3.5, interval: 1.75, damage: 9, range: 10, radius: 0.49, color: '#ffc06d', points: 100 },
  vane: { health: 48, speed: 4.6, interval: 1.55, damage: 8, range: 8, radius: 0.43, color: '#f381d1', points: 130 },
  ballast: { health: 130, speed: 2.25, interval: 2.25, damage: 16, range: 13, radius: 0.66, color: '#ff816a', points: 190 },
}

export const BOLT_CAPACITY = 96
export const SPARK_CAPACITY = 160
export const DRONE_CAPACITY = 6

export interface Input {
  keys: Set<string>
  firing: boolean
  shot: boolean
  jump: boolean
  reload: boolean
  yaw: number
  pitch: number
}

export interface DroneState {
  kind: Drone
  body: RigidBody
  collider: Collider
  hp: number
  side: number
  nextShot: number
  nextPlan: number
  goal: Vector2
  recoil: number
  flash: number
  aim: number
}

interface Bolt {
  position: Vector3
  direction: Vector3
  speed: number
  life: number
  color: string
  damage: number
  friendly: boolean
}

interface Spark {
  position: Vector3
  velocity: Vector3
  life: number
  color: string
}

export interface Hud {
  phase: 'wave' | 'rearm' | 'down' | 'clear'
  wave: number
  total: number
  remaining: number
  countdown: number
  health: number
  ammo: number
  reloading: boolean
  score: number
  radio: string
}

const damageZones = () => ({ NW: 0, NE: 0, SW: 0, SE: 0 })

function nearestLane(value: number) {
  return MathUtils.clamp(Math.round(value / 8) + 2, 0, LANES.length - 1)
}

function clearPath(from: Vector2, to: Vector2, radius: number, blocks: Block[]) {
  // Segment against the footprint expanded by the drone's collision radius.
  const dx = to.x - from.x
  const dz = to.y - from.y
  return blocks.every(({ x, z, width, depth }) => {
    const tx = (x - from.x) / (dx || 1e-9)
    const tz = (z - from.y) / (dz || 1e-9)
    const sx = (width / 2 + radius) / Math.abs(dx || 1e-9)
    const sz = (depth / 2 + radius) / Math.abs(dz || 1e-9)
    return Math.max(0, tx - sx, tz - sz) > Math.min(1, tx + sx, tz + sz)
  })
}

function route(from: Vector2, to: Vector2, radius: number, blocks: Block[]) {
  if (clearPath(from, to, radius, blocks)) return to
  // The junctions are linked by straight, unobstructed lanes. Find the
  // cheapest entry/exit pair using Manhattan distance along those lanes.
  const entries: { point: Vector2; distance: number }[] = []
  const exits: { point: Vector2; distance: number }[] = []
  for (const x of LANES) {
    for (const z of LANES) {
      const point = new Vector2(x, z)
      const distance = point.distanceTo(from)
      if (distance > 0.45 && clearPath(from, point, radius, blocks)) entries.push({ point, distance })
      if (clearPath(point, to, radius, blocks)) exits.push({ point, distance: point.distanceTo(to) })
    }
  }
  let next = new Vector2(LANES[nearestLane(from.x)], LANES[nearestLane(from.y)])
  let best = Infinity
  for (const entry of entries) {
    for (const exit of exits) {
      const laneDistance = Math.abs(entry.point.x - exit.point.x) + Math.abs(entry.point.y - exit.point.y)
      const cost = entry.distance + laneDistance + exit.distance - entry.distance * 0.001
      if (cost >= best) continue
      best = cost
      next = entry.point
    }
  }
  return next
}

function coverPosition(player: Vector2, position: Vector2, blocks: Block[]) {
  let nearest: Vector2 | undefined
  let cost = Infinity
  for (const block of blocks) {
    if (block.kind === 'platform') continue
    const dx = block.x - player.x
    const dz = block.z - player.y
    const hide = Math.abs(dx) > Math.abs(dz)
      ? new Vector2(block.x + Math.sign(dx) * (block.width / 2 + 1), block.z)
      : new Vector2(block.x, block.z + Math.sign(dz) * (block.depth / 2 + 1))
    const distance = hide.distanceTo(position)
    if (distance >= cost || hide.distanceToSquared(player) < 4 ** 2) continue
    cost = distance
    nearest = hide
  }
  return nearest
}

export class Game {
  readonly world = new RAPIER.World({ x: 0, y: -21, z: 0 })
  readonly player: RigidBody
  readonly bodyCollider: Collider
  readonly controller = this.world.createCharacterController(0.025)
  readonly enemies: DroneState[] = []
  readonly bolts: Bolt[] = []
  readonly sparks: Spark[] = []
  readonly hud: Hud
  readonly eye = new Vector3(SPAWN.x, SPAWN.y + 0.65, SPAWN.z)
  readonly playerMotion = new Vector2()
  readonly forward = new Vector3()
  hit = 0
  hurt = 0
  kick = 0
  stride = 0
  disposed = false
  private grounded = false
  private vertical = 0
  private time = 0
  private waveStarted = 0
  private nextWaveAt = 0
  private shotAt = 0
  private reloadAt = 0
  private shots = 0
  private hits = 0
  private zones = damageZones()
  private tactic: Tactic = 'press'
  private order: Order | null = null

  constructor(
    readonly arena: Arena,
    private readonly onReport: (report: Report) => void,
    private readonly onScore: (score: number) => void,
  ) {
    this.world.timestep = STEP
    this.controller.enableSnapToGround(0.12)
    this.addBox(0, -0.35, 0, 36.8, 0.7, 36.8)
    for (const side of [-1, 1]) {
      this.addBox(side * ARENA_HALF, 2.75, 0, 0.7, 5.5, 36.7)
      this.addBox(0, 2.75, side * ARENA_HALF, 36.7, 5.5, 0.7)
    }
    for (const b of arena.blocks) this.addBox(b.x, b.height / 2, b.z, b.width, b.height, b.depth)
    this.player = this.world.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(SPAWN.x, SPAWN.y, SPAWN.z))
    this.bodyCollider = this.world.createCollider(RAPIER.ColliderDesc.capsule(0.52, 0.34).setCollisionGroups((PLAYER << 16) | 0xffff), this.player)
    this.hud = {
      phase: 'wave', wave: 1, total: arena.waves.length, remaining: 0, countdown: 0,
      health: 100, ammo: MAGAZINE, reloading: false, score: 0,
      radio: 'Relay live. Break the drone line.',
    }
    this.spawn(0)
    this.world.step()
  }

  dispose() {
    this.disposed = true
    this.world.free()
  }

  receiveOrder(index: number, order: Order) {
    if (this.hud.phase === 'rearm' && index === this.hud.wave) {
      this.order = order
      this.hud.radio = order.radio
    }
  }

  private addBox(x: number, y: number, z: number, width: number, height: number, depth: number) {
    this.world.createCollider(RAPIER.ColliderDesc.cuboid(width / 2, height / 2, depth / 2)
      .setTranslation(x, y, z).setCollisionGroups((WORLD << 16) | 0xffff))
  }

  private spawn(index: number) {
    const wave = this.order?.wave ?? this.arena.waves[index]
    if (!this.order && index > 0) this.hud.radio = 'Contact on the perimeter.'
    this.order = null
    this.tactic = wave.tactic
    wave.roster.forEach((kind, i) => {
      const [x, z] = ENTRANCES[(i + (index % 3)) % ENTRANCES.length]
      const body = this.world.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(x, 0.92, z))
      const collider = this.world.createCollider(RAPIER.ColliderDesc.capsule(0.24, DRONES[kind].radius)
        .setCollisionGroups((DRONE << 16) | 0xffff), body)
      this.enemies.push({
        kind, body, collider, hp: DRONES[kind].health + index * 4, side: i % 2 ? 1 : -1,
        nextShot: this.time + 1.5 + i * 0.22, nextPlan: 0,
        goal: new Vector2(x, z), recoil: 0, flash: 0, aim: 0,
      })
    })
    this.hud.wave = index + 1
    this.hud.phase = 'wave'
    this.hud.remaining = this.enemies.length
    this.hud.countdown = 0
    this.waveStarted = this.time
    this.shots = this.hits = 0
    this.zones = damageZones()
  }

  tick(input: Input) {
    if (this.hud.phase === 'down' || this.hud.phase === 'clear') return
    this.time += STEP
    this.hit = Math.max(0, this.hit - STEP)
    this.hurt = Math.max(0, this.hurt - STEP)
    this.kick = Math.max(0, this.kick - STEP * 6)

    this.movePlayer(input)
    this.moveDrones()
    this.world.step()
    const p = this.player.translation()
    this.eye.set(p.x, p.y + 0.65, p.z)
    this.weapon(input)
    this.fireDrones()
    this.moveBolts()
    this.moveSparks()

    if (this.hud.phase === 'wave' && !this.enemies.length) this.waveCleared()
    if (this.hud.phase === 'rearm') {
      this.hud.countdown = Math.max(0, Math.ceil(this.nextWaveAt - this.time))
      if (!this.hud.countdown) this.spawn(this.hud.wave)
    }
  }

  private movePlayer(input: Input) {
    const axis = Number(input.keys.has('KeyD')) - Number(input.keys.has('KeyA'))
    const depth = Number(input.keys.has('KeyS')) - Number(input.keys.has('KeyW'))
    const speed = (input.keys.has('ShiftLeft') || input.keys.has('ShiftRight')) ? 8.4 : 5.5
    const scale = speed / Math.max(1, Math.hypot(axis, depth))
    const cos = Math.cos(input.yaw)
    const sin = Math.sin(input.yaw)
    const blend = this.grounded ? 0.24 : 0.1
    this.playerMotion.x = MathUtils.lerp(this.playerMotion.x, (axis * cos + depth * sin) * scale, blend)
    this.playerMotion.y = MathUtils.lerp(this.playerMotion.y, (-axis * sin + depth * cos) * scale, blend)
    if (input.jump && this.grounded) this.vertical = JUMP
    input.jump = false
    this.vertical -= 21 * STEP
    const motion = { x: this.playerMotion.x * STEP, y: this.vertical * STEP, z: this.playerMotion.y * STEP }
    this.controller.computeColliderMovement(this.bodyCollider, motion, undefined, groups(WORLD | DRONE))
    const moved = this.controller.computedMovement()
    const p = this.player.translation()
    this.player.setNextKinematicTranslation({ x: p.x + moved.x, y: p.y + moved.y, z: p.z + moved.z })
    // A rounded capsule can briefly register the lip of a platform as ground
    // during ascent. Preserve the jump until the player is moving down.
    this.grounded = this.vertical <= 0 && this.controller.computedGrounded()
    if (this.grounded) this.vertical = 0
    if (this.grounded) this.stride += Math.hypot(moved.x, moved.z) * 1.7
  }

  private weapon(input: Input) {
    if (this.reloadAt && this.time >= this.reloadAt) {
      this.hud.ammo = MAGAZINE
      this.hud.reloading = false
      this.reloadAt = 0
    }
    const wantsShot = input.firing || input.shot
    if ((input.reload || (wantsShot && !this.hud.ammo)) && this.hud.ammo < MAGAZINE && !this.reloadAt) {
      this.reloadAt = this.time + 1.15
      this.hud.reloading = true
    }
    input.reload = input.shot = false
    if (!wantsShot || this.reloadAt || this.time < this.shotAt) return
    this.hud.ammo--
    this.shots++
    this.kick = 1
    this.shotAt = this.time + 0.155
    this.launch(this.eye, this.forward, 122, 32, this.arena.palette.accent, true)
  }

  private moveDrones() {
    const target = new Vector2(this.eye.x, this.eye.z)
    for (const enemy of this.enemies) {
      const p = enemy.body.translation()
      const profile = DRONES[enemy.kind]
      enemy.flash = Math.max(0, enemy.flash - STEP)
      enemy.recoil = Math.max(0, enemy.recoil - STEP * 5)
      enemy.aim = Math.atan2(target.x - p.x, target.y - p.z)
      const position = new Vector2(p.x, p.z)
      if (this.time >= enemy.nextPlan || enemy.goal.distanceToSquared(position) < 0.45 ** 2) {
        enemy.nextPlan = this.time + 0.35 + Math.random() * 0.25
        enemy.goal = this.plan(enemy, p, position, target)
      }

      const move = enemy.goal.clone().sub(position)
      const distance = move.length()
      move.setLength(Math.min(distance, profile.speed * (1 + (this.hud.wave - 1) * 0.08) * STEP))
      for (const other of this.enemies) {
        if (other === enemy) continue
        const q = other.body.translation()
        const gap = Math.hypot(p.x - q.x, p.z - q.z)
        if (gap < 1.4 && gap > 0.01) {
          move.x += (p.x - q.x) * 0.035 / gap
          move.y += (p.z - q.z) * 0.035 / gap
        }
      }
      this.controller.computeColliderMovement(enemy.collider, { x: move.x, y: 0, z: move.y }, undefined, groups(WORLD | PLAYER))
      const delta = this.controller.computedMovement()
      enemy.body.setNextKinematicTranslation({ x: p.x + delta.x, y: p.y, z: p.z + delta.z })
    }
  }

  private plan(enemy: DroneState, p: Vector, position: Vector2, target: Vector2) {
    const profile = DRONES[enemy.kind]
    const offset = position.clone().sub(target)
    const distance = offset.length()
    const canSee = this.lineOfSight(p)
    const strafe = new Vector2(-offset.y, offset.x).normalize().multiplyScalar(enemy.side)
    let goal = target.clone()

    if ((this.tactic === 'hold' || enemy.kind === 'ballast') && enemy.nextShot - this.time > 0.78 && distance < 16) {
      goal = coverPosition(target, position, this.arena.blocks) ?? goal
    } else if (canSee) {
      const range = Math.min(profile.range, distance + 3)
      goal.add(offset.setLength(range))
      const spread = this.tactic === 'crossfire' || enemy.kind === 'vane' ? 5.4 : 2.4
      goal.addScaledVector(strafe, spread * Math.cos(this.time * 1.25))
    } else if (this.tactic === 'crossfire' || enemy.kind === 'vane') {
      const flank = target.clone().addScaledVector(strafe, 5)
      if (clearPath(flank, target, profile.radius + 0.1, this.arena.blocks)) goal = flank
    }

    goal.clampScalar(-16.6, 16.6)
    // Aim for an adjacent lane when the player is on top of a solid block.
    if (!clearPath(goal, goal, profile.radius + 0.1, this.arena.blocks)) {
      goal.set(LANES[nearestLane(goal.x)], LANES[nearestLane(goal.y)])
    }
    return route(position, goal, profile.radius + 0.08, this.arena.blocks)
  }

  private lineOfSight(p: Vector) {
    const start = new Vector3(p.x, p.y + 0.24, p.z)
    const direction = new Vector3().subVectors(this.eye, start)
    const length = direction.length()
    return !this.world.castRay(new RAPIER.Ray(start, direction.normalize()), length, true, undefined, groups(WORLD))
  }

  telegraph(enemy: DroneState) {
    return enemy.nextShot - this.time < 0.35 && enemy.nextShot - this.time > 0
  }

  private fireDrones() {
    for (const enemy of this.enemies) {
      if (this.time < enemy.nextShot) continue
      const p = enemy.body.translation()
      if (!this.lineOfSight(p)) {
        enemy.nextShot = this.time + 0.38
        continue
      }
      const profile = DRONES[enemy.kind]
      const source = new Vector3(p.x, p.y + 0.24, p.z)
      const heading = this.eye.clone().sub(source).normalize()
      const speed = 15 + this.hud.wave * 1.7
      const travel = this.eye.distanceTo(source) / speed
      const lead = Math.min(travel, 0.46) * (this.hud.wave - 1) * 0.12
      const drift = 0.72 - this.hud.wave * 0.07
      const direction = new Vector3(
        this.eye.x + this.playerMotion.x * lead + MathUtils.randFloatSpread(drift),
        this.eye.y - 0.24 + MathUtils.randFloatSpread(drift),
        this.eye.z + this.playerMotion.y * lead + MathUtils.randFloatSpread(drift),
      ).sub(source).normalize()
      source.addScaledVector(heading, profile.radius + 0.12)
      this.launch(source, direction, speed, profile.damage, profile.color, false)
      enemy.nextShot = this.time + profile.interval - (this.hud.wave - 1) * 0.12 + Math.random() * 0.45
      enemy.recoil = 1
    }
  }

  private launch(position: Vector3, direction: Vector3, speed: number, damage: number, color: string, friendly: boolean) {
    if (this.bolts.length >= BOLT_CAPACITY) return
    this.bolts.push({ position: position.clone(), direction: direction.clone(), speed, damage, color, friendly, life: 2.8 })
  }

  private moveBolts() {
    // Sweep every bolt's full travel with Rapier to prevent tunneling.
    for (let i = this.bolts.length - 1; i >= 0; i--) {
      const bolt = this.bolts[i]
      const length = bolt.speed * STEP
      const filter = WORLD | (bolt.friendly ? DRONE : PLAYER)
      const impact = this.world.castRay(new RAPIER.Ray(bolt.position, bolt.direction), length, true, undefined, groups(filter))
      bolt.position.addScaledVector(bolt.direction, impact?.timeOfImpact ?? length)
      bolt.life -= STEP
      if (impact) {
        this.burst(bolt.position, bolt.color, 6, 3.5)
        if (bolt.friendly) this.damageDrone(impact.collider.handle, bolt)
        else if (impact.collider.handle === this.bodyCollider.handle && this.hud.phase === 'wave') this.damagePlayer(bolt.damage)
      }
      if (impact || bolt.life <= 0) this.bolts.splice(i, 1)
    }
  }

  private damageDrone(handle: number, bolt: Bolt) {
    const index = this.enemies.findIndex(enemy => enemy.collider.handle === handle)
    if (index < 0) return
    const enemy = this.enemies[index]
    this.hits++
    this.hit = 0.17
    enemy.flash = 0.13
    enemy.hp -= bolt.damage
    if (enemy.hp > 0) return
    this.hit = 0.28
    this.burst(bolt.position, DRONES[enemy.kind].color, 19, 6.5)
    this.world.removeRigidBody(enemy.body)
    this.enemies.splice(index, 1)
    this.hud.remaining = this.enemies.length
    this.addScore(DRONES[enemy.kind].points)
  }

  private damagePlayer(damage: number) {
    this.hurt = 0.4
    this.hud.health = Math.max(0, this.hud.health - damage)
    const zone = this.eye.z < 0 ? (this.eye.x < 0 ? 'NW' : 'NE') : (this.eye.x < 0 ? 'SW' : 'SE')
    this.zones[zone] += damage
    if (!this.hud.health) this.hud.phase = 'down'
  }

  private addScore(points: number) {
    this.hud.score += points
    this.onScore(this.hud.score)
  }

  private waveCleared() {
    const index = this.hud.wave
    this.addScore(120 * index)
    if (index >= this.arena.waves.length) {
      this.hud.phase = 'clear'
      return
    }
    this.hud.phase = 'rearm'
    this.hud.health = Math.min(100, this.hud.health + 26)
    this.hud.radio = 'Line clear. Hull patched. Next signal incoming.'
    this.nextWaveAt = this.time + REARM
    this.bolts.length = 0
    this.onReport({
      arena: this.arena.title, nextIndex: index, planned: this.arena.waves[index],
      accuracy: this.shots ? 100 * this.hits / this.shots : 0,
      seconds: this.time - this.waveStarted, damageZones: { ...this.zones },
    })
  }

  private burst(position: Vector3, color: string, count: number, speed: number) {
    for (let i = 0; i < count && this.sparks.length < SPARK_CAPACITY; i++) {
      this.sparks.push({
        position: position.clone(), color, life: 0.27 + Math.random() * 0.36,
        velocity: new Vector3(MathUtils.randFloatSpread(speed), Math.random() * speed, MathUtils.randFloatSpread(speed)),
      })
    }
  }

  private moveSparks() {
    for (let i = this.sparks.length - 1; i >= 0; i--) {
      const spark = this.sparks[i]
      spark.life -= STEP
      spark.velocity.y -= 11 * STEP
      spark.position.addScaledVector(spark.velocity, STEP)
      if (spark.life <= 0) this.sparks.splice(i, 1)
    }
  }
}

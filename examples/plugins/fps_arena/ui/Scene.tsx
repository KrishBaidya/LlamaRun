import { useEffect, useRef, type RefObject } from 'react'
import { Sparkles } from '@react-three/drei/core/Sparkles.js'
import { useFrame, useThree } from '@react-three/fiber'
import {
  Color, Euler, MathUtils, Object3D, PerspectiveCamera, Vector3,
  type Group, type InstancedMesh, type Mesh, type MeshStandardMaterial,
} from 'three'
import { ARENA_HALF, type Arena, type Block } from './mission'
import { BOLT_CAPACITY, DRONES, DRONE_CAPACITY, SPARK_CAPACITY, STEP, type Game, type Hud, type Input } from './game'

const RANGE_MARKS = [-16, -12, -8, -4, 0, 4, 8, 12, 16]
const POSTS = [-15.5, -8, 0, 8, 15.5]
const RIDGES = [
  [-29, 4, -32, 22, 10, 11], [-13, 5, -39, 15, 12, 10], [12, 3, -35, 21, 8, 10],
  [29, 5, -30, 23, 12, 16], [-33, 2, 10, 15, 6, 31], [32, 3, 2, 12, 8, 33],
]

function Box({ at, size, color, glow = false }: {
  at: [number, number, number]; size: [number, number, number]; color: string; glow?: boolean
}) {
  return (
    <mesh position={at}>
      <boxGeometry args={size} />
      {glow ? <meshBasicMaterial color={color} /> : <meshStandardMaterial color={color} roughness={0.78} metalness={0.24} />}
    </mesh>
  )
}

function Structure({ block, palette }: { block: Block; palette: Arena['palette'] }) {
  const { x, z, width, depth, height, kind } = block
  const trim = kind === 'platform' ? height * 0.65 : height - 0.22
  return (
    <group position={[x, 0, z]}>
      <Box at={[0, height / 2, 0]} size={[width, height, depth]} color={palette.structure} />
      <Box at={[0, height - 0.12, 0]} size={[width + 0.04, 0.18, depth + 0.04]} color="#192429" />
      <Box at={[0, trim, 0]} size={[width + 0.045, 0.044, depth + 0.045]} color={palette.accent} glow />
      {[-1, 1].map(side => (
        <group key={side}>
          <Box at={[side * width * 0.35, height * 0.46, depth / 2]} size={[0.13, height * 0.62, 0.06]} color="#233238" />
          <Box at={[side * width * 0.35, height * 0.46, -depth / 2]} size={[0.13, height * 0.62, 0.06]} color="#233238" />
        </group>
      ))}
    </group>
  )
}

function Relay({ color }: { color: string }) {
  return (
    <group position={[0, 2.5, -18.4]}>
      <Box at={[0, 4, 0]} size={[0.58, 8, 0.56]} color="#263b41" />
      <Box at={[0, 6.6, 0.27]} size={[0.095, 4.5, 0.04]} color={color} glow />
      <mesh position={[0, 7.8, 0]} rotation={[0, 0, Math.PI / 4]}>
        <torusGeometry args={[2.05, 0.12, 6, 4]} />
        <meshBasicMaterial color={color} />
      </mesh>
      <mesh position={[0, 7.8, 0]} scale={[0.42, 0.8, 0.42]}>
        <octahedronGeometry />
        <meshBasicMaterial color={color} />
      </mesh>
      <pointLight position={[0, 5, 2.2]} color={color} intensity={61} distance={18} />
    </group>
  )
}

export function Terrain({ arena }: { arena: Arena }) {
  const { palette } = arena
  return (
    <>
      <color attach="background" args={[palette.sky]} />
      <fogExp2 attach="fog" args={[palette.sky, arena.fog]} />
      <hemisphereLight args={[palette.light, '#657d89', 1.35]} />
      <directionalLight position={[-10, 18, -6]} color={palette.light} intensity={arena.lighting} />
      <pointLight position={[10, 5, 12]} color={palette.accent} intensity={35} distance={15} />
      <Box at={[0, -0.35, 0]} size={[36.8, 0.7, 36.8]} color={palette.floor} />
      {RANGE_MARKS.map(x => (
        <group key={x}>
          <Box at={[x, 0.005, 0]} size={[0.03, 0.008, 35.4]} color="#617576" />
          <Box at={[0, 0.005, x]} size={[35.4, 0.008, 0.03]} color="#617576" />
        </group>
      ))}
      {arena.blocks.map(block => <Structure key={`${block.x},${block.z}`} block={block} palette={palette} />)}
      {[-ARENA_HALF, ARENA_HALF].map(edge => (
        <group key={edge}>
          <Box at={[0, 2.75, edge]} size={[36.7, 5.5, 0.7]} color={palette.structure} />
          <Box at={[edge, 2.75, 0]} size={[0.7, 5.5, 36.7]} color={palette.structure} />
          <Box at={[0, 0.13, edge * 0.969]} size={[35.45, 0.085, 0.08]} color={palette.accent} glow />
          <Box at={[edge * 0.969, 0.13, 0]} size={[0.08, 0.085, 35.45]} color={palette.accent} glow />
          {POSTS.map(post => (
            <group key={post}>
              <Box at={[post, 2.65, edge]} size={[0.81, 5.3, 1.02]} color="#28353a" />
              <Box at={[edge, 2.65, post]} size={[1.02, 5.3, 0.81]} color="#28353a" />
              <Box at={[post, 4.2, edge * 0.968]} size={[0.33, 0.12, 0.06]} color={palette.light} glow />
              <Box at={[edge * 0.968, 4.2, post]} size={[0.06, 0.12, 0.33]} color={palette.light} glow />
            </group>
          ))}
        </group>
      ))}
      {RIDGES.map(([x, y, z, sx, sy, sz]) => (
        <mesh key={x} position={[x, y, z]} scale={[sx, sy, sz]} rotation={[0.12, x, 0.24]}>
          <icosahedronGeometry args={[0.75, 0]} />
          <meshStandardMaterial color={palette.floor} flatShading />
        </mesh>
      ))}
      <Relay color={palette.accent} />
      <Sparkles count={88} color={palette.light} scale={[36, 8, 36]} position={[0, 4, 0]} size={2.8} opacity={0.52} speed={0.25} />
    </>
  )
}

function Spindle({ color }: { color: string }) {
  return (
    <>
      <Box at={[-0.012, -0.092, 0.08]} size={[0.15, 0.18, 0.23]} color="#27353c" />
      <Box at={[0.03, -0.035, 0.08]} size={[0.18, 0.11, 0.27]} color="#52666c" />
      <Box at={[0, 0, -0.055]} size={[0.152, 0.13, 0.40]} color="#28383e" />
      <Box at={[0, 0.073, -0.08]} size={[0.10, 0.016, 0.29]} color={color} glow />
      <Box at={[0, -0.02, -0.315]} size={[0.092, 0.079, 0.18]} color="#3c5057" />
      {[-1, 1].map(side => (
        <group key={side}>
          <Box at={[side * 0.084, 0.015, -0.11]} size={[0.027, 0.08, 0.21]} color="#697d80" />
          <Box at={[side * 0.098, 0.02, -0.12]} size={[0.015, 0.018, 0.13]} color={color} glow />
        </group>
      ))}
    </>
  )
}

function DroneModel() {
  return (
    <>
      <mesh position={[0, 0.03, 0]} scale={[1.1, 0.84, 0.91]}>
        <octahedronGeometry args={[0.49, 0]} />
        <meshStandardMaterial color="#2e3a47" metalness={0.54} roughness={0.35} />
      </mesh>
      <mesh position={[0, 0.08, 0.36]} scale={[0.92, 0.53, 0.63]}>
        <octahedronGeometry args={[0.33, 0]} />
        <meshStandardMaterial emissive="#ffc06d" color="#fff3d8" emissiveIntensity={2.2} />
      </mesh>
      <group rotation={[Math.PI / 2, 0, 0]} position={[0, -0.13, 0]}>
        <mesh>
          <torusGeometry args={[0.48, 0.056, 5, 6]} />
          <meshStandardMaterial color="#7c898d" metalness={0.62} roughness={0.4} />
        </mesh>
      </group>
      <Box at={[-0.28, 0.18, 0.035]} size={[0.12, 0.11, 0.48]} color="#333b47" />
      <Box at={[0.28, 0.18, 0.035]} size={[0.12, 0.11, 0.48]} color="#333b47" />
    </>
  )
}

export function Overview() {
  const { camera } = useThree()
  useEffect(() => {
    camera.position.set(14, 7, 15)
    camera.lookAt(-1, 1.8, -12)
  }, [camera])
  return null
}

interface ActionProps {
  game: Game
  input: RefObject<Input>
  paused: RefObject<boolean>
  hit: RefObject<HTMLDivElement | null>
  hurt: RefObject<HTMLDivElement | null>
  onHud: (hud: Hud) => void
}

export function Action({ game, input, paused, hit, hurt, onHud }: ActionProps) {
  const weapon = useRef<Group>(null)
  const drones = useRef<(Group | null)[]>([])
  const bolts = useRef<InstancedMesh>(null)
  const sparks = useRef<InstancedMesh>(null)
  const muzzle = useRef<Mesh>(null)
  const accumulator = useRef(0)
  const hudTimer = useRef(0)
  const lastHud = useRef<Hud | null>(null)
  const transform = useRef(new Object3D())
  const color = useRef(new Color())
  const orientation = useRef(new Euler(0, 0, 0, 'YXZ'))
  const offset = useRef(new Vector3())
  const { camera } = useThree()

  useFrame((_, delta) => {
    if (game.disposed) return
    const controls = input.current
    orientation.current.set(controls.pitch, controls.yaw, 0, 'YXZ')
    camera.quaternion.setFromEuler(orientation.current)
    game.forward.set(0, 0, -1).applyQuaternion(camera.quaternion)
    if (!paused.current) {
      accumulator.current += Math.min(delta, 0.067)
      while (accumulator.current >= STEP) {
        game.tick(controls)
        accumulator.current -= STEP
      }
    } else {
      accumulator.current = 0
    }
    const down = game.hud.phase === 'down'
    camera.position.copy(game.eye)
    if (down) camera.position.y -= 0.42
    if (camera instanceof PerspectiveCamera) {
      const fast = game.playerMotion.lengthSq() > 40 && !paused.current
      const fov = MathUtils.damp(camera.fov, fast ? 78 : 72, 9, delta)
      if (Math.abs(fov - camera.fov) > 0.02) {
        camera.fov = fov
        camera.updateProjectionMatrix()
      }
    }

    if (weapon.current) {
      const reloadDrop = game.hud.reloading ? 0.18 : 0
      const bob = Math.min(0.022, game.playerMotion.length() * 0.003)
      offset.current.set(0.31 + Math.sin(game.stride) * bob, -0.29 - reloadDrop + Math.cos(game.stride * 2) * bob, -0.68 + game.kick * 0.085)
      weapon.current.position.copy(offset.current.applyQuaternion(camera.quaternion).add(camera.position))
      weapon.current.quaternion.copy(camera.quaternion)
      weapon.current.rotateX(game.kick * 0.115 - reloadDrop)
      weapon.current.visible = !down
    }
    if (muzzle.current) muzzle.current.visible = game.kick > 0.75

    drones.current.forEach((mesh, i) => {
      if (!mesh) return
      const enemy = game.enemies[i]
      mesh.visible = !!enemy
      if (!enemy) return
      const p = enemy.body.translation()
      const profile = DRONES[enemy.kind]
      mesh.position.set(p.x, p.y + 0.055 * Math.sin(6 * performance.now() / 1000 + i), p.z)
      mesh.rotation.set(enemy.recoil * -0.16, enemy.aim, enemy.side * 0.12)
      mesh.scale.setScalar(profile.radius / 0.49)
      const core = (mesh.children[1] as Mesh).material as MeshStandardMaterial
      core.emissive.set(enemy.flash ? '#fff9dc' : profile.color)
      core.emissiveIntensity = enemy.flash ? 5 : game.telegraph(enemy) ? 3.5 : 1.05
    })

    const dummy = transform.current
    if (bolts.current) {
      bolts.current.count = game.bolts.length
      game.bolts.forEach((bolt, i) => {
        dummy.position.copy(bolt.position)
        dummy.lookAt(offset.current.copy(bolt.position).add(bolt.direction))
        const width = bolt.friendly ? 0.032 : 0.085
        dummy.scale.set(width, width, bolt.friendly ? 0.85 : 0.47)
        dummy.updateMatrix()
        bolts.current!.setMatrixAt(i, dummy.matrix)
        bolts.current!.setColorAt(i, color.current.set(bolt.color))
      })
      bolts.current.instanceMatrix.needsUpdate = true
      if (bolts.current.instanceColor) bolts.current.instanceColor.needsUpdate = true
    }
    if (sparks.current) {
      sparks.current.count = game.sparks.length
      game.sparks.forEach((spark, i) => {
        dummy.position.copy(spark.position)
        dummy.rotation.set(spark.life * 7, i, 0)
        dummy.scale.setScalar(0.035 + spark.life * 0.16)
        dummy.updateMatrix()
        sparks.current!.setMatrixAt(i, dummy.matrix)
        sparks.current!.setColorAt(i, color.current.set(spark.color))
      })
      sparks.current.instanceMatrix.needsUpdate = true
      if (sparks.current.instanceColor) sparks.current.instanceColor.needsUpdate = true
    }
    if (hit.current) hit.current.style.opacity = String(Math.min(1, game.hit * 8))
    if (hurt.current) hurt.current.style.opacity = String(game.hurt * 2.3)

    // Only send changed HUD values to React, at most 12 times a second during combat.
    hudTimer.current += delta
    if (hudTimer.current >= 1 / 12 || lastHud.current?.phase !== game.hud.phase) {
      hudTimer.current = 0
      if (!lastHud.current || (Object.keys(game.hud) as (keyof Hud)[]).some(key => lastHud.current?.[key] !== game.hud[key])) {
        lastHud.current = { ...game.hud }
        onHud(lastHud.current)
      }
    }
  })

  return (
    <>
      {Array.from({ length: DRONE_CAPACITY }, (_, i) => (
        <group key={i} visible={false} ref={mesh => { drones.current[i] = mesh }}>
          <DroneModel />
        </group>
      ))}
      <group ref={weapon}>
        <Spindle color={game.arena.palette.accent} />
        <mesh ref={muzzle} position={[0, -0.02, -0.43]} scale={[0.095, 0.095, 0.17]} visible={false}>
          <octahedronGeometry />
          <meshBasicMaterial color={game.arena.palette.accent} />
        </mesh>
      </group>
      <instancedMesh ref={bolts} args={[undefined, undefined, BOLT_CAPACITY]} frustumCulled={false}>
        <boxGeometry />
        <meshBasicMaterial toneMapped={false} />
      </instancedMesh>
      <instancedMesh ref={sparks} args={[undefined, undefined, SPARK_CAPACITY]} frustumCulled={false}>
        <octahedronGeometry />
        <meshBasicMaterial toneMapped={false} />
      </instancedMesh>
    </>
  )
}

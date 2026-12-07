import { useState } from 'react'
import { Canvas } from '@react-three/fiber'
import { ContactShadows, Float, MeshWobbleMaterial, OrbitControls, Sparkles } from '@react-three/drei'
import { Badge, Button, Card, CardContent, CardHeader, CardTitle, Icon, Label, Slider, Textarea } from '@llamarun/ui'
import { call, emit, usePluginState } from '@llamarun/plugin'

interface Item {
  shape: string
  color: string
  position: [number, number, number]
  scale: number
  wobble: number
}

function Geometry({ shape }: { shape: string }) {
  switch (shape) {
    case 'sphere':
      return <sphereGeometry args={[1, 48, 48]} />
    case 'torus':
      return <torusGeometry args={[0.8, 0.3, 32, 96]} />
    case 'cone':
      return <coneGeometry args={[0.9, 1.6, 48]} />
    case 'cylinder':
      return <cylinderGeometry args={[0.7, 0.7, 1.4, 48]} />
    case 'knot':
      return <torusKnotGeometry args={[0.7, 0.25, 160, 24]} />
    case 'icosahedron':
      return <icosahedronGeometry args={[1, 0]} />
    default:
      return <boxGeometry args={[1.3, 1.3, 1.3]} />
  }
}

function Thing({ item, selected, onSelect }: { item: Item; selected: boolean; onSelect: () => void }) {
  return (
    <Float speed={item.wobble > 0 ? 2 : 0} floatIntensity={item.wobble} rotationIntensity={item.wobble}>
      <mesh
        position={item.position}
        scale={item.scale}
        castShadow
        onClick={(e) => {
          e.stopPropagation()
          onSelect()
        }}
      >
        <Geometry shape={item.shape} />
        <MeshWobbleMaterial color={item.color} factor={item.wobble * 0.6} speed={1.5} roughness={0.35} metalness={0.2} emissive={selected ? '#ffffff' : '#000000'} emissiveIntensity={selected ? 0.15 : 0} />
      </mesh>
    </Float>
  )
}

export default function Studio() {
  const { objects = [], shapes = [] } = usePluginState<{ objects: Item[]; shapes: string[] }>()
  const [selected, setSelected] = useState<number | null>(null)
  const [prompt, setPrompt] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const current = selected !== null ? objects[selected] : undefined

  const save = (next: Item[]): void => emit('save', next)
  const update = (patch: Partial<Item>): void => {
    if (selected === null) return
    save(objects.map((o, i) => (i === selected ? { ...o, ...patch } : o)))
  }
  const add = (shape: string): void => {
    const position: [number, number, number] = [Math.random() * 6 - 3, 0.6, Math.random() * 4 - 2]
    save([...objects, { shape, color: `#${Math.floor(Math.random() * 0xffffff).toString(16).padStart(6, '0')}`, position, scale: 0.6, wobble: 0 }])
    setSelected(objects.length)
  }
  const design = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      await call('design', prompt)
      setSelected(null)
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex h-full">
      <div className="relative flex-1">
        <Canvas shadows camera={{ position: [5, 4, 6], fov: 45 }} onPointerMissed={() => setSelected(null)}>
          <color attach="background" args={['#101418']} />
          <ambientLight intensity={0.5} />
          <directionalLight position={[5, 8, 5]} intensity={1.4} castShadow shadow-mapSize={[1024, 1024]} />
          <pointLight position={[-4, 3, -3]} intensity={30} color="#e0752d" />
          {objects.map((item, i) => (
            <Thing key={i} item={item} selected={i === selected} onSelect={() => setSelected(i)} />
          ))}
          <Sparkles count={60} scale={[10, 4, 10]} position={[0, 2, 0]} size={2} speed={0.3} opacity={0.5} />
          <ContactShadows position={[0, 0, 0]} opacity={0.6} scale={14} blur={2.2} far={5} />
          <OrbitControls makeDefault enableDamping maxPolarAngle={Math.PI / 2.1} />
        </Canvas>
        <Badge variant="secondary" className="absolute bottom-3 left-3">
          Drag to orbit · scroll to zoom · click an object to edit it
        </Badge>
      </div>

      <div className="flex w-72 flex-col gap-3 overflow-auto border-l p-4">
        <Card className="gap-3 py-4">
          <CardHeader className="px-4">
            <CardTitle className="flex items-center gap-2 text-sm">
              <Icon name="sparkles" className="size-4" /> Describe a scene
            </CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-2 px-4">
            <Textarea rows={3} value={prompt} placeholder="A tiny solar system with a glowing sun" onChange={(e) => setPrompt(e.target.value)} />
            <Button disabled={busy || !prompt.trim()} onClick={design}>
              <Icon name={busy ? 'loader-circle' : 'wand-sparkles'} className={busy ? 'animate-spin' : ''} /> {busy ? 'Designing…' : 'Let the model lay it out'}
            </Button>
            {error && <p className="text-xs text-destructive">{error}</p>}
          </CardContent>
        </Card>

        <div>
          <Label className="mb-2 block text-xs text-muted-foreground">Add a shape</Label>
          <div className="flex flex-wrap gap-1.5">
            {shapes.map((s) => (
              <Button key={s} size="sm" variant="outline" onClick={() => add(s)}>
                {s}
              </Button>
            ))}
          </div>
        </div>

        {current ? (
          <Card className="gap-3 py-4">
            <CardHeader className="px-4">
              <CardTitle className="text-sm capitalize">{current.shape}</CardTitle>
            </CardHeader>
            <CardContent className="flex flex-col gap-4 px-4">
              <div className="flex items-center justify-between">
                <Label>Color</Label>
                <input type="color" value={current.color} onChange={(e) => update({ color: e.target.value })} className="h-7 w-12 cursor-pointer rounded border bg-transparent" />
              </div>
              <div className="flex flex-col gap-2">
                <Label>Size</Label>
                <Slider min={0.2} max={2} step={0.05} value={[current.scale]} onValueChange={([v]) => update({ scale: v })} />
              </div>
              <div className="flex flex-col gap-2">
                <Label>Wobble</Label>
                <Slider min={0} max={1} step={0.05} value={[current.wobble]} onValueChange={([v]) => update({ wobble: v })} />
              </div>
              <div className="flex flex-col gap-2">
                <Label>Height</Label>
                <Slider min={0} max={4} step={0.05} value={[current.position[1]]} onValueChange={([v]) => update({ position: [current.position[0], v, current.position[2]] })} />
              </div>
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  save(objects.filter((_, i) => i !== selected))
                  setSelected(null)
                }}
              >
                <Icon name="trash-2" /> Remove
              </Button>
            </CardContent>
          </Card>
        ) : (
          <p className="text-xs text-muted-foreground">{objects.length} objects. Click one in the scene to change it.</p>
        )}
      </div>
    </div>
  )
}

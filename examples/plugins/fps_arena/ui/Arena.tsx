import { Component, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { Canvas } from '@react-three/fiber'
import RAPIER from '@dimforge/rapier3d-compat'
import { call, emit, usePluginState } from '@llamarun/plugin'
import { DEFAULT_ARENA, MAGAZINE, type Arena, type Order, type Report } from './mission'
import { Game, type Hud, type Input } from './game'
import { Action, Overview, Terrain } from './Scene'
import './arena.css'

interface Design {
  arena: Arena
  designed: boolean
}

type Capture = 'starting' | 'locked' | 'manual' | 'paused'

const KEYS = new Set(['KeyW', 'KeyA', 'KeyS', 'KeyD', 'ShiftLeft', 'ShiftRight', 'Space', 'KeyR'])
const blankInput = (): Input => ({ keys: new Set(), firing: false, shot: false, reload: false, jump: false, yaw: 0, pitch: 0 })
let physics: Promise<void> | undefined

class ViewBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  render() {
    return this.state.failed
      ? <p className="sg-render-error" role="alert">WebGL could not start. Stillglass Relay needs hardware-accelerated graphics.</p>
      : this.props.children
  }
}

function Controls({ manual = false }: { manual?: boolean }) {
  return (
    <div className="sg-controls">
      <span><kbd>WASD</kbd> Move</span><span><kbd>{manual ? 'Right drag' : 'Mouse'}</kbd> Aim</span>
      <span><kbd>Click</kbd> Fire</span><span><kbd>R</kbd> Reload</span>
      <span><kbd>Space</kbd> Jump</span><span><kbd>Shift</kbd> Sprint</span><span><kbd>Esc</kbd> Pause</span>
    </div>
  )
}

function HudStrip({ hud, best }: { hud: Hud; best: number }) {
  return (
    <>
      <div className="sg-top">
        <div><span>WAVE</span><strong>{String(hud.wave).padStart(2, '0')}<small> / {String(hud.total).padStart(2, '0')}</small></strong></div>
        <div className="sg-wave-status">{hud.phase === 'rearm' ? `Next wave in ${hud.countdown}s` : `${hud.remaining} drone${hud.remaining === 1 ? '' : 's'} on radar`}</div>
        <div className="sg-score"><span>SCORE</span><strong>{hud.score.toLocaleString()}</strong><small>BEST {best.toLocaleString()}</small></div>
      </div>
      <div className="sg-bottom">
        <div className="sg-hull"><span>HULL</span><strong>{hud.health}<small>%</small></strong><progress value={hud.health} max={100} aria-label="Hull integrity" /></div>
        <div className="sg-radio" role="status"><span>RELAY RADIO</span><p>{hud.radio}</p></div>
        <div className="sg-ammo"><span>SPINDLE REPEATER</span><strong>{String(hud.ammo).padStart(2, '0')}<small> / {MAGAZINE}</small></strong>
          {(hud.reloading || hud.ammo === 0) && <small className="sg-ammo-status">{hud.reloading ? 'RELOADING' : 'R TO RELOAD'}</small>}
        </div>
      </div>
    </>
  )
}

export default function StillglassArena() {
  const { lastArena, highScore = 0 } = usePluginState<{ lastArena?: Arena | null; highScore?: number }>()
  const [theme, setTheme] = useState('')
  const [ready, setReady] = useState(false)
  const [error, setError] = useState('')
  const [draft, setDraft] = useState<Design | null>(null)
  const [request, setRequest] = useState<'design' | 'command' | null>(null)
  const [game, setGame] = useState<Game | null>(null)
  const [hud, setHud] = useState<Hud | null>(null)
  const [mode, setMode] = useState<Capture>('paused')
  const [localBest, setLocalBest] = useState(0)
  const stage = useRef<HTMLElement>(null)
  const hit = useRef<HTMLDivElement>(null)
  const hurt = useRef<HTMLDivElement>(null)
  const controls = useRef(blankInput())
  const paused = useRef(true)
  const liveGame = useRef<Game | null>(null)
  const captureMode = useRef<Capture>('paused')
  const modelBusy = useRef(false)
  const manualDrag = useRef(false)
  const best = useRef(0)
  const mounted = useRef(false)

  useEffect(() => {
    mounted.current = true
    // The compat package decodes its embedded WASM in memory.
    physics ??= RAPIER.init().catch(err => {
      physics = undefined
      throw err
    })
    void physics.then(() => {
      if (mounted.current) setReady(true)
    }).catch(() => {
      if (mounted.current) setError('The physics engine could not start. Reopen the panel to try again.')
    })
    return () => {
      mounted.current = false
      liveGame.current?.dispose()
      liveGame.current = null
      if (document.pointerLockElement === stage.current) document.exitPointerLock()
    }
  }, [])

  useEffect(() => {
    best.current = Math.max(best.current, highScore)
  }, [highScore])

  function setCapture(next: Capture) {
    captureMode.current = next
    paused.current = next !== 'locked' && next !== 'manual'
    setMode(next)
  }

  useEffect(() => {
    const clearInput = () => {
      const { yaw, pitch } = controls.current
      controls.current = { ...blankInput(), yaw, pitch }
      manualDrag.current = false
    }
    const pause = () => {
      clearInput()
      setCapture('paused')
      if (document.pointerLockElement === stage.current) document.exitPointerLock()
    }
    const lockChanged = () => {
      if (document.pointerLockElement === stage.current) {
        if (captureMode.current === 'starting') setCapture('locked')
        else document.exitPointerLock()
      } else if (captureMode.current === 'locked') {
        pause()
      }
    }
    const lockFailed = () => {
      if (captureMode.current === 'starting') setCapture('manual')
    }
    const move = (event: MouseEvent) => {
      if (paused.current || (captureMode.current === 'manual' && !manualDrag.current)) return
      controls.current.yaw -= event.movementX * 0.00235
      controls.current.pitch = Math.max(-1.4, Math.min(1.4, controls.current.pitch - event.movementY * 0.00235))
    }
    const keyDown = (event: KeyboardEvent) => {
      if (event.code === 'Escape' && captureMode.current === 'manual') {
        event.preventDefault()
        pause()
      }
      if (paused.current || !KEYS.has(event.code)) return
      event.preventDefault()
      controls.current.keys.add(event.code)
      if (event.repeat) return
      if (event.code === 'Space') controls.current.jump = true
      if (event.code === 'KeyR') controls.current.reload = true
    }
    const keyUp = (event: KeyboardEvent) => controls.current.keys.delete(event.code)
    const mouseUp = (event: MouseEvent) => {
      if (event.button === 0) controls.current.firing = false
      if (event.button === 2) manualDrag.current = false
    }
    const visibility = () => { if (document.hidden) pause() }
    document.addEventListener('pointerlockchange', lockChanged)
    document.addEventListener('pointerlockerror', lockFailed)
    document.addEventListener('visibilitychange', visibility)
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', mouseUp)
    window.addEventListener('keydown', keyDown)
    window.addEventListener('keyup', keyUp)
    window.addEventListener('blur', pause)
    return () => {
      document.removeEventListener('pointerlockchange', lockChanged)
      document.removeEventListener('pointerlockerror', lockFailed)
      document.removeEventListener('visibilitychange', visibility)
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', mouseUp)
      window.removeEventListener('keydown', keyDown)
      window.removeEventListener('keyup', keyUp)
      window.removeEventListener('blur', pause)
    }
  }, [])

  function capture() {
    const element = stage.current
    if (!element) return
    element.focus()
    if (!element.requestPointerLock) {
      setCapture('manual')
      return
    }
    setCapture('starting')
    const manual = () => { if (captureMode.current === 'starting') setCapture('manual') }
    try {
      void Promise.resolve(element.requestPointerLock()).catch(manual)
    } catch {
      manual()
    }
  }

  async function design(event: FormEvent) {
    event.preventDefault()
    if (!theme.trim() || modelBusy.current) return
    modelBusy.current = true
    setRequest('design')
    setDraft(null)
    try {
      const result = await call<Design>('design', theme.trim())
      if (mounted.current) setDraft(result)
    } catch {
      if (mounted.current) setDraft({ arena: DEFAULT_ARENA, designed: false })
    } finally {
      modelBusy.current = false
      if (mounted.current) setRequest(null)
    }
  }

  async function command(report: Report, owner: Game) {
    if (modelBusy.current) return
    modelBusy.current = true
    setRequest('command')
    try {
      const result = await call<Order | null>('command', report)
      if (result && liveGame.current === owner) owner.receiveOrder(report.nextIndex, result)
    } catch {
      // The local wave schedule is already running.
    } finally {
      modelBusy.current = false
      if (mounted.current) setRequest(null)
    }
  }

  function launch(arena: Arena) {
    if (!ready) return
    const next = new Game(arena, report => void command(report, next), score => {
      if (score <= best.current) return
      best.current = score
      setLocalBest(score)
      emit('score', score)
    })
    liveGame.current?.dispose()
    liveGame.current = next
    controls.current = blankInput()
    setHud({ ...next.hud })
    setGame(next)
    emit('remember', arena)
    capture()
  }

  function lobby() {
    setCapture('paused')
    if (document.pointerLockElement === stage.current) document.exitPointerLock()
    liveGame.current?.dispose()
    liveGame.current = null
    setGame(null)
    setHud(null)
  }

  function updateHud(next: Hud) {
    setHud(next)
    if (next.phase === 'down' || next.phase === 'clear') {
      setCapture('paused')
      if (document.pointerLockElement === stage.current) document.exitPointerLock()
    }
  }

  const arena = game?.arena ?? draft?.arena ?? lastArena ?? DEFAULT_ARENA
  const ended = hud?.phase === 'down' || hud?.phase === 'clear'
  const record = Math.max(highScore, localBest)
  const designDisabled = request !== null || !theme.trim()

  return (
    <main
      className="sg-arena" ref={stage} tabIndex={-1} aria-label="Stillglass Relay"
      onMouseDown={event => {
        if (paused.current) return
        if (event.button === 0) controls.current.firing = controls.current.shot = true
        if (event.button === 2 && captureMode.current === 'manual') manualDrag.current = true
      }}
      onContextMenu={event => { if (game) event.preventDefault() }}
    >
      <div className="sg-scene">
        <ViewBoundary>
          <Canvas camera={{ fov: 72, near: 0.045, far: 95 }} dpr={[1, 1.5]} fallback={<p className="sg-render-error">WebGL is unavailable.</p>}>
            <Terrain arena={arena} />
            {game ? <Action game={game} input={controls} paused={paused} hit={hit} hurt={hurt} onHud={updateHud} /> : <Overview />}
          </Canvas>
        </ViewBoundary>
      </div>

      {!game && (
        <div className="sg-lobby">
          <header className="sg-lobby-header"><span className="sg-signal" /> RELAY DEFENSE <small>BEST {record.toLocaleString()}</small></header>
          <section className="sg-mission">
            <h1>Stillglass<br />Relay</h1>
            <p className="sg-intro">Hold the signal through five waves of rogue survey drones.</p>
            <form onSubmit={design}>
              <label htmlFor="sg-theme">Mission theme</label>
              <div className="sg-field">
                <input id="sg-theme" maxLength={240} value={theme} placeholder="A flooded subway station at night" onChange={event => setTheme(event.target.value)} />
                <button disabled={designDisabled}>Design arena</button>
              </div>
            </form>
            {request === 'design' && <p className="sg-report" role="status">Drafting your arena. You can deploy to the Silt Exchange now.</p>}
            {request === 'command' && <p className="sg-report" role="status">The commander is still responding. You can deploy while it finishes.</p>}
            {draft && (
              <div className="sg-draft">
                <strong>{draft.arena.title}</strong>
                <p>{draft.designed ? draft.arena.brief : 'The model is unavailable or returned an unusable layout. The Silt Exchange is ready.'}</p>
                {draft.designed && <button className="sg-primary" disabled={!ready} onClick={() => launch(draft.arena)}>Deploy to this arena</button>}
              </div>
            )}
            <div className="sg-deploy">
              <button className={draft?.designed ? undefined : 'sg-primary'} disabled={!ready} onClick={() => launch(DEFAULT_ARENA)}>Enter Silt Exchange</button>
              {lastArena && <button disabled={!ready} onClick={() => launch(lastArena)}>Replay {lastArena.title}</button>}
            </div>
            {!ready && <p className="sg-report" role={error ? 'alert' : 'status'}>{error || 'Starting physics…'}</p>}
          </section>
          <Controls />
        </div>
      )}

      {game && hud && (
        <>
          <div className="sg-hud"><HudStrip hud={hud} best={record} /></div>
          <div className="sg-hurt" ref={hurt} aria-hidden="true" />
          {!ended && <div className="sg-crosshair" aria-hidden="true"><i /><div className="sg-hit" ref={hit}>×</div></div>}
        </>
      )}

      {game && hud && (ended || mode === 'paused' || mode === 'starting') && (
        <div className="sg-overlay">
          <section>
            <p className="sg-marker">{game.arena.title}</p>
            <h2>{hud.phase === 'down' ? 'Signal lost' : hud.phase === 'clear' ? 'Signal secure' : 'Relay on hold'}</h2>
            {ended && <p>{hud.score.toLocaleString()} points · Wave {hud.wave} of {hud.total}</p>}
            <div className="sg-overlay-actions">
              {ended
                ? <button className="sg-primary" onClick={() => launch(game.arena)}>Restart run</button>
                : <button className="sg-primary" disabled={mode === 'starting'} onClick={capture}>{mode === 'starting' ? 'Capturing mouse…' : 'Resume run'}</button>}
              <button onClick={lobby}>Mission menu</button>
            </div>
            {!ended && <Controls />}
          </section>
        </div>
      )}
      {game && mode === 'manual' && !ended && <div className="sg-manual"><Controls manual /></div>}
    </main>
  )
}

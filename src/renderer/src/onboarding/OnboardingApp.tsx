import { Fragment, useCallback, useEffect, useState, type ReactNode } from 'react'
import { ArrowLeft, FileCode2, LoaderCircle, LogIn } from 'lucide-react'
import { DEFAULT_HOTKEY } from '@shared/constants'
import type { UserProfile } from '@shared/types'
import { ProfileMark } from '@/components/brand/ProfileMark'
import { api, useIpcEvent } from '@/hooks/use-llamarun'
import { cn } from '@/lib/utils'
import { prettyAccelerator } from '../settings/HotkeyRecorder'

type Where = 'local' | 'cloud'

const PRIMARY = 'inline-flex h-[38px] items-center justify-center gap-1.5 rounded-[12px] bg-primary px-[18px] font-semibold text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-60'
const QUIET = 'inline-flex h-[38px] items-center justify-center gap-1.5 rounded-[12px] px-4 font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground'

/** The shortcut as real keycaps, the last one in plum (from the website's hero). */
function Keys({ accelerator }: { accelerator: string }) {
  const keys = prettyAccelerator(accelerator)
  return (
    <div className="flex items-center gap-2" aria-label={keys.join(' + ')}>
      {keys.map((k, i) => (
        <Fragment key={i}>
          {i > 0 && <span className="text-muted-foreground">+</span>}
          <span
            className={cn(
              'grid h-[50px] min-w-[54px] place-items-center rounded-[12px] border px-3 font-semibold',
              i === keys.length - 1
                ? 'border-transparent bg-primary text-primary-foreground shadow-[inset_0_-3px_0_rgb(0_0_0/22%),0_10px_26px_-10px_var(--primary)]'
                : 'border-(--glass-edge) bg-(--glass-chip) shadow-[inset_0_-3px_0_var(--line),inset_0_1px_0_var(--glass-hl)]'
            )}
          >
            {k}
          </span>
        </Fragment>
      ))}
    </div>
  )
}

function Choice({ on, title, note, onClick }: { on: boolean; title: string; note: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={on}
      className={cn('flex flex-col gap-0.5 rounded-[14px] border bg-(--glass-chip) px-3.5 py-3 text-left transition-shadow', on ? 'border-primary shadow-[0_0_0_1px_var(--primary)]' : 'border-(--glass-edge)')}
    >
      <b className="text-sm font-semibold">{title}</b>
      <small className="text-xs text-muted-foreground">{note}</small>
    </button>
  )
}

function Dots({ step, count }: { step: number; count: number }) {
  return (
    <div className="flex gap-1.5" aria-label={`Step ${step + 1} of ${count}`}>
      {Array.from({ length: count }, (_, i) => (
        <i key={i} className={cn('block h-1.5 w-1.5 rounded-full bg-border transition-all', i === step && 'w-[18px] bg-primary')} />
      ))}
    </div>
  )
}

/** The first-run card: one glass card in the middle of the window, a step at a time. */
function Card({ children }: { children: ReactNode }) {
  return (
    <div className="glass-raised animate-in fade-in zoom-in-95 flex w-[520px] max-w-[calc(100vw-48px)] flex-col items-center gap-4 rounded-[22px] px-8 py-[30px] text-center duration-300">
      {children}
    </div>
  )
}

function SignIn({ onDone, onBack }: { onDone: (mode: 'signin' | 'skip') => void; onBack: () => void }) {
  const [waiting, setWaiting] = useState(false)
  useIpcEvent(
    'auth:changed',
    useCallback(
      (p: UserProfile) => {
        if (waiting && p.signedIn) onDone('signin')
      },
      [waiting, onDone]
    )
  )
  return (
    <>
      <span className="grid size-16 place-items-center rounded-2xl bg-(--accent-soft) text-primary">
        <LogIn className="size-7" />
      </span>
      <h2 className="text-[26px] font-bold tracking-[-0.025em]">Sign in for cloud models</h2>
      <p className="max-w-[40ch] text-muted-foreground">Gemini and OpenAI models run through your Llama Run account. The free plan is included; local models keep working without it.</p>
      {waiting ? (
        <div className="flex flex-col items-center gap-2">
          <span className="flex items-center gap-2 text-sm">
            <LoaderCircle className="size-4 animate-spin" /> Waiting for the browser…
          </span>
          <button type="button" className={QUIET} onClick={() => setWaiting(false)}>
            Cancel
          </button>
        </div>
      ) : (
        <div className="flex items-center gap-2">
          <button type="button" className={QUIET} onClick={onBack}>
            <ArrowLeft className="size-4" /> Back
          </button>
          <button
            type="button"
            className={PRIMARY}
            onClick={() => {
              setWaiting(true)
              void api.auth.signIn()
            }}
          >
            Sign in or create an account
          </button>
          <button type="button" className={QUIET} onClick={() => onDone('skip')}>
            Not now
          </button>
        </div>
      )}
    </>
  )
}

export function OnboardingApp() {
  const [step, setStep] = useState(0)
  const [where, setWhere] = useState<Where>('local')
  const [hotkey, setHotkey] = useState(DEFAULT_HOTKEY)
  useEffect(() => {
    void api.settings.hotkeyStatus().then((s) => setHotkey(s.active ?? s.requested))
  }, [])
  const finish = useCallback((mode: 'signin' | 'skip') => void api.onboarding.finish(mode), [])

  return (
    <div className="grid h-full place-items-center p-6">
      <Card key={step}>
        {step === 0 && (
          <>
            <ProfileMark size={72} mode="idle" />
            <h2 className="text-[26px] font-bold tracking-[-0.025em]">Welcome to Llama Run</h2>
            <p className="max-w-[40ch] text-muted-foreground">Your assistant is always three keys away. Try it from any app.</p>
            <Keys accelerator={hotkey} />
            <div className="grid w-full grid-cols-2 gap-2.5">
              <Choice on={where === 'local'} title="Run models on this PC" note="Free and private, uses Ollama" onClick={() => setWhere('local')} />
              <Choice on={where === 'cloud'} title="Use cloud models" note="Gemini and OpenAI, needs sign-in" onClick={() => setWhere('cloud')} />
            </div>
            <button type="button" className={PRIMARY} onClick={() => setStep(1)}>
              Continue
            </button>
          </>
        )}
        {step === 1 && (
          <>
            <span className="glass-chip grid size-16 place-items-center rounded-2xl">
              <FileCode2 className="size-7 text-primary" />
            </span>
            <h2 className="text-[26px] font-bold tracking-[-0.025em]">It grows with plugins</h2>
            <p className="max-w-[42ch] text-muted-foreground">
              Plugins add tools, attach sources and panels. Python comes bundled and each plugin’s packages install on their own, so there is nothing else to set up.
            </p>
            <div className="flex items-center gap-2">
              <button type="button" className={QUIET} onClick={() => setStep(0)}>
                <ArrowLeft className="size-4" /> Back
              </button>
              <button type="button" className={PRIMARY} onClick={() => (where === 'cloud' ? setStep(2) : finish('skip'))}>
                {where === 'cloud' ? 'Continue' : 'Start chatting'}
              </button>
            </div>
          </>
        )}
        {step === 2 && <SignIn onDone={finish} onBack={() => setStep(1)} />}
        <Dots step={step} count={where === 'cloud' ? 3 : 2} />
        {step === 0 && <p className="text-xs text-muted-foreground">Llama Run shares anonymous usage counts, never your messages or files. You can turn this off in Settings.</p>}
      </Card>
    </div>
  )
}

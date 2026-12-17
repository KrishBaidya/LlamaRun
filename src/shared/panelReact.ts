import type * as ReactModule from 'react'

type React = typeof ReactModule
type EffectHook = React['useEffect']

/** The same hook, but only a cleanup function that the effect returns reaches React; anything else is dropped. */
function cleanupOnly(hook: EffectHook): EffectHook {
  return (effect, deps) =>
    hook(() => {
      const cleanup: unknown = effect()
      return typeof cleanup === 'function' ? (cleanup as () => void) : undefined
    }, deps)
}

/**
 * The React that compiled panels get for `import ... from 'react'`: effect hooks ignore whatever an effect
 * returns unless it is a cleanup function. Chromium's scroll methods return a Promise now, so the everyday
 * `useEffect(() => ref.current?.scrollIntoView())` gave React a Promise as its cleanup, and the panel crashed
 * ("d is not a function") as soon as that part of it unmounted, e.g. on switching tabs.
 */
export function panelReact(react: React): React {
  const wrapped = {
    ...react,
    useEffect: cleanupOnly(react.useEffect),
    useLayoutEffect: cleanupOnly(react.useLayoutEffect),
    useInsertionEffect: cleanupOnly(react.useInsertionEffect)
  }
  // `import React from 'react'` reads either the module or its `default`: both have to be the wrapped one.
  return Object.assign(wrapped, { default: wrapped })
}

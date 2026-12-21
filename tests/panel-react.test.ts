import type * as ReactModule from 'react'
import { describe, expect, it } from 'vitest'
import { panelReact } from '../src/shared/panelReact'

type Effect = () => unknown

/** A stand-in React whose effect hooks record what they're given, so the effect React would run can be called. */
function fakeReact(): { react: typeof ReactModule; given: Record<string, Effect[]> } {
  const given: Record<string, Effect[]> = { useEffect: [], useLayoutEffect: [], useInsertionEffect: [] }
  const hook = (name: string) => (effect: Effect) => void given[name].push(effect)
  const react = {
    useState: () => 'untouched',
    useEffect: hook('useEffect'),
    useLayoutEffect: hook('useLayoutEffect'),
    useInsertionEffect: hook('useInsertionEffect')
  } as unknown as typeof ReactModule
  return { react, given }
}

describe('panelReact', () => {
  it("drops what a panel's effect returns unless it is a cleanup function", () => {
    const { react, given } = fakeReact()
    const panel = panelReact(react)
    for (const name of ['useEffect', 'useLayoutEffect', 'useInsertionEffect'] as const) {
      // Chromium's scrollIntoView() returns a Promise, which React would call as the cleanup and crash on.
      panel[name](() => Promise.resolve() as never)
      panel[name](() => 42 as never)
      panel[name](() => undefined)
      const cleanup = (): void => {}
      panel[name](() => cleanup)
      expect(given[name].map((effect) => effect())).toEqual([undefined, undefined, undefined, cleanup])
    }
  })

  it('passes deps through and leaves the rest of React alone, for named and default imports alike', () => {
    const seen: unknown[] = []
    const react = { useState: () => 'untouched', useEffect: (_: Effect, deps: unknown) => void seen.push(deps) } as unknown as typeof ReactModule
    const panel = panelReact({ ...react, useLayoutEffect: react.useEffect, useInsertionEffect: react.useEffect })
    const deps = [1, 'a']
    panel.useEffect(() => {}, deps)
    expect(seen).toEqual([deps])
    expect(panel.useState).toBe(react.useState)
    expect((panel as unknown as { default: typeof panel }).default).toBe(panel)
  })
})

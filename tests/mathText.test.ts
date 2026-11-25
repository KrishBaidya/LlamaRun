import { describe, expect, it } from 'vitest'
import { mayHaveMath, normalizeMath } from '../src/shared/mathText'

describe('maths in replies', () => {
  it('turns \\[…\\] into a display block and \\(…\\) into inline maths', () => {
    expect(normalizeMath('Area: \\[ A = \\pi r^2 \\] done')).toBe('Area: \n$$\nA = \\pi r^2\n$$\n done')
    expect(normalizeMath('where \\( r \\) is the radius')).toBe('where $$r$$ is the radius')
  })

  it('reads $…$ as maths only when it looks like TeX, so prices stay text', () => {
    expect(normalizeMath('so $x^2 + y^2 = z^2$ holds')).toBe('so $$x^2 + y^2 = z^2$$ holds')
    expect(normalizeMath('let $n$ be odd')).toBe('let $$n$$ be odd')
    expect(normalizeMath('It costs $5 and $10 with tax.')).toBe('It costs $5 and $10 with tax.')
    expect(normalizeMath('Plans from $9.99 a month')).toBe('Plans from $9.99 a month')
  })

  it('leaves code alone, fenced or inline, even while a fence is still streaming', () => {
    expect(normalizeMath('Run `echo $HOME_x$` then')).toBe('Run `echo $HOME_x$` then')
    expect(normalizeMath('```sh\nprice=$a_b$\n```\nand $a_b$')).toBe('```sh\nprice=$a_b$\n```\nand $$a_b$$')
    expect(normalizeMath('```tex\n\\( x \\)')).toBe('```tex\n\\( x \\)')
  })

  it('skips text with no dollar signs or TeX brackets at all', () => {
    expect(mayHaveMath('Plain answer with (parentheses) and [brackets].')).toBe(false)
    expect(normalizeMath('Plain answer.')).toBe('Plain answer.')
  })
})

import { describe, expect, it } from 'vitest'
import { markdownBlocks } from '../src/shared/markdownBlocks'

describe('splitting a streaming reply into paragraphs', () => {
  it('splits at blank lines', () => {
    expect(markdownBlocks('# Title\n\nFirst line\nsecond line\n\n\n- a\n- b')).toEqual(['# Title', 'First line\nsecond line', '- a\n- b'])
  })

  it('keeps a code block whole, blank lines and all, even while it is still open', () => {
    expect(markdownBlocks('Run:\n\n```py\nx = 1\n\ny = 2\n```\n\nDone')).toEqual(['Run:', '```py\nx = 1\n\ny = 2\n```', 'Done'])
    expect(markdownBlocks('```js\na()\n\nb(')).toEqual(['```js\na()\n\nb('])
  })
})

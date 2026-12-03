import { describe, expect, it } from 'vitest'

const { absolutizeReadme, readmeHtmlToMarkdown } = await import('../src/main/mcp/directory')

describe('MCP server READMEs shown in the app', () => {
  it('turn the HTML READMEs mix in into Markdown, leaving code blocks alone', () => {
    const html = '<div align="center"><a href="https://x.dev"><img src="logo.png" alt="Logo" width="80"/></a><br/><b>Fast</b></div>\n```html\n<div>kept</div>\n```'
    expect(readmeHtmlToMarkdown(html)).toBe('[![Logo](logo.png)](https://x.dev)\nFast\n```html\n<div>kept</div>\n```')
  })

  it('point relative images and links at the GitHub repository', () => {
    expect(absolutizeReadme('![shot](./docs/a.png) [guide](docs/guide.md) [site](https://x.dev) [top](#install)', 'me', 'tool')).toBe(
      '![shot](https://raw.githubusercontent.com/me/tool/HEAD/docs/a.png) [guide](https://github.com/me/tool/blob/HEAD/docs/guide.md) [site](https://x.dev) [top](#install)'
    )
  })
})

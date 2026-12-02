import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const stylesheet = readFileSync(new URL('../../index.css', import.meta.url), 'utf8')

function scrollerRuleBody(): string {
  const match = /(?:^|\n)\s*\.cm-editor \.cm-scroller\s*\{([^}]*)\}/.exec(stylesheet)
  return match?.[1] ?? ''
}

describe('SQL editor font & ligatures', () => {
  it('keeps JetBrains Mono via --font-mono on .cm-editor .cm-scroller', () => {
    expect(scrollerRuleBody()).toMatch(/font-family:\s*var\(--font-mono\)/)
  })

  it('disables programming ligatures (none, liga 0, calt 0) on the editor scroller', () => {
    const body = scrollerRuleBody()
    expect(body).toMatch(/font-variant-ligatures:\s*none/)
    expect(body).toMatch(/font-feature-settings:\s*[^;]*["']liga["']\s*0/)
    expect(body).toMatch(/font-feature-settings:\s*[^;]*["']calt["']\s*0/)
  })
})

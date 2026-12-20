import { describe, it, expect } from 'vitest'
import { CLEANER_CSS, NEUTRALIZE } from './embed-cleaner'

describe('embed cleaner', () => {
  it('ships a runtime that parses as valid JavaScript', () => {
    // executeJavaScript in the provider's main world does exactly this parse.
    // A stray backslash from the escaped regexes in the template literal would
    // throw SyntaxError there and be swallowed by the .catch in
    // hardenEmbedContents — the cleaner would look installed and do nothing.
    expect(() => new Function(NEUTRALIZE)).not.toThrow()
  })

  it('neutralizes the popup and dialog surface', () => {
    expect(NEUTRALIZE).toContain('window.open = function () { return null }')
    expect(NEUTRALIZE).toContain('window.confirm = function () { return false }')
    expect(NEUTRALIZE).toContain('window.onbeforeunload = null')
  })

  it('matches the measured popunder hosts', () => {
    // dollarsrasping.click and histats were observed loading on vidfast/vidcore.
    expect(NEUTRALIZE).toMatch(/dollarsrasping/)
    expect(CLEANER_CSS).toContain('s10.histats.com')
    expect(CLEANER_CSS).toContain('a[href*="ay267.com"]')
  })

  it('never hides the player element itself', () => {
    // Hiding <video> or a generic fixed container leaves a black box, which is
    // worse than the ad it removed. Those tags are excluded in killAdNodes and
    // must never appear in the CSS either.
    expect(CLEANER_CSS).not.toMatch(/^\s*video\s*[,{]/m)
    expect(CLEANER_CSS).not.toMatch(/\bvideo\s*,\s*/)
    expect(NEUTRALIZE).toContain("if (tag === 'VIDEO'")
  })

  it('balances the CSS block so one bad rule cannot void the rest', () => {
    const open = (CLEANER_CSS.match(/{/g) ?? []).length
    const close = (CLEANER_CSS.match(/}/g) ?? []).length
    expect(open).toBe(close)
    expect(open).toBeGreaterThan(0)
  })
})

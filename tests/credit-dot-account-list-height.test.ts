/**
 * Regression guard for the compact quota popover's account list.
 *
 * The popover (.dsm-xdpool-dotpanel) is a flex column capped at 490px with
 * overflow-y:auto. When other sections grow (long model names, extra stats),
 * flex-shrink used to collapse .dsm-xdpool-dotaccts-list to ~0 height: the
 * "本渠道账号" header remained visible but the account cards and their
 * one-click switch buttons disappeared. The list must stay at its natural
 * height (with an internal scrollbar) rather than being squeezed.
 */

import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const css = readFileSync(new URL('../src/client/credit-dot-css.ts', import.meta.url), 'utf8')

function rule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(`(?:^|\\n)${escaped}\\{([^}]*)\\}`).exec(css)
  expect(match, `missing CSS rule: ${selector}`).not.toBeNull()
  return match![1]
}

describe('compact quota popover account list', () => {
  it('does not let flex-shrink collapse the account section', () => {
    expect(rule('.dsm-xdpool-dotaccts')).toContain('flex:none')
  })

  it('keeps a minimum visible height and its own scrollbar on the list', () => {
    const list = rule('.dsm-xdpool-dotaccts-list')
    expect(list).toContain('flex:none')
    expect(list).toContain('min-height:64px')
    expect(list).toContain('overflow-y:auto')
    expect(list).toContain('max-height:220px')
  })

  it('does not let individual account cards shrink below their content', () => {
    expect(rule('.dsm-xdpool-dotacct')).toContain('flex:none')
  })
})

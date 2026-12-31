import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { ARMED_DELETE_TIMEOUT_MS, toggleArmedDelete } from '../src/client/armed-delete.ts'

/**
 * Account removal is two-step inline confirmation now — no native dialog.
 *
 * The transition is a pure function, so the rule "first click only arms,
 * second click fires, another row replaces the armed one" is exercised for real;
 * the DOM-side wiring (timer, ESC, outside click, details collapse) is asserted
 * on the source, the same way this suite checks other browser-only cards.
 */
const section = readFileSync(new URL('../src/client/ChannelPoolSection.tsx', import.meta.url), 'utf8')
const card = readFileSync(new URL('../src/client/account-card.tsx', import.meta.url), 'utf8')
const css = readFileSync(new URL('../src/client/info-center-css.ts', import.meta.url), 'utf8')

describe('two-step delete transition', () => {
  it('first click arms without firing', () => {
    expect(toggleArmedDelete(null, 'buddy:a1')).toEqual({ armed: 'buddy:a1', fire: false })
  })

  it('second click on the same row fires and disarms', () => {
    expect(toggleArmedDelete('buddy:a1', 'buddy:a1')).toEqual({ armed: null, fire: true })
  })

  it('clicking another row cancels the first and arms the second', () => {
    expect(toggleArmedDelete('buddy:a1', 'qoder:a2')).toEqual({ armed: 'qoder:a2', fire: false })
  })

  it('resets after four seconds', () => {
    expect(ARMED_DELETE_TIMEOUT_MS).toBe(4_000)
  })
})

describe('no native confirm on account removal', () => {
  it('the pool calls no window.confirm', () => {
    expect(section).not.toContain('window.confirm(')
    // 删除逻辑本身不再带确认分支
    expect(section).not.toContain("channelpool.deleteConfirm")
  })

  it('the generic and Marvis delete buttons are armed, not confirmed', () => {
    expect(section).toContain('data-delete-key={deleteKey}')
    expect(section).toContain('const deleteArmed = armedDelete === deleteKey')
    expect(section).toContain("data-armed={deleteArmed ? 'true' : undefined}")
    expect(section).toContain(': deleteArmed')
    expect(section).toContain("deletingKey === deleteKey")
    expect(section).toContain('handleDeleteClick(channel.id, account.id)')
    expect(section).toContain('const confirming = deleteArmed')
    expect(section).toContain('if (confirming) setAccountMenuKey(null)')
    expect(section).toContain('clearArmedDelete()')
    expect(section).toContain("event.key === 'Escape'")
    // 旧的「积分明细」折叠已彻底移除。
    expect(section).not.toContain('acct-detail')
    expect(section).not.toContain('积分明细')
  })

  it('the WorkBuddy remove button is two-step too', () => {
    expect(card).toContain('data-armed={armedRemove')
    expect(card).toContain("armedRemove ? '确认移出'")
    expect(card).toContain('ARMED_DELETE_TIMEOUT_MS')
    expect(card).not.toContain('window.confirm(')
  })

  it('armed state uses the dedicated contrast-checked danger fill and ink tokens', () => {
    expect(css).toContain('.app .ic-delete-btn[data-armed="true"]')
    expect(css).toContain('.app .ic-acct-menu-danger[data-armed="true"]')
    expect(css).toContain('background:var(--danger-fill)')
    expect(css).toContain('color:var(--danger-ink)')
    expect(css).not.toContain('color:#ffffff;border-radius:6px;font-weight:600;')
    expect(css).toContain('white-space:nowrap')
  })
})

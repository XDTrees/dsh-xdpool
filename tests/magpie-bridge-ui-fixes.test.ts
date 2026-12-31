/**
 * Offline UI regression tests for the Magpie Bridge / settings-page fixes.
 *
 * Pure source + CSS cascade checks; zero network, zero DOM profile, no real Bridge calls.
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { SWITCH_CSS } from '../src/client/theme-css.ts'

const src = (rel: string): string =>
  readFileSync(new URL(`../src/client/${rel}`, import.meta.url), 'utf8')

interface CssRule {
  selectors: string[]
  body: string
}

function parseCssRules(css: string): CssRule[] {
  const stripped = css.replace(/\/\*[\s\S]*?\*\//gu, '')
  const rules: CssRule[] = []
  const re = /([^{}]+)\{([^{}]*)\}/gu
  let m: RegExpExecArray | null
  while ((m = re.exec(stripped)) !== null) {
    rules.push({
      selectors: (m[1] ?? '').split(',').map(s => s.trim()).filter(Boolean),
      body: m[2] ?? '',
    })
  }
  return rules
}

function effectiveBody(rules: readonly CssRule[], pseudoSelector: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const rule of rules) {
    if (!rule.selectors.includes(pseudoSelector)) continue
    for (const decl of rule.body.split(';')) {
      const idx = decl.indexOf(':')
      if (idx <= 0) continue
      out[decl.slice(0, idx).trim()] = decl.slice(idx + 1).trim()
    }
  }
  return out
}

describe('Magpie Bridge 顶栏位置、可见性与底部高度', () => {
  it('MagpieAwareCard 不再在 PoolCard / Logo / 主导航之前挂载 Bridge 横幅', () => {
    const aware = src('MagpieAwareCard.tsx')
    expect(aware).not.toContain('<LocalBridgeAccessPanel')
    expect(aware).not.toContain("import { LocalBridgeAccessPanel }")
    const nullBranch = aware.slice(aware.indexOf('if (status === null)'), aware.indexOf('return (\n    <MagpieModePanel'))
    expect(nullBranch).toContain('return <PoolCard {...props} />')
  })

  it('Bridge 面板只挂在主导航下方的 Magpie 页（magpieEntry 开启时），并作为 .mbody 子节点', () => {
    const pool = src('PoolCard.tsx')
    expect(pool).toContain(": page === 'magpie' && magpieEntry ? <MagpieFusionPage t={t} bridgePanel={<LocalBridgeAccessPanel />} />")
    // PoolCard 内不得把 LocalBridgeAccessPanel 直接作为 PoolShell / .app 的并列子元素渲染
    expect(pool.match(/<LocalBridgeAccessPanel/gu)).toHaveLength(1)

    const fusion = src('MagpieFusionPage.tsx')
    expect(fusion.match(/<main className="main">/gu)).toHaveLength(1)
    const mbodyIdx = fusion.indexOf('<div className="mbody">')
    const slotIdx = fusion.indexOf('{bridgePanel ?? null}')
    expect(mbodyIdx).toBeGreaterThan(fusion.indexOf('<main className="main">'))
    expect(slotIdx).toBeGreaterThan(mbodyIdx)
  })

  it('Bridge 面板默认收起、外层用设计系统 .card.stack 且不写死高度/吸顶', () => {
    const panel = src('LocalBridgeAccessPanel.tsx')
    expect(panel).toContain('const [open, setOpen] = useState(false)')
    expect(panel).toContain('className="card stack"')
    expect(panel).toContain('className="btn"')
    expect(panel).toContain('aria-expanded={open}')
    expect(panel).not.toMatch(/position:\s*'fixed'/u)
    expect(panel).not.toMatch(/height:\s*'100vh'/u)
    // QuotaCenter 仅在展开分支挂载，收起时不产生额外高度
    expect(panel.indexOf('{open && (')).toBeLessThan(panel.indexOf('<QuotaCenter'))
  })
})

describe('Bridge 展开态排版：输入框宽度与卡片层级', () => {
  it('Bridge 控制地址输入框用 .input 且外层收敛到 maxWidth 360，按钮层级与卡片边框齐全', () => {
    const qc = src('QuotaCenter.tsx')
    const start = qc.indexOf('data-testid="qc-bridge-settings"')
    const end = qc.indexOf('data-testid="bridge-pairing-card"')
    const urlIdx = qc.indexOf('data-testid="bridge-control-url-input"')
    expect(start).toBeGreaterThan(0)
    expect(end).toBeGreaterThan(start)
    expect(urlIdx).toBeGreaterThan(end)

    const urlBlock = qc.slice(urlIdx - 120, urlIdx + 520)
    expect(urlBlock).toContain('className="input"')
    expect(urlBlock).not.toContain('className="qc-btn"')
    const labelStart = qc.lastIndexOf('<label', urlIdx)
    expect(qc.slice(labelStart, urlIdx)).toContain('maxWidth: 360')

    for (const testid of ['qc-bridge-settings', 'bridge-fixture-toolbar', 'bridge-pairing-card']) {
      const idPos = qc.indexOf(`data-testid="${testid}"`)
      const tagStart = qc.lastIndexOf('<div', idPos)
      const openTag = qc.slice(tagStart, idPos)
      expect(openTag).toContain('border:')
      expect(openTag).toContain('borderRadius:')
    }
    expect(qc).toContain('data-testid="bridge-pair-start-btn"')
    const pairBtnStart = qc.lastIndexOf('<button', qc.indexOf('data-testid="bridge-pair-start-btn"'))
    expect(qc.slice(pairBtnStart, pairBtnStart + 120)).toContain('className="qc-btn qc-btn-primary"')
  })
})

describe('设置页计数徽章与 .sw 开关两态', () => {
  it('「外观与入口」sec-n 统计实际行数（4 或 5）而非硬编码 1', () => {
    const backup = src('BackupPanel.tsx')
    const secStart = backup.indexOf('外观与入口')
    const cardStart = backup.indexOf('ic-settings-card', secStart)
    const nextSec = backup.indexOf('className="sec-head"', cardStart)
    expect(secStart).toBeGreaterThan(0)
    expect(cardStart).toBeGreaterThan(secStart)
    expect(nextSec).toBeGreaterThan(cardStart)

    const headBlock = backup.slice(secStart - 80, cardStart)
    expect(headBlock).toContain('<span className="sec-n">{theme !== undefined && onTheme !== undefined ? 5 : 4}</span>')
    expect(headBlock).not.toContain('<span className="sec-n">1</span>')

    const cardRows = backup.slice(cardStart, nextSec).match(/className="ic-settings-row"/gu) ?? []
    // 卡内字面 4 行（3 固定 + 1 条件主题）+ <VerboseLogRow /> 子组件渲染的 1 行 = 5 行
    expect(cardRows.length).toBe(4)
    expect(backup.slice(cardStart, nextSec)).toContain('<VerboseLogRow />')
    const verboseFnStart = backup.indexOf('function VerboseLogRow')
    const verboseFnBody = backup.slice(verboseFnStart, backup.indexOf('\nfunction ', verboseFnStart + 10) > 0 ? backup.indexOf('\nfunction ', verboseFnStart + 10) : secStart)
    expect(verboseFnBody).toContain('className="ic-settings-row"')
    expect(backup.slice(cardStart, nextSec)).toContain('theme === undefined || onTheme === undefined ? null : (')
  })

  it('.sw 显式覆盖 OFF / ON 两态：OFF 在左中性轨道，ON 在右主色轨道，且排在其后覆盖设计稿', () => {
    const rules = parseCssRules(SWITCH_CSS)
    const offAfter = effectiveBody(rules, '.app .sw[aria-checked="false"]::after')
    const offBefore = effectiveBody(rules, '.app .sw[aria-checked="false"]::before')
    const onAfter = effectiveBody(rules, '.app .sw[aria-checked="true"]::after')
    const onBefore = effectiveBody(rules, '.app .sw[aria-checked="true"]::before')
    const baseAfter = effectiveBody(rules, '.app .sw::after')
    const buttonBox = effectiveBody(rules, '.app .sw')

    expect(buttonBox['background']).toBe('transparent')
    expect(buttonBox['border']).toBe('0')
    expect(baseAfter['left']).toBe('8px')
    expect(baseAfter['transform']).toBe('none')

    expect(offAfter['left']).toBe('8px')
    expect(offAfter['transform']).toBe('none')
    expect(offAfter['background']).toBe('var(--muted)')
    expect(offBefore['background']).toBe('var(--surface-3)')

    expect(onAfter['transform']).toBe('translateX(12px)')
    expect(onAfter['background']).toBe('var(--accent-fg)')
    expect(onBefore['background']).toBe('var(--accent)')

    // 覆盖规则在样式安装器最后注入，确保压过宿主晚注入的通用 .sw 规则
    const installer = src('design-style.ts')
    const fullCssStart = installer.indexOf('const FULL_CSS =')
    const fullCssEnd = installer.indexOf('\n\n', fullCssStart)
    const fullCssTemplate = installer.slice(fullCssStart, fullCssEnd > fullCssStart ? fullCssEnd : installer.length)
    expect(fullCssTemplate.indexOf('${SWITCH_CSS}')).toBeGreaterThan(fullCssTemplate.indexOf('${UI_POLISH_CSS}'))
    expect(fullCssTemplate.indexOf('${SWITCH_CSS}')).toBeGreaterThan(fullCssTemplate.indexOf('${HOST_THEME_CSS}'))
    expect(fullCssTemplate.indexOf('${SWITCH_CSS}')).toBeGreaterThan(fullCssTemplate.indexOf('${DESIGN_TOKENS_CSS}'))
  })
})

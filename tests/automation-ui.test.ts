import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { AUTOMATION_JOB_KINDS } from '../src/scheduler.ts'
import { POOL_AUTOMATION_JOB_KINDS } from '../src/status-paths.ts'
import {
  automationHoursOf,
  automationJobChip,
  automationLastRunText,
  automationScheduleText,
  autoClaimChipText,
  usesPackAutoCheckin,
} from '../src/client/ChannelPoolSection.tsx'
import { AUTOMATION_JOBS } from '../src/client/PoolCard.tsx'

/*
 * 模型区用 portal 渲染菜单（`ModelArea` → `react-dom`），而宿主才提供那份包。
 * 这个文件只驱动纯函数与源码断言，不渲染，所以替身只要原样返回节点。
 */
vi.mock('react-dom', () => ({ createPortal: (node: unknown) => node }))

/**
 * The automation task panel (#222 UI).
 *
 * The card bundle is a CommonJS module consumed by a host dialog with no DOM in
 * this process, so the wiring assertions read the source (the same approach
 * `card-shell.test.ts` takes). The pure label helpers are driven for real.
 */

const poolCard = readFileSync(new URL('../src/client/PoolCard.tsx', import.meta.url), 'utf8')
const section = readFileSync(new URL('../src/client/ChannelPoolSection.tsx', import.meta.url), 'utf8')
const designCss = readFileSync(new URL('../src/client/design-css.ts', import.meta.url), 'utf8')

const JOB_LABELS: Record<string, string> = {
  checkin: '签到',
  report: '上报',
  tasks: '任务',
  streak: '连签',
  travel: '团建',
  compensation: '补偿',
  'row.autoItem.failed': 'failed',
  'row.autoJobOk': 'ok',
  'row.autoNever': 'not run yet',
  'row.autoHourNone': 'skipped today',
}
const t = (key: string): string => JOB_LABELS[String(key)] ?? key

function job(overrides: Partial<{ ok: number, failed: number, lastRunAtMs: number }> = {}) {
  return { ok: 0, failed: 0, credit: 0, energy: 0, claimed: 0, ...overrides }
}

describe('the job list has a single source of truth', () => {
  it('matches the scheduler, the shared constant and the card list', () => {
    expect([...POOL_AUTOMATION_JOB_KINDS]).toEqual([...AUTOMATION_JOB_KINDS])
    expect([...AUTOMATION_JOBS]).toEqual([...AUTOMATION_JOB_KINDS])
  })
})

describe('per-job rows call the named job, never the whole pass', () => {
  it('renders one row per kind and wires both actions to that row kind', () => {
    expect(section).toContain('POOL_AUTOMATION_JOB_KINDS.map(kind =>')
    expect(section).toContain('onRunAutomationJob(kind, false)')
    expect(section).toContain('onRunAutomationJob(kind, true)')
    /* The row actions must never name 'all'; that stays the bottom button's job. */
    expect(section).not.toContain("onRunAutomationJob(kind, 'all'")
  })

  it('keeps the run-all entry point on the original `all` meaning', () => {
    expect(section).toContain('onAutoClaimRun?.()')
    expect(poolCard).toContain("runAutomationJob('cn', 'all')")
  })
})

describe('force is explicit and per press', () => {
  it('only names force when the caller asked for it', () => {
    expect(poolCard).toContain('force ? { job, force: true } : { job }')
  })

  it('keeps force out of every default path', () => {
    /* No default parameter turns force on, and the all-run call omits it. */
    expect(poolCard).toMatch(/force = false\s*,?\s*\): Promise<void>/)
    expect(poolCard).not.toContain("runAutomationJob('cn', 'all', true)")
    expect(poolCard).not.toContain('force: true, }')
  })
})

describe('started:false is not a success', () => {
  it('remembers the flag and refuses to flash a completion', () => {
    expect(poolCard).toContain('const started = body.started !== false')
    expect(poolCard).toContain('if (!started) {')
    expect(poolCard).toContain('row.autoAlreadyRunning')
    /* The success flashes live in the else branches of that flag. */
    const startedBranch = poolCard.slice(poolCard.indexOf('if (!started) {'))
    const doneIndex = startedBranch.indexOf("row.autoRunDone")
    expect(doneIndex).toBeGreaterThan(-1)
    expect(startedBranch.slice(0, doneIndex)).toContain('} else if (!settled) {')
  })

  it('surfaces a failed request as a real error, not a success', () => {
    expect(poolCard).toContain('if (!response.ok) throw new Error(body.error')
    expect(poolCard).toContain('setError(cause instanceof Error ? cause.message : String(cause))')
  })
})

describe('double clicks are guarded', () => {
  it('disables every row while any run is in flight', () => {
    expect(section).toContain('const busy = automation.runInProgress || automationJob !== undefined')
    expect(section).toContain('disabled={busy}')
  })

  it('disables the run-all button while the pass is running', () => {
    expect(section).toContain('disabled={autoClaimRunning === true}')
  })
})

describe('labels and tones', () => {
  it('shows the configured hours, or the not-scheduled wording', () => {
    const automation = {
      enabled: true, running: true, runInProgress: false, claimableSeen: 0,
      checkinHours: [9, 21], reportHours: [], taskHours: [], streakHours: [], travelHours: [], compensationHours: [],
      jobs: {
        checkin: job(), report: job(), tasks: job(), streak: job(), travel: job(), compensation: job(),
      },
      earningsToday: {},
    } as never
    expect(automationScheduleText(t, automationHoursOf(automation, 'checkin'))).toBe('09:00 / 21:00')
    expect(automationScheduleText(t, automationHoursOf(automation, 'report'))).toBe(t('row.autoHourNone'))
  })

  it('shows a last-run time, or "not run yet"', () => {
    expect(automationLastRunText(t, job())).toBe(t('row.autoNever'))
    const text = automationLastRunText(t, job({ lastRunAtMs: Date.UTC(2026, 11, 5, 9, 30) }))
    expect(text).toMatch(/^\d{2}:\d{2}$/u)
  })

  it('never paints a failed run as ok', () => {
    expect(automationJobChip(t, job({ failed: 2, lastRunAtMs: 1 }))).toEqual({ text: '2 failed', tone: 'err' })
    expect(automationJobChip(t, job({ ok: 1, lastRunAtMs: 1 }))).toEqual({ text: '1 ok', tone: 'ok' })
    expect(automationJobChip(t, job())).toEqual({ text: t('row.autoNever'), tone: undefined })
  })

  it('marks the pressed row as running, not the others', () => {
    expect(section).toContain('const thisRow = automationJob?.job === kind')
    expect(section).toContain("row.autoRunning")
  })
})

describe('TRAE 等渠道包渠道的自动签开关口径', () => {
  it('只对渠道包签到渠道使用 usage.autoCheckin，不与 WorkBuddy DSH 调度器混用', () => {
    expect(usesPackAutoCheckin('trae')).toBe(true)
    expect(usesPackAutoCheckin('')).toBe(false)
    expect(usesPackAutoCheckin('buddy')).toBe(false)
    expect(usesPackAutoCheckin('workbuddy')).toBe(false)
    expect(usesPackAutoCheckin('doubao')).toBe(false)
    expect(usesPackAutoCheckin('astudio')).toBe(false)
  })

  it('读取完成前不抢报「关」，读到后按 pack autoCheckin.enabled 显示', () => {
    expect(autoClaimChipText(undefined)).toBe('自动签：…')
    expect(autoClaimChipText(true)).toBe('自动签：开')
    expect(autoClaimChipText(false)).toBe('自动签：关')
    expect(section).toContain("callPack('usage.autoCheckin', {})")
    expect(section).toContain("callPack('usage.autoCheckin', { enabled: next })")
    expect(section).toContain('autoCheckinFrom(envelope)')
    expect(section).toContain('aria-checked={effectiveAutoClaim === true}')
    expect(section).not.toContain('`自动签：${autoClaim === true')
  })
})

describe('the new markup only uses classes the design system already has', () => {
  it('reuses row / chip / tiny / facts / sec-actions / policy-k', () => {
    const panel = section.slice(section.indexOf('showAutomationJobs ?'), section.indexOf('row.autoRunAll'))
    for (const className of ['"row"', '"chip"', '"tiny"', '"facts"', '"sec-actions"', '"policy-k"']) {
      expect(panel).toContain(`className=${className}`)
    }
    /* Every class drawn in the panel must exist in the extracted design CSS. */
    for (const cls of ['row', 'chip', 'tiny', 'facts', 'sec-actions', 'policy-k']) {
      expect(designCss).toContain(`.${cls}`)
    }
  })

  it('adds no inline layout styling to the panel', () => {
    const panel = section.slice(section.indexOf('showAutomationJobs ?'), section.indexOf('row.autoRunAll'))
    expect(panel).not.toContain('style={{')
  })
})

/**
 * R5b（F12，用户裁决）：启动回填以回填启动时刻为历史截止点；账本是异步读取的，
 * 读取期间到达的实时样本一律保留。账本按天聚合，粒度上无法区分某条实时样本是否已
 * 包含在账本行里，所以同一 (channel, model) 已有实时样本时跳过该账本行。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { join, resolve as resolvePath } from 'node:path'
import { backfillUsageFromLedger } from '../src/credit-report.ts'
import { UsageRecorder, type UsageCall } from '../src/stats.ts'

const repoRoot = resolvePath(__dirname, '..')
const day = (now = new Date()): string => `${String(now.getFullYear())}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`

function ledgerHome(): string {
  const tmp = join(repoRoot, '.tmp')
  mkdirSync(tmp, { recursive: true })
  const home = mkdtempSync(join(tmp, 'r5b-ledger-'))
  mkdirSync(join(home, 'channel-pack'), { recursive: true })
  writeFileSync(join(home, 'channel-pack', 'token-ledger.json'), JSON.stringify({
    days: {
      [day()]: {
        'direct|workbuddy|acc|model-a': { requests: 7, inputTokens: 700, outputTokens: 70, cacheReadTokens: 0, errors: 1 },
        'direct|workbuddy|acc|model-b': { requests: 2, inputTokens: 200, outputTokens: 20, cacheReadTokens: 0, errors: 0 },
      },
    },
  }), 'utf8')
  return home
}

const live = (model: string, tokens: number): UsageCall => ({
  channel: 'workbuddy', region: 'global', model, account: '', turnId: `turn-${model}-${String(tokens)}`,
  at: Date.now(), ok: true, usage: { inputTokens: tokens, outputTokens: 1, cachedTokens: 0, reasoningTokens: 0 },
})

describe('启动回填与实时样本（R5b / F12）', () => {
  it('读取期间到达的实时样本保留；同模型账本行跳过，其余行补上', async () => {
    const home = ledgerHome()
    const recorder = new UsageRecorder()
    const restoring = backfillUsageFromLedger(home, recorder)
    // 账本读取在途时，一次真实请求完成（与账本行同模型）
    recorder.record(live('model-a', 50))
    const count = await restoring
    expect(count).toBe(2)
    const summary = recorder.summary()
    const rowOf = (model: string) => summary.rows.find(row => row.model === model)
    // model-a：只有实时样本，不叠加账本的 7 次
    expect(rowOf('model-a')?.inputTokens).toBe(50)
    // model-b：没有实时样本，账本行照常补上
    expect(rowOf('model-b')?.inputTokens).toBe(200)
  })

  it('内存为空时与原先一样整行恢复', async () => {
    const home = ledgerHome()
    const recorder = new UsageRecorder()
    expect(await backfillUsageFromLedger(home, recorder)).toBe(2)
    expect(recorder.summary().rows.find(row => row.model === 'model-a')?.inputTokens).toBe(700)
  })

  it('重复回填不翻倍', async () => {
    const home = ledgerHome()
    const recorder = new UsageRecorder()
    await backfillUsageFromLedger(home, recorder)
    await backfillUsageFromLedger(home, recorder)
    expect(recorder.summary().rows.find(row => row.model === 'model-a')?.inputTokens).toBe(700)
  })
})

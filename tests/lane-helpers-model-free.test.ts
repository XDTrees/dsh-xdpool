/**
 * The pool-owned lanes' free signal on the channel card.
 *
 * `readLaneModels` hands the card `ChannelModel` rows, and the card's free
 * badge / free-first sort only read `isFree`. The lane status document carries
 * the free fact as a multiplier, a `badge:限时免费` tag or an `-free` id — so
 * without the fold at the read, the workbuddy / buddy cards showed every free
 * model as a plain paid row while the account-pool page (same underlying
 * catalog) badged them. This pins the fold.
 *
 * @module dsh-xdpool/tests/lane-helpers-model-free
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readLaneModels } from '../src/client/lane-helpers.ts'
import type { PoolWebStatus } from '../src/status-paths.ts'

function respond(body: unknown): typeof fetch {
  return vi.fn(async () => new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })) as unknown as typeof fetch
}

afterEach(() => { vi.unstubAllGlobals() })

describe('readLaneModels free signal', () => {
  it('folds multiplier / badge tag / -free id into isFree', async () => {
    vi.stubGlobal('fetch', respond({
      models: [
        { id: 'hy3', name: 'Hy3', multiplier: 0, tags: ['badge:限时免费:#FF0000'] },
        { id: 'hy4flash-free', name: 'Hy4 flash' },
        { id: 'glm-5.2', name: 'GLM-5.2', multiplier: 0.79, tags: ['badge:夜间折扣:#1E90FF'] },
      ],
    } satisfies PoolWebStatus))
    const answer = await readLaneModels('cn')
    expect(answer.ok).toBe(true)
    if (answer.ok !== true) return
    expect(answer.value.models.map(model => [model.id, model.isFree])).toEqual([
      ['hy3', true],
      ['hy4flash-free', true],
      // A discount badge is not free: it still costs credits.
      ['glm-5.2', undefined],
    ])
  })

  it('leaves a paid row without any free signal alone', async () => {
    vi.stubGlobal('fetch', respond({
      models: [{ id: 'glm-5.1', name: 'GLM-5.1', multiplier: 0.79 }],
    } satisfies PoolWebStatus))
    const answer = await readLaneModels('global')
    expect(answer.ok).toBe(true)
    if (answer.ok !== true) return
    expect(answer.value.models[0]?.isFree).toBeUndefined()
  })
})

/**
 * #331: two different TRAE accounts that share a masked nickname must both be
 * listed, counted and therefore be reachable by refresh / delete / prefer.
 *
 * The nickname is display-only, and TRAE sends an ALREADY masked phone number
 * (`186******72`), so a phone-number collision between accounts is normal. The
 * dedupe used to key on it and dropped the earlier row from the card while the
 * account kept serving turns.
 */
import { describe, expect, it, vi } from 'vitest'
import { dedupeAccounts } from '../src/client/ChannelPoolSection.tsx'

/* 账号池页现在会引入 `ModelArea`（portal 需要 `react-dom`，宿主才提供）。 */
vi.mock('react-dom', () => ({ createPortal: (node: unknown) => node }))

const account = (id: string, nickname: string): { id: string; nickname: string } => ({ id, nickname })

describe('#331 the account list is deduplicated by id', () => {
  it('keeps two different ids that share one masked nickname', () => {
    const rows = dedupeAccounts([
      account('trae-a', '186******72'),
      account('trae-b', '186******72'),
    ])
    expect(rows.map(row => row.id)).toEqual(['trae-a', 'trae-b'])
  })

  it('collapses a repeated id to a single row', () => {
    const rows = dedupeAccounts([
      account('trae-a', '186******72'),
      account('trae-a', '186******72'),
    ])
    expect(rows).toHaveLength(1)
    expect(rows[0]?.id).toBe('trae-a')
  })

  it('lists three distinct ids when two of them collide on the nickname', () => {
    const rows = dedupeAccounts([
      account('trae-a', '186******72'),
      account('trae-b', '186******72'),
      account('trae-c', '139******01'),
    ])
    expect(rows.map(row => row.id)).toEqual(['trae-a', 'trae-b', 'trae-c'])
  })

  it('keeps the later row when the same id is listed twice with new fields', () => {
    /* A refresh re-lists an account; the card must show the fresh copy. */
    const rows = dedupeAccounts([
      { id: 'trae-a', nickname: 'old' },
      { id: 'trae-a', nickname: 'new' },
    ] as never)
    expect(rows).toHaveLength(1)
    expect((rows[0] as { nickname: string }).nickname).toBe('new')
  })
})

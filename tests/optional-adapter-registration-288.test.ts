import { readFileSync } from 'node:fs'
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { LlmAdapter } from '@deepseek-ai/dsh-llm'
import { describe, expect, it, vi } from 'vitest'
import type { AdapterHandle } from '../src/adapter.ts'
import {
  isDuplicateAdapterError,
  registerOptionalAdapter,
  releaseAdapterHandles,
} from '../src/adapter-registration.ts'

const hostSource = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8')

function fakeHandle(name: string, released: string[]): AdapterHandle {
  const handle = (() => { released.push(name) }) as AdapterHandle
  handle.replace = vi.fn()
  return handle
}

const adapter = { providerInfo: () => ({ id: 'stub', name: 'Stub' }) } as unknown as LlmAdapter

describe('#288 optional adapter duplicate isolation', () => {
  it('recognizes only the host’s explicit DUPLICATE_ADAPTER code', () => {
    expect(isDuplicateAdapterError(new LlmError(
      'an adapter for provider "autoclaw" is already registered',
      'DUPLICATE_ADAPTER',
    ))).toBe(true)
    expect(isDuplicateAdapterError({
      failure: { code: 'DUPLICATE_ADAPTER' },
    })).toBe(true)
    expect(isDuplicateAdapterError(new LlmError('bad metadata', 'INVALID_ADAPTER'))).toBe(false)
    expect(isDuplicateAdapterError(new LlmError('duplicate discovery', 'DUPLICATE_DISCOVERY'))).toBe(false)
    // Message text alone is not proof of a duplicate registration conflict.
    expect(isDuplicateAdapterError(new Error(
      'an adapter for provider "autoclaw" is already registered',
    ))).toBe(false)
    expect(isDuplicateAdapterError('DUPLICATE_ADAPTER')).toBe(false)
    expect(isDuplicateAdapterError(null)).toBe(false)
  })

  it('AutoClaw international conflict keeps the incumbent and still registers CN', () => {
    const incumbents = new Set(['autoclaw'])
    const released: string[] = []
    const skipped: string[] = []
    const register = vi.fn((providers: string[]) => {
      const id = providers[0]!
      if (incumbents.has(id)) {
        throw new LlmError(`an adapter for provider "${id}" is already registered`, 'DUPLICATE_ADAPTER')
      }
      incumbents.add(id)
      return fakeHandle(id, released)
    })
    const intl = registerOptionalAdapter(register, ['autoclaw'], adapter, () => skipped.push('autoclaw'))
    const cn = registerOptionalAdapter(register, ['autoclaw-cn'], adapter, () => skipped.push('autoclaw-cn'))
    expect(intl).toBeUndefined()
    expect(cn).toBeDefined()
    expect(skipped).toEqual(['autoclaw'])
    expect([...incumbents]).toEqual(['autoclaw', 'autoclaw-cn'])
    // Only our own CN handle is ours to release; the incumbent is never touched.
    releaseAdapterHandles([intl, cn])
    expect(released).toEqual(['autoclaw-cn'])
  })

  it('AutoClaw CN conflict keeps the incumbent and still registers international', () => {
    const incumbents = new Set(['autoclaw-cn'])
    const released: string[] = []
    const skipped: string[] = []
    const register = vi.fn((providers: string[]) => {
      const id = providers[0]!
      if (incumbents.has(id)) {
        throw new LlmError(`an adapter for provider "${id}" is already registered`, 'DUPLICATE_ADAPTER')
      }
      incumbents.add(id)
      return fakeHandle(id, released)
    })
    const intl = registerOptionalAdapter(register, ['autoclaw'], adapter, () => skipped.push('autoclaw'))
    const cn = registerOptionalAdapter(register, ['autoclaw-cn'], adapter, () => skipped.push('autoclaw-cn'))
    expect(intl).toBeDefined()
    expect(cn).toBeUndefined()
    expect(skipped).toEqual(['autoclaw-cn'])
    expect([...incumbents]).toEqual(['autoclaw-cn', 'autoclaw'])
    releaseAdapterHandles([intl, cn])
    expect(released).toEqual(['autoclaw'])
  })

  it('normal optional channels still register and are released on unload', () => {
    const channels = [
      'doubao', 'marvis', 'astudio', 'accio', 'monkeycode',
      'monkeycode-intl', 'baizhi', 'autoclaw', 'autoclaw-cn',
    ]
    const incumbents = new Set(['autoclaw'])
    const released: string[] = []
    const skipped: string[] = []
    const register = vi.fn((providers: string[]) => {
      const id = providers[0]!
      if (incumbents.has(id)) {
        throw new LlmError(`an adapter for provider "${id}" is already registered`, 'DUPLICATE_ADAPTER')
      }
      incumbents.add(id)
      return fakeHandle(id, released)
    })
    const handles = channels.map(id =>
      registerOptionalAdapter(register, [id], adapter, () => skipped.push(id)))
    expect(handles.filter(handle => handle !== undefined)).toHaveLength(8)
    expect(handles[channels.indexOf('autoclaw')]).toBeUndefined()
    expect(skipped).toEqual(['autoclaw'])
    expect(incumbents).toEqual(new Set(channels))
    releaseAdapterHandles(handles)
    expect(released).toEqual(channels.filter(id => id !== 'autoclaw'))
    expect(incumbents.has('autoclaw')).toBe(true)
  })

  it('non-duplicate failures propagate unchanged so the caller rolls back', () => {
    const released: string[] = []
    const onDuplicate = vi.fn()
    const failure = new LlmError('adapter metadata must preserve its id', 'INVALID_ADAPTER')
    let caught: unknown
    try {
      registerOptionalAdapter(
        () => { throw failure },
        ['autoclaw'],
        adapter,
        onDuplicate,
      )
    } catch (error: unknown) {
      caught = error
    }
    expect(caught).toBe(failure)
    expect(onDuplicate).not.toHaveBeenCalled()
    expect(() => registerOptionalAdapter(
      () => { throw new Error('an adapter for provider "autoclaw" is already registered') },
      ['autoclaw'],
      adapter,
      onDuplicate,
    )).toThrow(/already registered/u)
    expect(onDuplicate).not.toHaveBeenCalled()

    // Mirror the host wiring's catch: earlier own handles roll back, later ones were never created.
    const first = fakeHandle('first', released)
    const handles: (AdapterHandle | undefined)[] = [first, undefined]
    try {
      handles.push(registerOptionalAdapter(
        () => { throw failure },
        ['autoclaw-cn'],
        adapter,
        onDuplicate,
      ))
    } catch {
      releaseAdapterHandles(handles)
    }
    expect(released).toEqual(['first'])
  })

  it('index.ts wires all optional channels through the helper and releases only own handles', () => {
    const optional = [
      'Doubao', 'Marvis', 'Astudio', 'Accio', 'Monkeycode',
      'MonkeycodeIntl', 'Baizhi', 'Autoclaw', 'AutoclawCn',
    ]
    for (const name of optional) {
      expect(hostSource).toMatch(new RegExp(`releaseAdapter${name} = registerOptional\\(`))
    }
    for (const name of ['Cn', 'Global', 'Aggregate', 'Free']) {
      expect(hostSource).toMatch(new RegExp(`releaseAdapter${name} = ctx\\.llm\\.registerAdapter\\(`))
    }
    const rollbackAt = hostSource.indexOf('adapters REJECTED:')
    const rollback = hostSource.slice(rollbackAt, hostSource.indexOf('return', rollbackAt))
    for (const name of optional) expect(rollback).toContain(`releaseAdapter${name},`)
    const cleanupAt = hostSource.indexOf('const releaseProviders =')
    const cleanup = hostSource.slice(cleanupAt, hostSource.indexOf('try {', cleanupAt))
    for (const name of optional) expect(cleanup).toContain(`releaseAdapter${name},`)
    expect(cleanup).toContain('releaseDirectory,')
    // A skipped duplicate returns undefined, so the cleanup helper has nothing to release for it.
    expect(cleanup).toContain('releaseAdapterHandles([')
  })
})

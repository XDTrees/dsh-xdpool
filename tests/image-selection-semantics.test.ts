import { expect, it } from 'vitest'
import { WorkBuddyCatalog, legacyModelSelection } from '../src/catalog.ts'

it('inherits upstream images for legacy default arrays but preserves regional explicit disable', () => {
  const catalog = new WorkBuddyCatalog()
  catalog.applySelection(legacyModelSelection({ imageModelIds: [] }))
  expect(catalog.visible().find(m => m.id === 'hy4std')?.supportsImages).toBe(true)
  catalog.applySelection({ imageModelIds: [] })
  expect(catalog.visible().every(m => !m.supportsImages)).toBe(true)
  catalog.applySelection({ imageModelIds: ['hy4std'] })
  expect(catalog.visible().find(m => m.id === 'hy4std')?.supportsImages).toBe(true)
  expect(catalog.visible().find(m => m.id !== 'hy4std')?.supportsImages).toBe(false)
})

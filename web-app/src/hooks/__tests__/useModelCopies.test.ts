import { describe, it, expect, vi, beforeEach } from 'vitest'

const locate = vi.fn()
vi.mock('@/lib/engineLinks', () => ({
  locateModelCopies: (req: unknown) => locate(req),
  janeModelFiles: vi.fn(),
}))

import { copiesKey, useModelCopies } from '../useModelCopies'

const base = { repoId: 'janhq/Jan-v3.5-4B-gguf', format: 'gguf' as const, fileName: 'Jan-v3.5-4B-Q4_K_XL.gguf' }

describe('useModelCopies', () => {
  beforeEach(() => {
    locate.mockReset()
    useModelCopies.setState({ copies: {}, jane: {} })
  })

  it('looks again once the Hub lists the file size and SHA-256', async () => {
    locate.mockResolvedValueOnce([])
    expect(await useModelCopies.getState().load(base)).toEqual([])
    const found = [{ store: 'jane', path: '/m.gguf', size_bytes: 7, model_id: 'x' }]
    locate.mockResolvedValueOnce(found)
    const withBytes = { ...base, sizeBytes: 7, sha256: 'a'.repeat(64) }
    expect(copiesKey(withBytes)).not.toBe(copiesKey(base))
    expect(await useModelCopies.getState().load(withBytes)).toEqual(found)
    expect(locate).toHaveBeenCalledTimes(2)
  })

  it('answers a repeated lookup from what it found', async () => {
    locate.mockResolvedValue([])
    await useModelCopies.getState().load(base)
    await useModelCopies.getState().load(base)
    expect(locate).toHaveBeenCalledTimes(1)
  })
})

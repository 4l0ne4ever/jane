import { describe, it, expect, vi, beforeEach } from 'vitest'

const draft = vi.fn()
vi.mock('@/lib/engineLinks', async (orig) => ({
  ...(await orig<object>()),
  splashDraft: (family: string, fetch: boolean) => draft(family, fetch),
}))
vi.mock('@/hooks/useLocalRuntimes', () => ({ runtimeHost: () => '', useLocalRuntimes: {} }))
vi.mock('@/hooks/useLocalTools', () => ({ useLocalTools: {} }))
vi.mock('@/hooks/useEngineHost', () => ({
  useSplashFamilies: { getState: () => ({ families: ['Qwen3.6-35B-A3B', 'Flint'] }) },
}))

import { ensureSplashDraft } from '../engineActions'

const qwen = {
  repoId: 'jane/Qwen3.6-35B-A3B-UD-IQ4_XS',
  format: 'gguf' as const,
  fileName: 'Qwen3.6-35B-A3B-UD-IQ4_XS.gguf',
  name: 'Qwen3.6-35B-A3B-UD-IQ4_XS',
}

describe('ensureSplashDraft', () => {
  beforeEach(() => draft.mockReset())

  it('downloads nothing when the draft is in the cache', async () => {
    draft.mockResolvedValueOnce({ repo: 'incoai/Qwen3.6-35B-A3B-DFlash2', missingBytes: 0 })
    const heard = vi.fn()
    await ensureSplashDraft(qwen, heard)
    expect(draft).toHaveBeenCalledWith('Qwen3.6-35B-A3B', false)
    expect(draft).toHaveBeenCalledTimes(1)
    expect(heard).not.toHaveBeenCalled()
  })

  it('downloads a missing draft, saying its size first', async () => {
    draft
      .mockResolvedValueOnce({ repo: 'incoai/Qwen3.6-35B-A3B-DFlash2', missingBytes: 1_052_819_805 })
      .mockResolvedValueOnce({ repo: 'incoai/Qwen3.6-35B-A3B-DFlash2', missingBytes: 0 })
    const heard = vi.fn()
    await ensureSplashDraft(qwen, heard)
    expect(heard).toHaveBeenCalledWith(1_052_819_805)
    expect(draft).toHaveBeenLastCalledWith('Qwen3.6-35B-A3B', true)
  })

  it('fails when the download did not finish, or the model is no Splash family', async () => {
    draft.mockResolvedValue({ repo: 'r', missingBytes: 5 })
    await expect(ensureSplashDraft(qwen)).rejects.toThrow(/did not finish/)
    await expect(ensureSplashDraft({ ...qwen, repoId: 'jane/llama', name: 'llama', fileName: 'llama.gguf' })).rejects.toThrow(
      /no model family/
    )
  })
})

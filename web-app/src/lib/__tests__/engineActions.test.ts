import { describe, it, expect, vi } from 'vitest'

vi.mock('@/hooks/useLocalRuntimes', () => ({ runtimeHost: () => 'http://127.0.0.1:11434', useLocalRuntimes: {} }))
vi.mock('@/hooks/useLocalTools', () => ({ useLocalTools: {} }))
vi.mock('@/lib/engineLinks', async (orig) => ({ ...(await orig<object>()) }))
vi.mock('@janhq/core', () => ({ EngineManager: { instance: () => ({ get: () => undefined }) } }))

import { engineDownloadKey, engineModelNames, findEngineModel, janeRepoId, refTag } from '../engineActions'
import { ollamaModelName } from '../engineLinks'

const unsloth = {
  repoId: 'unsloth/Qwen3.6-35B-A3B-GGUF',
  format: 'gguf' as const,
  fileName: 'Qwen3.6-35B-A3B-UD-Q4_K_M.gguf',
  name: 'Qwen3.6 35B',
}

describe('refTag', () => {
  it('names a GGUF by its variant, and nothing for MLX or a bare model name', () => {
    expect(refTag(unsloth)).toBe('UD-Q4_K_M')
    expect(refTag({ ...unsloth, format: 'mlx', fileName: undefined })).toBeNull()
    expect(refTag({ repoId: 'jane/Jan-v3.5-4B', format: 'gguf', fileName: 'Jan-v3.5-4B.gguf', name: 'x' })).toBeNull()
    expect(
      refTag({ repoId: 'jane/Jan-v3.5-4B-Q4_K_XL', format: 'gguf', fileName: 'Jan-v3.5-4B-Q4_K_XL.gguf', name: 'x' })
    ).toBe('Q4_K_XL')
  })
})

describe('engineModelNames / findEngineModel', () => {
  it('finds a pulled or a linked Ollama model, case-insensitively', () => {
    expect(engineModelNames('ollama', unsloth)).toEqual([
      'hf.co/unsloth/Qwen3.6-35B-A3B-GGUF:UD-Q4_K_M',
      'qwen3.6-35b-a3b-gguf:ud-q4_k_m',
      'qwen3.6-35b-a3b-gguf:ud-q4_k_m',
    ])
    expect(findEngineModel('ollama', unsloth, ['qwen3:8b', 'hf.co/unsloth/qwen3.6-35b-a3b-gguf:ud-q4_k_m'])).toBe(
      'hf.co/unsloth/qwen3.6-35b-a3b-gguf:ud-q4_k_m'
    )
    expect(findEngineModel('ollama', unsloth, ['qwen3:8b'])).toBeNull()
    // A model linked without a tag is listed as :latest.
    const bare = { repoId: 'jane/Jan-v3.5-4B', format: 'gguf' as const, fileName: 'Jan-v3.5-4B.gguf', name: 'x' }
    expect(findEngineModel('ollama', bare, ['jan-v3.5-4b:latest'])).toBe('jan-v3.5-4b:latest')
  })

  it('finds the model Splash is serving', () => {
    expect(findEngineModel('splash', unsloth, ['unsloth/Qwen3.6-35B-A3B-GGUF:UD-Q4_K_M'])).not.toBeNull()
    expect(findEngineModel('splash', unsloth, ['unsloth/Qwen3.6-35B-A3B-GGUF'])).not.toBeNull()
    expect(findEngineModel('splash', unsloth, ['other/model'])).toBeNull()
  })
})

describe('engineDownloadKey', () => {
  it('matches the job keys useLocalRuntimes tracks', () => {
    expect(engineDownloadKey('ollama', unsloth)).toBe('ollama::hf.co/unsloth/Qwen3.6-35B-A3B-GGUF:UD-Q4_K_M::')
    expect(engineDownloadKey('lmstudio', unsloth)).toBe(
      'lmstudio::https://huggingface.co/unsloth/Qwen3.6-35B-A3B-GGUF::UD-Q4_K_M'
    )
  })
})

describe('janeRepoId', () => {
  it('gives one of Jane own models an owner/repo name other tools accept', () => {
    expect(janeRepoId('unsloth/Qwen3.6-35B-A3B-UD-Q4_K_M')).toBe('jane/Qwen3.6-35B-A3B-UD-Q4_K_M')
    expect(janeRepoId('Jan-v3.5-4B')).toBe('jane/Jan-v3.5-4B')
    expect(janeRepoId('weird name..x--y')).toBe('jane/weird-name.x-y')
    expect(janeRepoId('///')).toBe('jane/model')
  })
})

describe('ollamaModelName', () => {
  it('names a Hub file by repository and quantization, without repeating it', () => {
    expect(ollamaModelName('unsloth/Qwen3.6-35B-A3B-GGUF', 'UD-Q4_K_M')).toBe('qwen3.6-35b-a3b-gguf:ud-q4_k_m')
    expect(ollamaModelName('jane/Jan-v3.5-4B-Q4_K_XL', 'Q4_K_XL')).toBe('jan-v3.5-4b:q4_k_xl')
    expect(ollamaModelName('jane/Q4_K_XL', 'Q4_K_XL')).toBe('q4_k_xl:q4_k_xl')
    expect(ollamaModelName('jane/Jan-v3.5-4B', null)).toBe('jan-v3.5-4b')
  })
})

import { describe, it, expect, vi } from 'vitest'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))

import { suggestModelId } from '../localModelScan'

// The llama.cpp extension refuses anything else (see runImport's isValidModelId).
const VALID = /^[a-zA-Z0-9/_\-.]+$/

describe('suggestModelId', () => {
  it('turns scanned names into ids the engines accept', () => {
    const taken = new Set<string>()
    const ids = [
      'qwen3:8b',
      'unsloth/Qwen3-GGUF/Qwen3-Q4_K_M',
      'mlx-community/Qwen3-4B-4bit',
      'Jan-v3.5-4B',
      'Tên có dấu & space',
      '...',
    ].map((n) => suggestModelId(n, taken))
    expect(ids).toEqual([
      'qwen3-8b',
      'unsloth-Qwen3-GGUF-Qwen3-Q4_K_M',
      'mlx-community-Qwen3-4B-4bit',
      'Jan-v3.5-4B',
      'T-n-c-d-u-space',
      'model',
    ])
    ids.forEach((id) => expect(id).toMatch(VALID))
  })

  it('never reuses an id, ignoring case, including ones Jane already has', () => {
    const taken = new Set(['qwen3.6-35b-a3b-ud-iq3_xxs'])
    expect(suggestModelId('Qwen3.6-35B-A3B-UD-IQ3_XXS', taken)).toBe('Qwen3.6-35B-A3B-UD-IQ3_XXS-2')
    expect(suggestModelId('Qwen3.6-35B-A3B-UD-IQ3_XXS', taken)).toBe('Qwen3.6-35B-A3B-UD-IQ3_XXS-3')
  })
})

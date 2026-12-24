import { describe, it, expect } from 'vitest'
import {
  compatibleEngines,
  engineBlock,
  engineOptions,
  hubModelNames,
  isSplitGguf,
  splashFamilyOf,
  splashModelName,
  SPLASH_FAMILIES_FALLBACK,
  type EngineHost,
  type WeightSpec,
} from '../modelEngines'

const mac: EngineHost = { appleSilicon: true, splashFamilies: SPLASH_FAMILIES_FALLBACK }
const pc: EngineHost = { appleSilicon: false, splashFamilies: SPLASH_FAMILIES_FALLBACK }

const gguf = (names: string[], split = false): WeightSpec => ({ format: 'gguf', names, split })
const mlx = (names: string[]): WeightSpec => ({ format: 'mlx', names })

describe('engineBlock', () => {
  it('runs a plain GGUF on llama.cpp, Ollama and LM Studio everywhere', () => {
    const spec = gguf(['bartowski/Llama-3.2-3B-Instruct-GGUF'])
    expect(compatibleEngines(spec, pc)).toEqual(['llamacpp', 'ollama', 'lmstudio'])
    expect(compatibleEngines(spec, mac)).toEqual(['llamacpp', 'ollama', 'lmstudio'])
    expect(engineBlock('mlx', spec, mac)).toBe('format')
    expect(engineBlock('splash', spec, mac)).toBe('splashFamily')
    expect(engineBlock('splash', spec, pc)).toBe('appleSilicon')
  })

  it('offers Splash for a GGUF of a family it serves, on Apple Silicon only', () => {
    const spec = gguf(['unsloth/Qwen3.6-35B-A3B-GGUF'])
    expect(compatibleEngines(spec, mac)).toEqual(['llamacpp', 'ollama', 'lmstudio', 'splash'])
    expect(compatibleEngines(spec, pc)).toEqual(['llamacpp', 'ollama', 'lmstudio'])
  })

  it('runs MLX weights on MLX, LM Studio and (its families) Splash, and only on Apple Silicon', () => {
    const spec = mlx(['mlx-community/Qwen3.8-27B-4bit'])
    expect(compatibleEngines(spec, mac)).toEqual(['mlx', 'lmstudio', 'splash'])
    expect(compatibleEngines(spec, pc)).toEqual([])
    expect(engineBlock('ollama', spec, mac)).toBe('format')
    expect(engineBlock('llamacpp', spec, mac)).toBe('format')
    expect(engineBlock('lmstudio', spec, pc)).toBe('appleSilicon')
  })

  it('keeps a split GGUF from Ollama, which pulls one file', () => {
    const spec = gguf(['unsloth/Qwen3.5-122B-A10B-GGUF'], true)
    expect(engineBlock('ollama', spec, mac)).toBe('split')
    expect(engineBlock('llamacpp', spec, mac)).toBeNull()
  })

  it('lists every engine with its reason', () => {
    expect(engineOptions(mlx(['x/y']), pc).map((o) => [o.engine, o.block])).toEqual([
      ['llamacpp', 'format'],
      ['mlx', 'appleSilicon'],
      ['ollama', 'format'],
      ['lmstudio', 'appleSilicon'],
      ['splash', 'appleSilicon'],
    ])
  })
})

describe('splashFamilyOf', () => {
  it('recognises a family in the repository name or a declared base model', () => {
    expect(splashFamilyOf(['unsloth/Qwen3.6-35B-A3B-GGUF'], SPLASH_FAMILIES_FALLBACK)).toBe(
      'Qwen3.6-35B-A3B'
    )
    expect(
      splashFamilyOf(['someone/my-finetune-GGUF', 'Qwen/Qwen4-35B-A3B'], SPLASH_FAMILIES_FALLBACK)
    ).toBe('Qwen4-35B-A3B')
    expect(splashFamilyOf(['incoai/Ornith-1.5-122B-GGUF'], SPLASH_FAMILIES_FALLBACK)).toBe(
      'Qwen3.5-122B-A10B'
    )
  })

  it('matches whole names only', () => {
    // A different size of the same generation is another family.
    expect(splashFamilyOf(['Qwen/Qwen3.6-7B'], SPLASH_FAMILIES_FALLBACK)).toBeNull()
    expect(splashFamilyOf(['acme/Flintlock-7B'], SPLASH_FAMILIES_FALLBACK)).toBeNull()
    expect(splashFamilyOf(['acme/Flint-GGUF'], SPLASH_FAMILIES_FALLBACK)).toBe('Flint')
    // Qwen3.8-27B is not Qwen3.8-27B2, nor Qwen3.8-27B.1.
    expect(splashFamilyOf(['x/Qwen3.8-27B2'], SPLASH_FAMILIES_FALLBACK)).toBeNull()
    expect(splashFamilyOf(['x/Qwen3.8-27B.1'], SPLASH_FAMILIES_FALLBACK)).toBeNull()
  })

  it('follows the families the installed Splash reports', () => {
    expect(splashFamilyOf(['x/NewFamily-9B-GGUF'], ['NewFamily-9B'])).toBe('NewFamily-9B')
    expect(splashFamilyOf(['unsloth/Qwen3.6-35B-A3B-GGUF'], [])).toBeNull()
  })
})

describe('hubModelNames', () => {
  it('adds the base models a repository declares', () => {
    expect(
      hubModelNames('unsloth/X-GGUF', [
        'gguf',
        'base_model:Qwen/Qwen3.6-35B-A3B',
        'base_model:quantized:Qwen/Qwen3.6-35B-A3B',
        'license:apache-2.0',
      ])
    ).toEqual(['unsloth/X-GGUF', 'Qwen/Qwen3.6-35B-A3B', 'Qwen/Qwen3.6-35B-A3B'])
    expect(hubModelNames('a/b', undefined)).toEqual(['a/b'])
  })
})

describe('isSplitGguf', () => {
  it('spots one part of a split GGUF', () => {
    expect(isSplitGguf('Model-Q4_K_M-00001-of-00003.gguf')).toBe(true)
    expect(isSplitGguf('unsloth/Model-Q4_K_M-00001-of-00003')).toBe(true)
    expect(isSplitGguf('Model-Q4_K_M.gguf')).toBe(false)
  })
})

describe('splashModelName', () => {
  it('names a GGUF by what follows the shared model name, as Splash selects it', () => {
    expect(
      splashModelName('unsloth/Qwen3.6-35B-A3B-GGUF', 'gguf', 'Qwen3.6-35B-A3B-UD-Q4_K_M.gguf')
    ).toBe('unsloth/Qwen3.6-35B-A3B-GGUF:UD-Q4_K_M')
  })

  it('names a split GGUF once for all its parts', () => {
    expect(
      splashModelName(
        'AtomicChat/Qwen4-35B-A3B-Uncensored-GGUF',
        'gguf',
        'Qwen4-35B-A3B-Uncensored-AD-IQ3_S-00001-of-00002.gguf'
      )
    ).toBe('AtomicChat/Qwen4-35B-A3B-Uncensored-GGUF:AD-IQ3_S')
  })

  it("falls back to the file's quantization ending", () => {
    expect(splashModelName('mradermacher/Flint-i1-GGUF', 'gguf', 'Flint.i1-Q4_K_M.gguf')).toBe(
      'mradermacher/Flint-i1-GGUF:Q4_K_M'
    )
    expect(splashModelName('acme/Repo', 'gguf', 'other-name.Q8_0.gguf')).toBe('acme/Repo:Q8_0')
  })

  it('names an MLX repository by itself', () => {
    expect(splashModelName('mlx-community/Qwen3.8-27B-4bit', 'mlx')).toBe(
      'mlx-community/Qwen3.8-27B-4bit'
    )
  })
})

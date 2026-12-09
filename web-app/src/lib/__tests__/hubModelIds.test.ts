import { describe, it, expect } from 'vitest'
import { hubRepoId, mlxJaneModelId, repoFilePath } from '../hubModel'

describe('repoFilePath', () => {
  it("reads a file's path in its repository from a download URL", () => {
    expect(
      repoFilePath('https://huggingface.co/janhq/Jan-v3.5-4B-gguf/resolve/main/Jan-v3.5-4B-Q4_K_XL.gguf')
    ).toBe('Jan-v3.5-4B-Q4_K_XL.gguf')
    expect(repoFilePath('https://huggingface.co/o/r/resolve/main/sub%20dir/x.gguf?download=true')).toBe(
      'sub dir/x.gguf'
    )
    expect(repoFilePath('https://huggingface.co/mlx-community/gemma-2-9b-it-4bit')).toBeUndefined()
  })
})

describe('mlxJaneModelId', () => {
  it('names an MLX repository as the MLX engine saves it', () => {
    expect(mlxJaneModelId('mlx-community/gemma-2-9b-it-4bit')).toBe('gemma-2-9b-it-4bit')
    expect(mlxJaneModelId('o/Qwen3 VL (2B)')).toBe('Qwen3-VL-2B')
  })
})

describe('hubRepoId', () => {
  it("finds a curated model's repository in its download URLs", () => {
    const quant = (path: string) => ({ model_id: 'x', path, file_size: '1 GB' })
    expect(
      hubRepoId({
        model_name: 'Jan-v3.5-4B-gguf',
        quants: [quant('https://huggingface.co/janhq/Jan-v3.5-4B-gguf/resolve/main/Jan-v3.5-4B-Q4_K_XL.gguf')],
      })
    ).toBe('janhq/Jan-v3.5-4B-gguf')
    expect(hubRepoId({ model_name: 'unsloth/Qwen3-GGUF', quants: [] })).toBe('unsloth/Qwen3-GGUF')
    expect(hubRepoId({ model_name: 'lonely', quants: [] })).toBe('lonely')
  })
})

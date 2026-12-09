import { describe, it, expect } from 'vitest'
import { planVariant, type PlanInput } from '../variantEnginePlan'
import type { ModelCopy } from '../engineLinks'

const base: PlanInput = {
  engine: 'llamacpp',
  block: null,
  installed: true,
  engineModelId: null,
  janeCopy: null,
  copies: [],
  sizeBytes: 2_800_000_000,
}
const jane = { path: '/jane/llamacpp/models/acme/M/model.gguf', mmproj_path: null, size_bytes: 5 }
const hf: ModelCopy = { store: 'huggingface', path: '/hf/M.gguf', size_bytes: 5 }
const lms: ModelCopy = { store: 'lmstudio', path: '/lms/acme/M/M.gguf', size_bytes: 5 }
const blob: ModelCopy = { store: 'ollama', path: '/ollama/blobs/sha256-ab', size_bytes: 5 }

describe('planVariant', () => {
  it('reports why an engine cannot run the model before anything else', () => {
    expect(planVariant({ ...base, engine: 'splash', block: 'splashFamily' })).toEqual({
      kind: 'blocked',
      block: 'splashFamily',
    })
  })

  it('asks to install a separate app first, never Jane own engines', () => {
    expect(planVariant({ ...base, engine: 'ollama', installed: false })).toEqual({ kind: 'needsInstall' })
    expect(planVariant({ ...base, engine: 'llamacpp', installed: false }).kind).toBe('download')
  })

  it('uses what the engine already has', () => {
    expect(planVariant({ ...base, engineModelId: 'acme/M', copies: [hf] })).toEqual({
      kind: 'ready',
      modelId: 'acme/M',
    })
    expect(planVariant({ ...base, engine: 'lmstudio', copies: [hf, lms] })).toEqual({
      kind: 'ready',
      modelId: null,
      path: lms.path,
    })
  })

  it("links Jane's own copy into another app instead of downloading it again", () => {
    expect(planVariant({ ...base, engine: 'ollama', janeCopy: jane, copies: [hf] })).toEqual({
      kind: 'link',
      source: { from: 'jane', path: jane.path, mmprojPath: null, sizeBytes: 5 },
    })
    expect(planVariant({ ...base, engine: 'splash', janeCopy: jane }).kind).toBe('link')
  })

  it('imports a copy found elsewhere into Jane in place', () => {
    expect(planVariant({ ...base, copies: [blob, lms] })).toEqual({
      kind: 'link',
      source: { from: 'lmstudio', path: lms.path, sizeBytes: 5 },
    })
    // An Ollama blob is a whole GGUF too.
    expect(planVariant({ ...base, copies: [blob] })).toMatchObject({ kind: 'link', source: { from: 'ollama' } })
    expect(planVariant({ ...base, engine: 'lmstudio', copies: [blob] })).toMatchObject({
      kind: 'link',
      source: { from: 'ollama' },
    })
  })

  it("recognises the file among Jane's own models under another id", () => {
    const saved: ModelCopy = {
      store: 'jane',
      path: '/jane/llamacpp/models/Jan-v3.5-4B-Q4_K_XL/model.gguf',
      size_bytes: 5,
      model_id: 'Jan-v3.5-4B-Q4_K_XL',
    }
    expect(planVariant({ ...base, copies: [saved, hf] })).toEqual({
      kind: 'ready',
      modelId: 'Jan-v3.5-4B-Q4_K_XL',
    })
    expect(planVariant({ ...base, engine: 'lmstudio', copies: [hf, saved] })).toEqual({
      kind: 'link',
      source: { from: 'jane', path: saved.path, sizeBytes: 5 },
    })
  })

  it('downloads only when the file is nowhere on this machine', () => {
    expect(planVariant({ ...base, engine: 'ollama' })).toEqual({ kind: 'download', bytes: 2_800_000_000 })
    // A blob Ollama holds already becomes a model without a download.
    expect(planVariant({ ...base, engine: 'ollama', copies: [blob] })).toMatchObject({
      kind: 'link',
      source: { from: 'ollama', path: blob.path },
    })
    expect(planVariant({ ...base, engine: 'mlx', copies: [blob] })).toEqual({
      kind: 'download',
      bytes: 2_800_000_000,
    })
  })
})

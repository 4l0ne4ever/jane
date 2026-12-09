import { DEFAULT_MODEL_QUANTIZATIONS } from '@/constants/models'
import { parseFileSize, sumMlxModelBytes } from '@/lib/modelCompatibility'
import { selectDefaultQuant } from '@/lib/models'
import type { CatalogModel } from '@/services/models/types'

type QuantTier = { label: string; className: string }

export function getQuantTier(modelId: string): QuantTier | null {
  const id = modelId.toLowerCase()
  if (/(^|[-_.])(f32|bf16|f16|q8|q6)([-_.]|$)/.test(id)) {
    return { label: 'Large', className: 'bg-amber-500/10 text-amber-700 dark:text-amber-400' }
  }
  if (/(^|[-_.])(q5|q4_k|iq4)/.test(id)) {
    return {
      label: 'Balanced',
      className: 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400',
    }
  }
  if (/(^|[-_.])(iq2|iq3|q2|q3|q4_0|q4_1)/.test(id)) {
    return { label: 'Small', className: 'bg-blue-500/10 text-blue-600 dark:text-blue-400' }
  }
  return null
}

/** Bytes of the variant a hub card represents: its MLX shards, or the default GGUF quant. */
export function hubModelBytes(model: CatalogModel): number | null {
  if (model.is_mlx) return sumMlxModelBytes(model) || null
  const quant = selectDefaultQuant(model.quants, DEFAULT_MODEL_QUANTIZATIONS)
  return parseFileSize(quant?.file_size)
}

/**
 * The id Jane's MLX engine keeps a downloaded MLX repository under: its name
 * without the owner, spaces turned to dashes and odd characters dropped.
 */
export function mlxJaneModelId(repoName: string): string {
  const name = repoName.split('/').pop() ?? repoName
  return name.replace(/\s+/g, '-').replace(/[^a-zA-Z0-9\-_./]/g, '')
}

/** A Hub download URL's file path in its repository (`…/resolve/<rev>/<path>`). */
export function repoFilePath(url: string): string | undefined {
  const m = /\/resolve\/[^/]+\/(.+?)(?:\?.*)?$/.exec(url)
  return m ? decodeURIComponent(m[1]) : undefined
}

/**
 * The model's Hugging Face repository (`owner/repo`). The curated catalog
 * names some models without their owner; their download URLs still carry it.
 */
export function hubRepoId(model: Pick<CatalogModel, 'model_name' | 'quants' | 'safetensors_files'>): string {
  if (model.model_name.includes('/')) return model.model_name
  const url = model.quants?.[0]?.path ?? model.safetensors_files?.[0]?.path
  const m = url ? /huggingface\.co\/([^/]+\/[^/]+)\/resolve\//.exec(url) : null
  return m ? m[1] : model.model_name
}

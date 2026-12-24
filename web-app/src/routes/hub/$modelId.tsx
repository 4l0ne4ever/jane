import HeaderPage from '@/containers/HeaderPage'
import {
  createFileRoute,
  useParams,
  useNavigate,
  useSearch,
} from '@tanstack/react-router'
import {
  IconArrowLeft,
  IconDownload,
  IconClock,
  IconFileCode,
} from '@tabler/icons-react'
import { route } from '@/constants/routes'
import { useModelSources } from '@/hooks/useModelSources'
import { extractModelName, extractDescription } from '@/lib/models'
import { RenderMarkdown } from '@/containers/RenderMarkdown'
import { useEffect, useMemo, useCallback, useState } from 'react'
import { useModelProvider } from '@/hooks/useModelProvider'
import { useDownloadStore } from '@/hooks/useDownloadStore'
import { useServiceHub } from '@/hooks/useServiceHub'
import type { CatalogModel, ModelQuant } from '@/services/models/types'
import { isSpecSidecar, pickSpecSibling } from '@/lib/specDraft'
import { Progress } from '@/components/ui/progress'
import { Button } from '@/components/ui/button'
import { cn, formatBytes } from '@/lib/utils'
import { hubRepoId, mlxJaneModelId, repoFilePath } from '@/lib/hubModel'
import { MlxModelDownloadAction } from '@/containers/MlxModelDownloadAction'
import { useGeneralSetting } from '@/hooks/useGeneralSetting'
import { ModelInfoHoverCard } from '@/containers/ModelInfoHoverCard'
import { DEFAULT_MODEL_QUANTIZATIONS } from '@/constants/models'
import { useTranslation } from '@/i18n'
import {
  ModelHeaderTags,
  ModelOverview,
  VariantMemoryPanel,
} from '@/containers/ModelOverview'
import { useModelVariants } from '@/hooks/useModelVariants'
import { DeviceFitBadge } from '@/containers/DeviceFitBadge'
import { parseFileSize, sumMlxModelBytes } from '@/lib/modelCompatibility'
import { EngineChooser } from '@/containers/EngineChooser'
import { HubEngineAction } from '@/containers/HubEngineAction'
import { useEngineHost } from '@/hooks/useEngineHost'
import {
  builtInEngine,
  compatibleEngines,
  engineBlock,
  engineOptions,
  hubModelNames,
  isSplitGguf,
  type EngineId,
} from '@/lib/modelEngines'

type SearchParams = {
  repo: string
}

const VARIANTS_PREVIEW = 8

export const Route = createFileRoute('/hub/$modelId')({
  component: HubModelDetailContent,
  validateSearch: (search: Record<string, unknown>): SearchParams => ({
    repo: typeof search.repo === 'string' ? search.repo : '',
  }),
})

function HubModelDetailContent() {
  const { t } = useTranslation()
  const { modelId } = useParams({ from: Route.id })
  const navigate = useNavigate()
  const { huggingfaceToken } = useGeneralSetting()
  const sources = useModelSources((s) => s.sources)
  const ensureSources = useModelSources((s) => s.ensureSources)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const search = useSearch({ from: Route.id as any })
  const repoParam = typeof search?.repo === 'string' ? search.repo : ''
  const { getProviderByName } = useModelProvider()
  const llamaProvider = getProviderByName('llamacpp')
  const mlxProvider = getProviderByName('mlx')
  const {
    downloads,
    localDownloadingModels,
    addLocalDownloadingModel,
    setResumeParams,
  } = useDownloadStore()
  const serviceHub = useServiceHub()
  const [repoData, setRepoData] = useState<CatalogModel | undefined>()
  const [isLoadingRepo, setIsLoadingRepo] = useState(true)

  // State for README content
  const [readmeContent, setReadmeContent] = useState<string>('')
  const [isLoadingReadme, setIsLoadingReadme] = useState(false)


  useEffect(() => {
    void ensureSources()
  }, [ensureSources])

  // A curated model's repository, which its catalog name may leave out.
  const catalogEntry = useMemo(
    () => sources.find((model) => model.model_name === modelId),
    [sources, modelId]
  )
  const catalogRepoId = catalogEntry ? hubRepoId(catalogEntry) : undefined

  useEffect(() => {
    let cancelled = false
    setRepoData(undefined)
    setIsLoadingRepo(true)
    serviceHub
      .models()
      .fetchHuggingFaceRepo(repoParam || catalogRepoId || modelId, huggingfaceToken)
      .then((repoInfo) => {
        if (cancelled || !repoInfo) return
        const repoDetail = serviceHub
          .models()
          .convertHfRepoToCatalogModel(repoInfo)
        setRepoData(repoDetail || undefined)
      })
      .catch((error) => {
        if (!cancelled) console.error('Failed to fetch Hugging Face repo:', error)
      })
      .finally(() => {
        if (!cancelled) setIsLoadingRepo(false)
      })
    return () => {
      cancelled = true
    }
  }, [serviceHub, modelId, repoParam, catalogRepoId, huggingfaceToken])
  // Find the model data from sources
  const modelData = useMemo(() => {
    return sources.find((model) => model.model_name === modelId) ?? repoData
  }, [sources, modelId, repoData])

  // Speculative draft companions are paired with a real quant at download
  // time, not standalone models — keep them out of the selectable variant list.
  // An MLX repository is one model (its safetensors shards together): it is
  // listed as a single row, so it gets the same memory, speed and engine
  // choice as a GGUF variant.
  const displayQuants = useMemo<ModelQuant[]>(() => {
    const quants = modelData?.quants?.filter((q) => !isSpecSidecar(q)) ?? []
    if (quants.length > 0 || !modelData?.is_mlx) return quants
    const bytes = sumMlxModelBytes(modelData)
    if (!bytes) return []
    return [
      {
        model_id: modelData.model_name,
        path: `https://huggingface.co/${hubRepoId(modelData)}`,
        file_size: formatBytes(bytes),
        size_bytes: bytes,
      },
    ]
  }, [modelData])

  // Download processes
  const downloadProcesses = useMemo(
    () =>
      Object.values(downloads).map((download) => ({
        id: download.name,
        name: download.name,
        progress: download.progress,
        current: download.current,
        total: download.total,
      })),
    [downloads]
  )

  // Handle model use
  const handleUseModel = useCallback(
    (selectedModelId: string) => {
      const provider = modelData?.is_mlx ? 'mlx' : 'llamacpp'
      navigate({
        to: route.home,
        params: {},
        search: {
          threadModel: {
            id: selectedModelId,
            provider,
          },
        },
      })
    },
    [navigate, modelData?.is_mlx]
  )

  // Format the date
  const formatDate = (dateString: string) => {
    const date = new Date(dateString)
    const now = new Date()
    const diffTime = Math.abs(now.getTime() - date.getTime())
    const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24))

    if (diffDays < 7) {
      return `${diffDays} days ago`
    } else if (diffDays < 30) {
      const weeks = Math.floor(diffDays / 7)
      return `${weeks} week${weeks > 1 ? 's' : ''} ago`
    } else if (diffDays < 365) {
      const months = Math.floor(diffDays / 30)
      return `${months} month${months > 1 ? 's' : ''} ago`
    } else {
      const years = Math.floor(diffDays / 365)
      return `${years} year${years > 1 ? 's' : ''} ago`
    }
  }

  // Which variant the memory panel describes; the recommended one until a
  // row is clicked.
  const [selectedVariantId, setSelectedVariantId] = useState<string | null>(null)
  const [showAllVariants, setShowAllVariants] = useState(false)
  // Stable, so download progress and row clicks do not re-render the README.
  const readmeUrl = modelData?.readme
  const readme = useMemo(
    () =>
      readmeUrl
        ? { content: readmeContent, loading: isLoadingReadme, url: readmeUrl }
        : undefined,
    [readmeUrl, readmeContent, isLoadingReadme]
  )
  const { recommended: recommendedVariant } = useModelVariants(modelData)

  // "Run with": the engine each row's action and speed estimate is for.
  const engineHost = useEngineHost()
  const weightFormat = modelData?.is_mlx ? 'mlx' : 'gguf'
  const modelNames = useMemo(
    () =>
      modelData
        ? hubModelNames(hubRepoId(modelData), [
            ...(modelData.hf_tags ?? []),
            ...(repoData?.hf_tags ?? []),
          ])
        : [],
    [modelData, repoData?.hf_tags]
  )
  const repoEngineOptions = useMemo(
    () => engineOptions({ format: weightFormat, names: modelNames }, engineHost),
    [weightFormat, modelNames, engineHost]
  )
  const [chosenEngine, setChosenEngine] = useState<EngineId | null>(null)
  const selectedEngine: EngineId =
    chosenEngine && repoEngineOptions.some((o) => o.engine === chosenEngine && o.block === null)
      ? chosenEngine
      : builtInEngine(weightFormat)
  // The Hub's own listing of each file (size, SHA-256): a repository lookup
  // has them, the curated catalog may not.
  // Keyed by the file's path in the repository: the catalog and a repository
  // lookup name a quant's model_id differently (with or without the owner).
  const hubFiles = useMemo(
    () => new Map((repoData?.quants ?? []).map((q) => [repoFilePath(q.path), q])),
    [repoData?.quants]
  )
  useEffect(() => {
    setSelectedVariantId(null)
    setShowAllVariants(false)
  }, [modelData?.model_name])
  // Repos can carry dozens of quants; list the first few (plus the
  // recommended and selected ones) until the user asks for all.
  const visibleQuants = useMemo(() => {
    if (showAllVariants || displayQuants.length <= VARIANTS_PREVIEW + 2) return displayQuants
    const keep = new Set([recommendedVariant?.id, selectedVariantId])
    return displayQuants.filter((q, i) => i < VARIANTS_PREVIEW || keep.has(q.model_id))
  }, [displayQuants, showAllVariants, recommendedVariant?.id, selectedVariantId])

  // Fetch README content when modelData.readme is available
  useEffect(() => {
    const readmeUrl = modelData?.readme
    setReadmeContent('')
    if (!readmeUrl) {
      setIsLoadingReadme(false)
      return
    }
    const controller = new AbortController()
    setIsLoadingReadme(true)
    // Try fetching without headers first
    // There is a weird issue where this HF link will return error when access public repo with auth header
    fetch(readmeUrl, { signal: controller.signal })
      .then((response) => {
        if (!response.ok && huggingfaceToken) {
          // Retry with Authorization header if first fetch failed
          return fetch(readmeUrl, {
            signal: controller.signal,
            headers: {
              Authorization: `Bearer ${huggingfaceToken}`,
            },
          })
        }
        return response
      })
      .then((response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        return response.text()
      })
      .then((content) => {
        if (!controller.signal.aborted) {
          setReadmeContent(content)
          setIsLoadingReadme(false)
        }
      })
      .catch((error) => {
        if (!controller.signal.aborted) {
          console.error('Failed to fetch README:', error)
          setIsLoadingReadme(false)
        }
      })
    return () => controller.abort()
  }, [modelData?.readme, huggingfaceToken])

  if (!modelData) {
    return (
      <div className="flex flex-col h-svh w-full">
        <HeaderPage>
          <Button
            onClick={() => navigate({ to: route.hub.index })}
            aria-label={t('common:back')}
            variant="ghost"
            size="sm"
          >
            <IconArrowLeft size={18} className="text-muted-foreground" />
            <span className="text-foreground">{t('common:hub')}</span>
          </Button>
        </HeaderPage>
        <div className="flex-1 flex items-center justify-center">
          <p className="text-muted-foreground">
            {isLoadingRepo ? t('common:loading') : t('hub:noModels')}
          </p>
        </div>
      </div>
    )
  }

  return (
    <div className="flex flex-col h-svh w-full">
      <HeaderPage>
        <div className="flex items-center gap-2 w-full">
          <Button
            onClick={() => navigate({ to: route.hub.index })}
            aria-label="Go back"
            variant="ghost"
            size="sm"
            className='relative z-20'
          >
            <IconArrowLeft size={18} className="text-muted-foreground" />
            <span className="text-foreground">Back to Hub</span>
          </Button>
        </div>
      </HeaderPage>

      <div className="flex-1 overflow-y-auto ">
        <div className="md:w-4/5 mx-auto">
          <div className="max-w-4xl mx-auto p-6">
            {/* Model Header */}
            <div className="mb-8">
              <h1
                className="text-2xl font-semibold mb-4 capitalize wrap-break-word line-clamp-2"
                title={
                  extractModelName(modelData.model_name) ||
                  modelData.model_name
                }
              >
                {extractModelName(modelData.model_name) ||
                  modelData.model_name}
              </h1>

              {/* Stats */}
              <div className="flex items-center gap-4 text-sm text-foreground mb-4 flex-wrap">
                {modelData.developer && (
                  <>
                    <span>By {modelData.developer}</span>
                  </>
                )}
                <div className="flex items-center gap-2">
                  <IconDownload size={16} />
                  <span>{modelData.downloads || 0} Downloads</span>
                </div>
                {modelData.created_at && (
                  <div className="flex items-center gap-2">
                    <IconClock size={16} />
                    <span>Updated {formatDate(modelData.created_at)}</span>
                  </div>
                )}
              </div>

              {/* Description */}
              {modelData.description && (
                <div className="text-muted-foreground mb-4">
                  <RenderMarkdown
                    className="select-none reset-heading"
                    content={
                      extractDescription(modelData.description) ||
                      modelData.description
                    }
                  />
                </div>
              )}

              {/* Task and strength tags; each opens the Hub filtered by it */}
              <ModelHeaderTags model={modelData} />
            </div>

            <ModelOverview model={modelData} readme={readme} />

            {/* Variants Section */}
            {displayQuants.length > 0 && (
              <div className="mb-8">
                <div className="flex items-center gap-2 mb-4">
                  <IconFileCode size={20} className="text-muted-foreground" />
                  <h2 className="text-lg font-semibold text-foreground">
                    Variants ({displayQuants.length})
                  </h2>
                </div>

                <VariantMemoryPanel
                  className="mb-4"
                  model={modelData}
                  selectedId={selectedVariantId ?? recommendedVariant?.id ?? null}
                />

                <EngineChooser
                  className="mb-4"
                  options={repoEngineOptions}
                  value={selectedEngine}
                  onChange={setChosenEngine}
                />

                <div className="w-full overflow-x-auto">
                  <table className="w-full min-w-[500px]">
                    <thead>
                      <tr className="border-b ">
                        <th className="text-left py-3 px-2 text-sm font-medium">
                          Version
                        </th>
                        <th className="text-left py-3 px-2 text-sm font-medium">
                          Format
                        </th>
                        <th className="text-left py-3 px-2 text-sm font-medium">
                          Size
                        </th>
                        <th></th>
                        <th className="text-right py-3 px-2 text-sm font-medium">
                          Action
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {visibleQuants.map((variant) => {
                        const isDownloading =
                          localDownloadingModels.has(variant.model_id) ||
                          downloadProcesses.some(
                            (e) => e.id === variant.model_id
                          )
                        const downloadProgress =
                          downloadProcesses.find(
                            (e) => e.id === variant.model_id
                          )?.progress || 0
                        const activeProvider = modelData.is_mlx ? mlxProvider : llamaProvider
                        const janeLocalId = modelData.is_mlx
                          ? mlxJaneModelId(modelData.model_name)
                          : variant.model_id
                        const janeModelId = activeProvider?.models.find(
                          (m: { id: string }) =>
                            m.id === janeLocalId ||
                            m.id === `${modelData.developer}/${janeLocalId}`
                        )?.id
                        const isDownloaded = janeModelId !== undefined
                        // The file's path in the repository, from its download URL.
                        const fileName = modelData.is_mlx ? undefined : repoFilePath(variant.path)
                        const hubFile = modelData.is_mlx
                          ? variant
                          : fileName
                            ? hubFiles.get(fileName)
                            : undefined
                        const rowSpec = {
                          format: weightFormat,
                          names: modelNames,
                          split: fileName ? isSplitGguf(fileName) : false,
                        } as const
                        const rowBlock = engineBlock(selectedEngine, rowSpec, engineHost)
                        const rowEngines = compatibleEngines(rowSpec, engineHost)

                        // Extract format from model_id
                        const format = modelData.is_mlx
                          ? 'MLX'
                          : variant.model_id.toLowerCase().includes('tensorrt')
                            ? 'TensorRT'
                            : 'GGUF'

                        // Extract version name (remove format suffix)
                        const versionName = (modelData.is_mlx
                          ? modelData.model_name.split('/').pop() ?? variant.model_id
                          : variant.model_id
                        )
                          .replace(/_GGUF$/i, '')
                          .replace(/-GGUF$/i, '')
                          .replace(/_TensorRT$/i, '')
                          .replace(/-TensorRT$/i, '')

                        const isRowSelected =
                          variant.model_id ===
                          (selectedVariantId ?? recommendedVariant?.id)

                        return (
                          <tr
                            key={variant.model_id}
                            tabIndex={0}
                            aria-selected={isRowSelected}
                            onClick={() => setSelectedVariantId(variant.model_id)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault()
                                setSelectedVariantId(variant.model_id)
                              }
                            }}
                            className={cn(
                              'border-b border-border cursor-pointer transition-colors hover:bg-secondary/40',
                              isRowSelected && 'bg-secondary/60'
                            )}
                          >
                            <td className="py-3 px-2">
                              <div className="flex items-center gap-2">
                                <span className="text-sm font-medium">
                                  {versionName}
                                </span>
                                {variant.model_id === recommendedVariant?.id && (
                                  <span className="text-xs font-medium px-1.5 py-0.5 rounded bg-primary/10 text-primary">
                                    {t('jane:tags.recommendedShort')}
                                  </span>
                                )}
                              </div>
                            </td>
                            <td className="py-3 px-2">
                              <span className="text-sm text-muted-foreground">
                                {format}
                              </span>
                            </td>
                            <td className="py-3 px-2">
                              <div className="flex items-center gap-2">
                                <span className="text-sm text-muted-foreground">
                                  {variant.file_size}
                                </span>
                                <DeviceFitBadge
                                  compact
                                  engine={rowBlock === null ? selectedEngine : builtInEngine(weightFormat)}
                                  format={weightFormat}
                                  engines={rowEngines}
                                  modelBytes={parseFileSize(variant.file_size)}
                                  modelName={`${modelData.model_name} ${variant.model_id}`}
                                />
                              </div>
                            </td>
                            <td>
                              <ModelInfoHoverCard
                                model={modelData}
                                variant={variant}
                                defaultModelQuantizations={
                                  DEFAULT_MODEL_QUANTIZATIONS
                                }
                              />
                            </td>
                            <td
                              className="py-3 px-2 text-right ml-auto"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <HubEngineAction
                                engine={selectedEngine}
                                block={rowBlock}
                                variantRef={{
                                  repoId: hubRepoId(modelData),
                                  format: weightFormat,
                                  fileName,
                                  name: versionName.split('/').pop() ?? versionName,
                                  names: modelNames,
                                  sizeBytes: variant.size_bytes ?? hubFile?.size_bytes,
                                }}
                                sha256={hubFile?.sha256}
                                sizeBytes={hubFile?.size_bytes}
                                janeId={janeModelId ?? janeLocalId}
                                janeHas={isDownloaded}
                                builtInCell={modelData.is_mlx ? (
                                  <MlxModelDownloadAction model={modelData} />
                                ) : (() => {
                                if (isDownloading && !isDownloaded) {
                                  return (
                                    <div className="flex items-center justify-end gap-2">
                                      <Progress
                                        value={downloadProgress * 100}
                                        className="w-12"
                                      />
                                      <span className="text-xs text-muted-foreground text-right">
                                        {Math.round(downloadProgress * 100)}%
                                      </span>
                                    </div>
                                  )
                                }

                                if (isDownloaded) {
                                  return (
                                    <Button
                                      variant="default"
                                      size="sm"
                                      onClick={() =>
                                        handleUseModel(variant.model_id)
                                      }
                                    >
                                      {t('hub:newChat')}
                                    </Button>
                                  )
                                }

                                return (
                                  <Button
                                    size="sm"
                                    onClick={() => {
                                      addLocalDownloadingModel(
                                        variant.model_id
                                      )
                                      const mmprojPath = (
                                        modelData.mmproj_models?.find(
                                          (e) =>
                                            e.model_id.toLowerCase() ===
                                            'mmproj-f16'
                                        ) || modelData.mmproj_models?.[0]
                                      )?.path
                                      const specDraft = pickSpecSibling(
                                        modelData.quants,
                                        variant
                                      )
                                      setResumeParams(variant.model_id, {
                                        modelPath: variant.path,
                                        mmprojPath,
                                        hfToken: huggingfaceToken,
                                      })
                                      serviceHub
                                        .models()
                                        .pullModelWithMetadata(
                                          variant.model_id,
                                          variant.path,
                                          mmprojPath,
                                          huggingfaceToken,
                                          undefined,
                                          specDraft?.quant.path,
                                          specDraft?.kind
                                        )
                                    }}
                                    className={cn(isDownloading && 'hidden')}
                                    variant="outline"
                                  >
                                    Download
                                  </Button>
                                )
                              })()}
                              />
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
                {displayQuants.length > VARIANTS_PREVIEW + 2 && (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="mt-2 text-muted-foreground"
                    onClick={() => setShowAllVariants((v) => !v)}
                  >
                    {showAllVariants
                      ? t('jane:list.showLess')
                      : t('jane:list.showAll', { count: displayQuants.length })}
                  </Button>
                )}
              </div>
            )}

          </div>
        </div>
      </div>
    </div>
  )
}

import { describe, it, expect, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'

vi.mock('@/i18n/react-i18next-compat', () => ({
  useTranslation: () => ({
    t: (k: string, opts?: Record<string, unknown>) =>
      opts && 'count' in opts ? `${k}:${opts.count}` : k,
  }),
}))

vi.mock('@/hooks/useServiceHub', () => ({
  useServiceHub: () => ({
    models: () => ({ getEngineVersion: async () => ({ version: '1.0.0', tag: 'b12359' }) }),
  }),
}))

const hardwareData = { total_memory: 24576, cpu: { name: 'Apple M4' }, gpus: [] }
vi.mock('@/hooks/useHardware', () => {
  const useHardware = Object.assign(() => hardwareData, {
    getState: () => ({ hardwareData }),
    subscribe: () => () => {},
  })
  return { useHardware }
})
vi.mock('@/hooks/useDeviceProfile', () => ({
  hardwareFingerprint: () => 'fp',
  useDeviceProfile: {
    getState: () => ({ benchmarkedAt: 1, benchmarkedOn: 'fp', cpuBenchmarkGbps: 80, gpuBenchmarkGbps: 90 }),
  },
}))
vi.mock('@/lib/deviceProfile', () => ({ estimateBandwidth: () => ({ gbps: 85, source: 'measured' }) }))
vi.mock('@/hooks/useModelProvider', () => ({
  useModelProvider: { getState: () => ({ getProviderByName: () => undefined }) },
}))

const runtimes = {
  ollama: { running: true, version: '0.13.0', models: [{ id: 'qwen3:8b' }] },
  lmstudio: { running: false, models: [] },
  splash: { running: false, models: [] },
}
vi.mock('@/hooks/useLocalRuntimes', () => ({
  useLocalRuntimes: { getState: () => ({ refresh: async () => {}, runtimes }) },
}))
const tools = {
  ollama: { installed: true },
  lmstudio: { installed: true },
  splash: { installed: false },
}
vi.mock('@/hooks/useLocalTools', () => ({
  useLocalTools: { getState: () => ({ detect: async () => {}, tools }) },
}))

import { StartupSplash } from '../StartupSplash'

describe('StartupSplash', () => {
  it('tells an installed app that is stopped from one that is not installed', async () => {
    render(<StartupSplash />)
    await waitFor(() => expect(screen.getByText('jane:splash.installedStopped')).toBeInTheDocument())
    // Ollama runs: its version and how many models it has (counted properly).
    expect(screen.getByText('v0.13.0 · jane:splash.models:1')).toBeInTheDocument()
    // LM Studio is installed but stopped: not "not found".
    expect(screen.getAllByText('jane:splash.installedStopped')).toHaveLength(1)
    expect(screen.queryByText('jane:splash.notFound')).not.toBeInTheDocument()
  })
})

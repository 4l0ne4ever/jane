import { describe, it, expect, vi, beforeEach } from 'vitest'

const updateProvider = vi.fn()
let provider: Record<string, unknown> | undefined
vi.mock('@/hooks/useModelProvider', () => ({
  useModelProvider: {
    getState: () => ({
      getProviderByName: () => provider,
      updateProvider: (...a: unknown[]) => updateProvider(...a),
    }),
  },
}))
vi.mock('@tauri-apps/plugin-http', () => ({ fetch: vi.fn() }))

import { runtimeHost, setRuntimeBaseUrl } from '../useLocalRuntimes'

beforeEach(() => {
  updateProvider.mockReset()
  provider = {
    provider: 'splash',
    base_url: 'http://127.0.0.1:8000/v1',
    settings: [
      { key: 'base-url', controller_props: { value: 'http://127.0.0.1:8000/v1', placeholder: 'x' } },
      { key: 'other', controller_props: { value: 'kept' } },
    ],
  }
})

describe('setRuntimeBaseUrl', () => {
  it('moves both copies of the address together', () => {
    setRuntimeBaseUrl('splash', 'http://127.0.0.1:8001/v1')
    expect(updateProvider).toHaveBeenCalledWith('splash', {
      base_url: 'http://127.0.0.1:8001/v1',
      settings: [
        { key: 'base-url', controller_props: { value: 'http://127.0.0.1:8001/v1', placeholder: 'x' } },
        { key: 'other', controller_props: { value: 'kept' } },
      ],
    })
  })

  it('leaves a missing provider alone', () => {
    provider = undefined
    setRuntimeBaseUrl('splash', 'http://127.0.0.1:8001/v1')
    expect(updateProvider).not.toHaveBeenCalled()
  })

  it('is what runtimeHost then reads', () => {
    expect(runtimeHost('splash')).toBe('http://127.0.0.1:8000')
  })
})

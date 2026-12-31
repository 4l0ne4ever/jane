/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom'

const h = vi.hoisted(() => ({
  invoke: vi.fn(),
  fetch: vi.fn(),
}))

vi.mock('@tanstack/react-router', () => ({
  createFileRoute: () => (config: any) => ({ ...config, id: '/local-runtimes' }),
  Link: ({ children }: any) => <a>{children}</a>,
}))
vi.mock('@/i18n/react-i18next-compat', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))
vi.mock('@/containers/HeaderPage', () => ({ default: ({ children }: any) => <div>{children}</div> }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: (...a: unknown[]) => h.invoke(...a) }))
vi.mock('@tauri-apps/api/event', () => ({ listen: () => Promise.resolve(() => {}) }))
vi.mock('@tauri-apps/plugin-http', () => ({ fetch: (...a: unknown[]) => h.fetch(...a) }))
vi.mock('@/hooks/useLiveResources', () => ({
  useLiveResources: () => ({ availableRam: null }),
  useLiveResourcesPolling: () => {},
  useLiveResourcesStore: (sel: any) => sel({ availableRam: null }),
}))
vi.mock('@/hooks/useDeviceProfile', () => ({
  useDeviceProfile: (sel: any) => sel({ ensureBenchmark: () => {} }),
}))
vi.mock('@/containers/DeviceFitBadge', () => ({ DeviceFitBadge: () => null }))

import { Route } from '../local-runtimes'

beforeEach(() => {
  h.invoke.mockReset()
  h.fetch.mockReset()
  h.fetch.mockRejectedValue(new Error('connection refused'))
})

describe('Local runtimes page', () => {
  it('installs a runtime that is missing when Install is clicked', async () => {
    let finishInstall!: () => void
    h.invoke.mockImplementation((cmd: string) => {
      if (cmd === 'detect_local_tools')
        return Promise.resolve([
          { id: 'ollama', installed: false, path: null, version: null, can_install: true, managed: false },
          { id: 'lmstudio', installed: false, path: null, version: null, can_install: true, managed: false },
          { id: 'hf', installed: false, path: null, version: null, can_install: true, managed: false },
        ])
      if (cmd === 'install_local_tool') return new Promise<void>((r) => (finishInstall = r))
      return Promise.resolve(null)
    })
    const Page = (Route as any).component
    render(<Page />)

    const card = await screen.findByTestId('runtime-card-lmstudio')
    const button = await waitFor(() => {
      const b = card.querySelector('button')
      expect(b).toHaveTextContent('jane:tools.install')
      return b!
    })
    fireEvent.click(button)

    await waitFor(() =>
      expect(h.invoke).toHaveBeenCalledWith('install_local_tool', { tool: 'lmstudio' })
    )
    expect(card).toHaveTextContent('jane:tools.installing')
    finishInstall()
  })

  it("offers the models Splash already downloaded and starts one in a click", async () => {
    const wasMacos = (globalThis as any).IS_MACOS
    ;(globalThis as any).IS_MACOS = true
    const installed = 'AtomicChat/Qwen4-35B-A3B-Uncensored-GGUF:AD-IQ3_S'
    h.invoke.mockImplementation((cmd: string) => {
      if (cmd === 'detect_local_tools')
        return Promise.resolve([
          { id: 'splash', installed: true, path: '/Users/x/.jane/splash/splash', version: '1.9.3', can_install: true, managed: true },
        ])
      if (cmd === 'splash_installed_models') return Promise.resolve([installed])
      if (cmd === 'serve_splash_model') return new Promise(() => {})
      return Promise.resolve(null)
    })
    const Page = (Route as any).component
    render(<Page />)

    const card = await screen.findByTestId('runtime-card-splash')
    const chip = await waitFor(() => {
      const b = Array.from(card.querySelectorAll('button')).find(
        (el) => el.textContent === 'Qwen4-35B-A3B-Uncensored-GGUF:AD-IQ3_S'
      )
      expect(b).toBeTruthy()
      return b!
    })
    expect(card).toHaveTextContent('jane:runtimes.splashDownloaded')
    fireEvent.click(chip)
    await waitFor(() =>
      expect(h.invoke).toHaveBeenCalledWith(
        'serve_splash_model',
        expect.objectContaining({ model: installed })
      )
    )
    ;(globalThis as any).IS_MACOS = wasMacos
  })
})

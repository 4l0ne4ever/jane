import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'
import '@testing-library/jest-dom'

vi.mock('@tanstack/react-router', () => ({
  createFileRoute: () => (options: unknown) => options,
}))
vi.mock('@/i18n/react-i18next-compat', () => ({
  useTranslation: () => ({
    t: (k: string, o?: Record<string, unknown>) =>
      o ? `${k} ${Object.values(o).join(' ')}` : k,
  }),
}))
vi.mock('@/containers/SettingsMenu', () => ({ default: () => null }))
vi.mock('@/containers/HeaderPage', () => ({
  default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))
vi.mock('@/containers/LocalToolsPanel', () => ({ LocalToolsPanel: () => null }))

const toastMock = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }))
vi.mock('sonner', () => ({ toast: toastMock }))

const api = vi.hoisted(() => ({
  torCheckConnection: vi.fn(),
  torBlocklistStatus: vi.fn(),
  torBlocklistUpdate: vi.fn(),
  torBlocklistCheckEntry: vi.fn(),
}))
vi.mock('@janhq/tauri-plugin-torsearch-api', () => api)

import { BlocklistSettings, Route } from '../tor-search'
import { useTorSearchConfig } from '@/hooks/useTorSearchConfig'

const present = {
  path: '/h/.jane/tor/blocklist/ahmia-banned.txt',
  present: true,
  entries: 60123,
  updated_at: 1_767_000_000,
  stale: false,
}

function Harness({ socksProxy = '' }: { socksProxy?: string }) {
  const s = useTorSearchConfig()
  return (
    <BlocklistSettings
      enabled={s.blocklistEnabled}
      custom={s.blocklistCustom}
      socksProxy={socksProxy}
      setEnabled={s.setBlocklistEnabled}
      add={s.addBlocklistEntry}
      remove={s.removeBlocklistEntry}
    />
  )
}

describe('Tor settings: abuse blocklist', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useTorSearchConfig.setState({ blocklistEnabled: true, blocklistCustom: [] })
    api.torBlocklistStatus.mockResolvedValue(present)
    api.torCheckConnection.mockResolvedValue({
      connected: false,
      proxy_url: '',
      source: 'none',
      latency_ms: 0,
      message: 'off',
    })
  })

  it('is on by default for a new install', () => {
    useTorSearchConfig.persist?.clearStorage?.()
    const fresh = useTorSearchConfig.getInitialState()
    expect(fresh.blocklistEnabled).toBe(true)
    expect(fresh.blocklistCustom).toEqual([])
  })

  it('shows how many entries the list holds', async () => {
    render(<Harness />)
    expect(await screen.findByTestId('tor-blocklist-status')).toHaveTextContent(
      'settings:torSearch.blocklistStatus 60123'
    )
  })

  it('says when the list is missing, stale or unreadable', async () => {
    api.torBlocklistStatus.mockResolvedValueOnce({ ...present, present: false, entries: 0, updated_at: null })
    const { unmount } = render(<Harness />)
    expect(await screen.findByText('settings:torSearch.blocklistMissing')).toBeInTheDocument()
    unmount()
    api.torBlocklistStatus.mockResolvedValueOnce({ ...present, stale: true })
    const r2 = render(<Harness />)
    await waitFor(() =>
      expect(screen.getByTestId('tor-blocklist-status')).toHaveTextContent('blocklistStale')
    )
    r2.unmount()
    api.torBlocklistStatus.mockResolvedValueOnce({ ...present, entries: 0, error: 'not in Ahmia format' })
    render(<Harness />)
    expect(await screen.findByText('not in Ahmia format')).toBeInTheDocument()
  })

  it('switches off and on', async () => {
    render(<Harness />)
    const sw = screen.getByRole('switch', { name: 'settings:torSearch.blocklist' })
    fireEvent.click(sw)
    expect(useTorSearchConfig.getState().blocklistEnabled).toBe(false)
    // Off: no status, no list editing.
    expect(screen.queryByTestId('tor-blocklist-status')).toBeNull()
    expect(screen.queryByPlaceholderText('settings:torSearch.blocklistCustomPlaceholder')).toBeNull()
    fireEvent.click(sw)
    expect(useTorSearchConfig.getState().blocklistEnabled).toBe(true)
  })

  it('adds a valid entry, refuses an invalid or duplicate one, and removes', async () => {
    render(<Harness />)
    const input = screen.getByPlaceholderText('settings:torSearch.blocklistCustomPlaceholder')
    const add = screen.getByRole('button', { name: 'settings:torSearch.blocklistAdd' })
    expect(add).toBeDisabled()

    api.torBlocklistCheckEntry.mockRejectedValueOnce({ message: "'nope' is not a full domain" })
    fireEvent.change(input, { target: { value: 'nope' } })
    await act(async () => fireEvent.click(add))
    expect(await screen.findByText("'nope' is not a full domain")).toBeInTheDocument()
    expect(useTorSearchConfig.getState().blocklistCustom).toEqual([])

    api.torBlocklistCheckEntry.mockResolvedValue('example.com')
    fireEvent.change(input, { target: { value: '  example.com ' } })
    // Typing clears the old error.
    expect(screen.queryByText("'nope' is not a full domain")).toBeNull()
    await act(async () => fireEvent.submit(input.closest('form')!))
    expect(useTorSearchConfig.getState().blocklistCustom).toEqual(['example.com'])
    expect(api.torBlocklistCheckEntry).toHaveBeenLastCalledWith('example.com')
    expect((input as HTMLInputElement).value).toBe('')

    fireEvent.change(input, { target: { value: 'example.com' } })
    await act(async () => fireEvent.click(add))
    expect(await screen.findByText('settings:torSearch.blocklistDuplicate')).toBeInTheDocument()
    expect(useTorSearchConfig.getState().blocklistCustom).toEqual(['example.com'])

    fireEvent.click(screen.getByRole('button', { name: 'settings:torSearch.blocklistRemove example.com' }))
    expect(useTorSearchConfig.getState().blocklistCustom).toEqual([])
  })

  it('updates the list through the configured proxy, and reports a failure', async () => {
    api.torBlocklistUpdate.mockResolvedValueOnce({ ...present, entries: 61000 })
    render(<Harness socksProxy=" 127.0.0.1:9150 " />)
    await act(async () =>
      fireEvent.click(screen.getByRole('button', { name: 'settings:torSearch.blocklistUpdate' }))
    )
    expect(api.torBlocklistUpdate).toHaveBeenCalledWith('127.0.0.1:9150')
    expect(toastMock.success).toHaveBeenCalledWith('settings:torSearch.blocklistUpdated 61000')
    expect(screen.getByTestId('tor-blocklist-status')).toHaveTextContent('61000')

    api.torBlocklistUpdate.mockRejectedValueOnce({ message: 'Tor SOCKS5 proxy is not running' })
    await act(async () =>
      fireEvent.click(screen.getByRole('button', { name: 'settings:torSearch.blocklistUpdate' }))
    )
    expect(toastMock.error).toHaveBeenCalledWith('Tor SOCKS5 proxy is not running')
  })

  it('the settings page shows the blocklist and the anonymity note', async () => {
    const Page = (Route as unknown as { component: React.FC }).component
    render(<Page />)
    expect(screen.getByText('settings:torSearch.blocklist')).toBeInTheDocument()
    expect(screen.getByText('settings:torSearch.privacyDesc')).toBeInTheDocument()
    await waitFor(() => expect(api.torCheckConnection).toHaveBeenCalled())
  })
})

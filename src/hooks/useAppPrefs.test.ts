import { describe, expect, it, vi, beforeEach } from 'vitest'
import { act } from '@testing-library/react'

// useLocale / useUpdateCheck wrap external plugins; the meaningful
// unit-testable surface is the behavior contract: a failed check stays
// silent, a found update becomes installable. The plugins are mocked.
vi.mock('@tauri-apps/plugin-updater', () => ({
  check: vi.fn(async () => null),
}))
vi.mock('../settings', () => ({
  loadSettings: vi.fn(async () => ({ locale: 'en' })),
  updateSettings: vi.fn(async () => {}),
}))
vi.mock('../i18n', () => ({
  setLocale: vi.fn(),
  t: (k: string) => k,
}))

import { useUpdateCheck, useLocale } from './useAppPrefs'
import { renderHook } from '@testing-library/react'

describe('useLocale', () => {
  it('applies la langue persistée au montage', async () => {
    const { setLocale } = await import('../i18n')
    const { result } = renderHook(() => useLocale())
    expect(result.current.switchLocale).toBeTypeOf('function')
    await vi.waitFor(() => expect(setLocale).toHaveBeenCalledWith('en'))
    // The locale is also exposed as React state so the <select> reflects the
    // persisted value instead of a hardcoded default.
    await vi.waitFor(() => expect(result.current.locale).toBe('en'))
  })

  it('expose la locale dans l’état React et re-render au changement (pas de setLocale seul)', async () => {
    // Regression: setLocale() mutates a module variable and triggers no
    // re-render, so switchLocale used to leave the UI in the old language
    // until an unrelated state change re-rendered the tree.
    const { setLocale } = await import('../i18n')
    const { result } = renderHook(() => useLocale())
    await vi.waitFor(() => expect(result.current.locale).toBe('en'))
    act(() => result.current.switchLocale('fr'))
    expect(result.current.locale).toBe('fr')
    expect(setLocale).toHaveBeenLastCalledWith('fr')
  })

  it('ne remplace pas un choix utilisateur par la lecture initiale des settings', async () => {
    const { loadSettings } = await import('../settings')
    const { setLocale } = await import('../i18n')
    vi.mocked(setLocale).mockClear()
    const settings = {
      volume: 100,
      shuffle: false,
      repeat: false,
      locale: 'fr' as const,
      preferredAudioLang: 'any',
    }
    let resolveSettings!: (value: typeof settings) => void
    vi.mocked(loadSettings).mockImplementation(() => new Promise((resolve) => {
      resolveSettings = resolve
    }))
    const { result } = renderHook(() => useLocale())

    act(() => result.current.switchLocale('en'))
    await act(async () => {
      resolveSettings(settings)
      await Promise.resolve()
    })

    expect(result.current.locale).toBe('en')
    expect(setLocale).not.toHaveBeenCalledWith('fr')
  })
})

describe('useUpdateCheck', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('reste silencieux sans mise à jour', async () => {
    const onError = vi.fn()
    const { result } = renderHook(() => useUpdateCheck(onError))
    await vi.waitFor(() => {
      expect(result.current.update).toBeNull()
    })
    expect(onError).not.toHaveBeenCalled()
  })

  it('ignore les appels d’installation simultanés', async () => {
    const { check } = await import('@tauri-apps/plugin-updater')
    let resolveInstall!: () => void
    const gate = new Promise<void>((resolve) => { resolveInstall = resolve })
    const downloadAndInstall = vi.fn(() => gate)
    vi.mocked(check).mockResolvedValue({ version: '1.2.3', downloadAndInstall } as never)
    const { result } = renderHook(() => useUpdateCheck(vi.fn()))
    await vi.waitFor(() => expect(result.current.update).not.toBeNull())

    let first!: Promise<void>
    let second!: Promise<void>
    act(() => {
      first = result.current.install()
      second = result.current.install()
    })
    expect(downloadAndInstall).toHaveBeenCalledTimes(1)

    await act(async () => {
      resolveInstall()
      await Promise.all([first, second])
    })
  })
})

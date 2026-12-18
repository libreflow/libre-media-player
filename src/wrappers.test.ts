import { beforeEach, describe, expect, it, vi } from 'vitest'

// The app-side wrappers (mpvCommand / fsExists / defaultApps) all funnel
// through invoke(): verify the exact IPC command names and argument shapes
// the Rust side expects.
const invokeMock = vi.hoisted(() => vi.fn(async (_cmd: string, _args?: unknown): Promise<unknown> => undefined))
vi.mock('@tauri-apps/api/core', () => ({ invoke: invokeMock }))

import { command } from './mpvCommand'
import { pathExists } from './fsExists'
import { openDefaultAppsSettings } from './defaultApps'

describe('mpvCommand wrapper', () => {
  beforeEach(() => invokeMock.mockClear())

  it('calls the whitelisted app-side mpv_command with name+args', async () => {
    await command('loadfile', ['/video.mkv'])
    expect(invokeMock).toHaveBeenCalledWith('mpv_command', {
      name: 'loadfile',
      args: ['/video.mkv'],
    })
  })

  it('defaults args to an empty array', async () => {
    await command('stop')
    expect(invokeMock).toHaveBeenCalledWith('mpv_command', { name: 'stop', args: [] })
  })

  it('propagates rejection (the Rust side rejects non-whitelisted commands)', async () => {
    invokeMock.mockRejectedValueOnce(new Error('commande mpv non autorisée : run'))
    await expect(command('run', ['calc'])).rejects.toThrow('non autorisée')
  })
})

describe('pathExists wrapper', () => {
  beforeEach(() => invokeMock.mockClear())

  it('returns the app-side answer', async () => {
    invokeMock.mockResolvedValueOnce(true)
    await expect(pathExists('C:/video.mkv')).resolves.toBe(true)
    expect(invokeMock).toHaveBeenCalledWith('path_exists', { path: 'C:/video.mkv' })
  })

  it('returns false when the IPC fails (app not ready)', async () => {
    invokeMock.mockRejectedValueOnce(new Error('ipc down'))
    await expect(pathExists('C:/x.mkv')).resolves.toBe(false)
  })
})

describe('openDefaultAppsSettings wrapper', () => {
  beforeEach(() => invokeMock.mockClear())

  it('invokes the open_default_apps_settings app command', async () => {
    await openDefaultAppsSettings()
    expect(invokeMock).toHaveBeenCalledWith('open_default_apps_settings')
  })
})

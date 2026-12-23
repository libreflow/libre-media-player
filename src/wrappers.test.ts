import { beforeEach, describe, expect, it, vi } from 'vitest'

// The app-side wrappers (mpvCommand / fsExists / defaultApps) all funnel
// through invoke(): verify the exact IPC command names and argument shapes
// the Rust side expects.
const invokeMock = vi.hoisted(() => vi.fn(async (_cmd: string, _args?: unknown): Promise<unknown> => undefined))
const listenMock = vi.hoisted(() => vi.fn(async () => () => {}))
vi.mock('@tauri-apps/api/core', () => ({ invoke: invokeMock }))
vi.mock('@tauri-apps/api/event', () => ({ listen: listenMock }))
vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: vi.fn(() => ({ label: 'main' })),
}))

import { command } from './mpvCommand'
import { pathExists } from './fsExists'
import { openDefaultAppsSettings } from './defaultApps'
import { destroy, getProperty, init, listenEvents, setProperty } from './mpvApi'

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

describe('mpvApi wrapper', () => {
  beforeEach(() => {
    invokeMock.mockClear()
    listenMock.mockClear()
  })

  it('uses validated app commands and ignores caller window labels/config', async () => {
    await init({ initialOptions: { wid: 123 } }, 'other')
    await destroy('other')
    await getProperty('sid', 'string', 'other')
    await setProperty('pause', true, 'other')

    expect(invokeMock).toHaveBeenNthCalledWith(1, 'mpv_init')
    expect(invokeMock).toHaveBeenNthCalledWith(2, 'mpv_destroy')
    expect(invokeMock).toHaveBeenNthCalledWith(3, 'mpv_get_property', {
      name: 'sid',
      format: 'string',
    })
    expect(invokeMock).toHaveBeenNthCalledWith(4, 'mpv_set_property', {
      name: 'pause',
      value: true,
    })
  })

  it('listens only on the current window event channel', async () => {
    await listenEvents(() => {}, 'other')
    expect(listenMock).toHaveBeenCalledWith('mpv-event-main', expect.any(Function))
  })
})

describe('pathExists wrapper', () => {
  beforeEach(() => invokeMock.mockClear())

  it('returns the app-side answer', async () => {
    invokeMock.mockResolvedValueOnce(true)
    await expect(pathExists('C:/video.mkv')).resolves.toBe(true)
    expect(invokeMock).toHaveBeenCalledWith('path_exists', { path: 'C:/video.mkv' })
  })

  it('propagates IPC failures instead of treating them as missing files', async () => {
    invokeMock.mockRejectedValueOnce(new Error('ipc down'))
    await expect(pathExists('C:/x.mkv')).rejects.toThrow('ipc down')
  })
})

describe('openDefaultAppsSettings wrapper', () => {
  beforeEach(() => invokeMock.mockClear())

  it('invokes the open_default_apps_settings app command', async () => {
    await openDefaultAppsSettings()
    expect(invokeMock).toHaveBeenCalledWith('open_default_apps_settings')
  })
})

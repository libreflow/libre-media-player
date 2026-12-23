import { act, renderHook } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

const setFullscreenMock = vi.hoisted(() => vi.fn())
const isFullscreenMock = vi.hoisted(() => vi.fn(async () => false))
const onResizedMock = vi.hoisted(() => vi.fn(async () => () => {}))

vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({
    setFullscreen: setFullscreenMock,
    isFullscreen: isFullscreenMock,
    onResized: onResizedMock,
  }),
}))

import { useFullscreen } from './useShortcuts'

describe('useFullscreen rapid toggles', () => {
  it('requests opposite targets and ignores superseded completions', async () => {
    const resolvers: Array<() => void> = []
    setFullscreenMock.mockImplementation(() => new Promise<void>((resolve) => {
      resolvers.push(resolve)
    }))
    const onError = vi.fn()
    const { result } = renderHook(() => useFullscreen(onError))

    act(() => {
      result.current.toggleFullscreen()
      result.current.toggleFullscreen()
    })

    expect(setFullscreenMock.mock.calls.map((call) => call[0])).toEqual([true, false])

    await act(async () => {
      resolvers[1]()
      await Promise.resolve()
    })
    await act(async () => {
      resolvers[0]()
      await Promise.resolve()
    })

    expect(result.current.isFullscreen).toBe(false)
    expect(onError).not.toHaveBeenCalled()
  })
})

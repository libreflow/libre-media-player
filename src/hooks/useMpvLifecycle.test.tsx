import { act, renderHook } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

const initMock = vi.hoisted(() => vi.fn())
const destroyMock = vi.hoisted(() => vi.fn(async () => {}))
const observeMock = vi.hoisted(() => vi.fn(async () => () => {}))

vi.mock('../mpvApi', () => ({
  init: initMock,
  destroy: destroyMock,
  observeProperties: observeMock,
}))

import { useMpvLifecycle } from './useMpvLifecycle'

describe('useMpvLifecycle cleanup', () => {
  it('destroys a native init that completes after unmount', async () => {
    let resolveInit!: (value: string) => void
    initMock.mockImplementation(() => new Promise<string>((resolve) => {
      resolveInit = resolve
    }))
    const { unmount } = renderHook(() => useMpvLifecycle({ onProperty: vi.fn() }))

    unmount()
    await act(async () => {
      resolveInit('main')
      await Promise.resolve()
    })

    expect(destroyMock).toHaveBeenCalledTimes(1)
    expect(observeMock).not.toHaveBeenCalled()
  })
})

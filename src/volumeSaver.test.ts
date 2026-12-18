import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createVolumeSaver } from './volumeSaver'

describe('createVolumeSaver', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('debounce: only the settled value is persisted once', () => {
    const persist = vi.fn()
    const saver = createVolumeSaver(persist, 600)
    saver.set(10)
    saver.set(20)
    saver.set(30)
    expect(persist).not.toHaveBeenCalled()
    vi.advanceTimersByTime(600)
    expect(persist).toHaveBeenCalledTimes(1)
    expect(persist).toHaveBeenCalledWith(30)
  })

  it('flush returns the pending value and cancels the timer', () => {
    const persist = vi.fn()
    const saver = createVolumeSaver(persist, 600)
    saver.set(42)
    expect(saver.flush()).toBe(42)
    vi.advanceTimersByTime(1000)
    expect(persist).not.toHaveBeenCalled() // flush a annulé l'écriture différée
    expect(saver.flush()).toBeNull()
  })

  it('cancel drops the pending write', () => {
    const persist = vi.fn()
    const saver = createVolumeSaver(persist, 600)
    saver.set(42)
    saver.cancel()
    vi.advanceTimersByTime(1000)
    expect(persist).not.toHaveBeenCalled()
    expect(saver.flush()).toBeNull()
  })

  it('a later set after the debounce persists normally', () => {
    const persist = vi.fn()
    const saver = createVolumeSaver(persist, 600)
    saver.set(1)
    vi.advanceTimersByTime(600)
    saver.set(2)
    vi.advanceTimersByTime(600)
    expect(persist).toHaveBeenCalledTimes(2)
    expect(persist).toHaveBeenNthCalledWith(1, 1)
    expect(persist).toHaveBeenNthCalledWith(2, 2)
  })
})

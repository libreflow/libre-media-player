import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'

// Captures the listenEvents callback so tests can simulate mpv events.
let mpvEventsCb: ((e: { event: string; reason?: string }) => void) | null = null
// Captured settings writes so tests can assert persistence.
let settingsState: Record<string, unknown> = {}
const loadSettingsMock = vi.hoisted(() => vi.fn(async () => ({})))
const updateSettingsMock = vi.hoisted(() => vi.fn(async () => {}))
beforeEach(() => {
  settingsState = {}
  // Mirror the real loadSettings contract: defaults merged with persisted
  // values, so unset keys resolve to their defaults rather than undefined.
  loadSettingsMock.mockImplementation(async () => ({
    shuffle: false,
    repeat: false,
    ...settingsState,
  }))
  updateSettingsMock.mockClear()
})
vi.mock('../settings', () => ({
  loadSettings: loadSettingsMock,
  updateSettings: updateSettingsMock,
}))
vi.mock('../mpvApi', () => ({
  listenEvents: vi.fn(async (cb: (e: { event: string; reason?: string }) => void) => {
    mpvEventsCb = cb
    return () => { mpvEventsCb = null }
  }),
  setProperty: vi.fn(async () => {}),
}))
// mpv commands now go through the app-side whitelisted wrapper.
vi.mock('../mpvCommand', () => ({
  command: vi.fn(async () => {}),
}))

import { usePlaylist } from './usePlaylist'

// Vitest prints unhandled rejections but does not fail the test for them
// in this setup, so a bare `void rejectingPromise()` would pass silently.
// This module-level listener captures every unhandled rejection in this
// file so the N5 tests can assert the counter did not grow.
//
// The listener must be attached BEFORE the first test runs (module scope,
// not inside a test body): vitest's own unhandled-rejection handler is
// installed when the first test starts and marks rejections as handled
// before a listener added inside a test would see them.
const unhandledRejections: unknown[] = []
process.on('unhandledRejection', (reason: unknown) => {
  unhandledRejections.push(reason)
})

function setup() {
  const loadFile = vi.fn(async () => {})
  const { result } = renderHook(() =>
    usePlaylist({ ready: true, loadFile, onError: vi.fn() }),
  )
  return { result, loadFile }
}

// Regression test: append() used to push every dropped/picked path onto the
// queue unconditionally. Dropping (or multi-selecting via the file dialog)
// a file that's already queued -- including the one currently playing --
// created a duplicate entry instead of being a no-op, as the user reported.
describe('usePlaylist.append -- no duplicate entries', () => {
  it('does not add a file whose path is already in the queue', async () => {
    const { result } = setup()
    await act(async () => {
      result.current.append(['/videos/a.mkv', '/videos/b.mkv'])
    })
    expect(result.current.queue.map((i) => i.path)).toEqual([
      '/videos/a.mkv', '/videos/b.mkv',
    ])

    await act(async () => {
      result.current.append(['/videos/b.mkv', '/videos/c.mkv'])
    })
    // b.mkv must not be duplicated; only c.mkv (genuinely new) is appended.
    expect(result.current.queue.map((i) => i.path)).toEqual([
      '/videos/a.mkv', '/videos/b.mkv', '/videos/c.mkv',
    ])
  })

  it('does not duplicate the file currently playing', async () => {
    const { result } = setup()
    await act(async () => {
      result.current.append(['/videos/a.mkv'])
    })
    expect(result.current.currentIndex).toBe(0)

    // Re-dropping the file that's already playing must be a pure no-op.
    await act(async () => {
      result.current.append(['/videos/a.mkv'])
    })
    expect(result.current.queue.map((i) => i.path)).toEqual(['/videos/a.mkv'])
  })

  it('dedupes duplicate paths within a single batch too', async () => {
    const { result } = setup()
    await act(async () => {
      result.current.append(['/videos/a.mkv', '/videos/a.mkv', '/videos/b.mkv'])
    })
    expect(result.current.queue.map((i) => i.path)).toEqual([
      '/videos/a.mkv', '/videos/b.mkv',
    ])
  })

  // Regression test (audit #3): append used to auto-play its first item
  // whenever the queue was EMPTY -- which also replaced a file playing
  // OUTSIDE the queue (opened via file association or the recents list,
  // which bypass it): the user's playing file was silently lost. With
  // a file already playing, dropped files must just join the queue.
  it('does not replace out-of-queue playback: append only queues the files', async () => {
    const loadFile = vi.fn(async () => {})
    const { result } = renderHook(() =>
      usePlaylist({ ready: true, loadFile, hasMedia: true, onError: vi.fn() }),
    )
    await act(async () => {
      result.current.append(['/videos/dropped.mkv'])
    })
    // The dropped file joined the queue but the current playback was
    // not hijacked -- no loadFile call, index still -1.
    expect(result.current.queue.map((i) => i.path)).toEqual(['/videos/dropped.mkv'])
    expect(loadFile).not.toHaveBeenCalled()
    expect(result.current.currentIndex).toBe(-1)
  })

  it('is a no-op (does not call loadFile again) when every path is already queued', async () => {
    const { result, loadFile } = setup()
    await act(async () => {
      result.current.append(['/videos/a.mkv'])
    })
    expect(loadFile).toHaveBeenCalledTimes(1)

    await act(async () => {
      result.current.append(['/videos/a.mkv'])
    })
    // No new item, so no second playIndex(0) -- loadFile must not be
    // called again for a batch that resolves to zero new files.
    expect(loadFile).toHaveBeenCalledTimes(1)
  })

  it('still plays the first item when the queue was empty and all-but-one are new', async () => {
    const { result, loadFile } = setup()
    await act(async () => {
      result.current.append(['/videos/a.mkv', '/videos/a.mkv'])
    })
    expect(result.current.queue.map((i) => i.path)).toEqual(['/videos/a.mkv'])
    expect(loadFile).toHaveBeenCalledTimes(1)
    expect(loadFile).toHaveBeenCalledWith('/videos/a.mkv')
  })
})

// Regression tests for queue navigation edge cases.
describe('usePlaylist navigation edge cases', () => {
  it('playPrevious wraps to the last item when repeat is on', async () => {
    const { result } = setup()
    await act(async () => {
      result.current.append(['/videos/a.mkv', '/videos/b.mkv', '/videos/c.mkv'])
    })
    expect(result.current.currentIndex).toBe(0)
    await act(async () => {
      result.current.toggleRepeat()
    })
    await act(async () => {
      result.current.playPrevious()
    })
    expect(result.current.currentIndex).toBe(2)
  })

  it('playPrevious stays at the first item when repeat is off', async () => {
    const { result } = setup()
    await act(async () => {
      result.current.append(['/videos/a.mkv', '/videos/b.mkv'])
    })
    expect(result.current.currentIndex).toBe(0)
    await act(async () => {
      result.current.playPrevious()
    })
    expect(result.current.currentIndex).toBe(0)
  })

  it('removing the playing item advances to the item that shifted into its slot', async () => {
    const { result, loadFile } = setup()
    await act(async () => {
      result.current.append(['/videos/a.mkv', '/videos/b.mkv', '/videos/c.mkv'])
    })
    expect(result.current.currentIndex).toBe(0)
    await act(async () => {
      result.current.removeAt(0)
    })
    expect(result.current.queue.map((i) => i.path)).toEqual(['/videos/b.mkv', '/videos/c.mkv'])
    expect(result.current.currentIndex).toBe(0)
    expect(loadFile).toHaveBeenCalledWith('/videos/b.mkv')
  })

  it('removing the last playing item stops playback when nothing remains', async () => {
    const stopPlayback = vi.fn()
    const loadFile = vi.fn(async () => {})
    const { result } = renderHook(() =>
      usePlaylist({ ready: true, loadFile, stopPlayback, onError: vi.fn() }),
    )
    await act(async () => {
      result.current.append(['/videos/a.mkv'])
    })
    expect(result.current.currentIndex).toBe(0)
    await act(async () => {
      result.current.removeAt(0)
    })
    expect(result.current.queue).toEqual([])
    expect(result.current.currentIndex).toBe(-1)
    expect(stopPlayback).toHaveBeenCalledTimes(1)
  })

  it('removing an item before the current one shifts the index without reloading', async () => {
    const { result, loadFile } = setup()
    await act(async () => {
      result.current.append(['/videos/a.mkv', '/videos/b.mkv', '/videos/c.mkv'])
      await Promise.resolve()
    })
    await act(async () => {
      result.current.playIndex(2)
    })
    expect(result.current.currentIndex).toBe(2)
    loadFile.mockClear()
    await act(async () => {
      result.current.removeAt(0)
    })
    expect(result.current.currentIndex).toBe(1)
    expect(loadFile).not.toHaveBeenCalled()
  })
})

// Regression test: the auto-advance listener used to subscribe to a Tauri
// event literally named 'end-file', but tauri-plugin-libmpv emits every mpv
// event under 'mpv-event-{window}' with the event type in the payload
// (listenEvents handles that shape). The old listener never fired, so EOF
// auto-advance was silently dead.
describe('usePlaylist EOF auto-advance', () => {
  it('advances to the next item on an mpv end-file event with reason eof', async () => {
    const { result, loadFile } = setup()
    await act(async () => {
      result.current.append(['/videos/a.mkv', '/videos/b.mkv'])
    })
    expect(result.current.currentIndex).toBe(0)
    loadFile.mockClear()
    await act(async () => {
      mpvEventsCb!({ event: 'end-file', reason: 'eof' })
    })
    expect(result.current.currentIndex).toBe(1)
    expect(loadFile).toHaveBeenCalledWith('/videos/b.mkv')
  })

  it('does not advance on a non-eof end-file (manual loadfile switch)', async () => {
    const { result, loadFile } = setup()
    await act(async () => {
      result.current.append(['/videos/a.mkv', '/videos/b.mkv'])
    })
    loadFile.mockClear()
    await act(async () => {
      mpvEventsCb!({ event: 'end-file', reason: 'redirect' })
    })
    expect(result.current.currentIndex).toBe(0)
    expect(loadFile).not.toHaveBeenCalled()
  })

  it('ignores mpv events that are not end-file', async () => {
    const { result, loadFile } = setup()
    await act(async () => {
      result.current.append(['/videos/a.mkv', '/videos/b.mkv'])
    })
    loadFile.mockClear()
    await act(async () => {
      mpvEventsCb!({ event: 'file-loaded' })
      mpvEventsCb!({ event: 'idle' })
    })
    expect(result.current.currentIndex).toBe(0)
    expect(loadFile).not.toHaveBeenCalled()
  })

  it('does not wrap around at the end of the queue without repeat', async () => {
    const { result } = setup()
    await act(async () => {
      result.current.append(['/videos/a.mkv', '/videos/b.mkv'])
    })
    await act(async () => {
      result.current.playIndex(1)
    })
    expect(result.current.currentIndex).toBe(1)
    await act(async () => {
      mpvEventsCb!({ event: 'end-file', reason: 'eof' })
    })
    expect(result.current.currentIndex).toBe(1)
  })

  it('wraps to the first item at the end of the queue when repeat is on', async () => {
    const { result } = setup()
    await act(async () => {
      result.current.append(['/videos/a.mkv', '/videos/b.mkv'])
    })
    await act(async () => {
      result.current.playIndex(1)
      result.current.toggleRepeat()
    })
    await act(async () => {
      mpvEventsCb!({ event: 'end-file', reason: 'eof' })
    })
    expect(result.current.currentIndex).toBe(0)
  })
})

// Regression test: shuffle/repeat used to be plain useState(false) --
// toggled state was silently lost on every app restart. They are now
// persisted via settings.json and restored on mount.
describe('usePlaylist shuffle/repeat persistence', () => {
  it('persists toggle changes through updateSettings', async () => {
    updateSettingsMock.mockClear()
    const { result } = setup()
    // Wait for the async settings restore to land before toggling, so the
    // toggle isn't racing (and overwritten by) the mount-time restore.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10))
    })
    await act(async () => {
      result.current.toggleShuffle()
    })
    expect(result.current.shuffle).toBe(true)
    expect(updateSettingsMock).toHaveBeenCalledWith({ shuffle: true })
    await act(async () => {
      result.current.toggleRepeat()
    })
    expect(result.current.repeat).toBe(true)
    expect(updateSettingsMock).toHaveBeenCalledWith({ repeat: true })
  })

  it('restores the persisted preferences on mount', async () => {
    settingsState = { shuffle: true, repeat: true }
    const { result } = setup()
    // loadSettings resolves asynchronously -- wait for the restore effect.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10))
    })
    expect(result.current.shuffle).toBe(true)
    expect(result.current.repeat).toBe(true)
  })

  it('defaults to false when nothing was persisted', async () => {
    settingsState = {}
    const { result } = setup()
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10))
    })
    expect(result.current.shuffle).toBe(false)
    expect(result.current.repeat).toBe(false)
  })

  // Regression test (audit #3): the mount restore of the persisted
  // shuffle/repeat raced an early user toggle. loadSettings reads the
  // disk asynchronously; a toggle issued before it resolved was persisted
  // by its own updateSettings, then overwritten in the UI by the STALE
  // persisted value -- the button contradicted both the user and
  // settings.json. The restore must yield once the user has toggled.
  it('a persisted-preference restore does not override an early user toggle', async () => {
    let resolveLoad: (() => void) | null = null
    loadSettingsMock.mockImplementation(async () => {
      await new Promise<void>((r) => { resolveLoad = r })
      return { shuffle: false, repeat: false }
    })
    const { result } = renderHook(() =>
      usePlaylist({ ready: true, loadFile: vi.fn(), onError: vi.fn() }),
    )

    // The user toggles shuffle while the mount restore is still pending.
    await act(async () => {
      result.current.toggleShuffle()
    })
    expect(result.current.shuffle).toBe(true)
    expect(updateSettingsMock).toHaveBeenCalledWith({ shuffle: true })

    // The (now stale) persisted value arrives: it must NOT flip the UI
    // back to off.
    await act(async () => {
      resolveLoad!()
      await new Promise((r) => setTimeout(r, 0))
    })
    expect(result.current.shuffle).toBe(true)
  })
})

// Regression (audit final B1): mpv rejects unreadable/corrupt files
// ASYNCHRONOUSLY -- loadfile resolves, then an end-file reason='error'
// arrives. Without the banner branch the failure was 100% silent (frozen
// picture, home stuck, dead path still recorded in the recents).
describe('usePlaylist end-file error surfaces a banner', () => {
  it('reports an error via onError and does NOT auto-advance', async () => {
    const loadFile = vi.fn(async () => {})
    const onError = vi.fn()
    const { result } = renderHook(() =>
      usePlaylist({ ready: true, loadFile, onError }),
    )
    await act(async () => {
      result.current.append(['/videos/a.mkv'])
    })
    expect(result.current.currentIndex).toBe(0)
    const before = loadFile.mock.calls.length

    await act(async () => {
      mpvEventsCb!({ event: 'end-file', reason: 'error' })
    })
    expect(onError).toHaveBeenCalledTimes(1)
    // Not a natural EOF: no auto-advance to another item.
    expect(loadFile.mock.calls.length).toBe(before)
    expect(result.current.currentIndex).toBe(0)
  })
})

// Regression tests for two unhandled-rejection / ghost-playback bugs:
// - playIndex used to let loadFile's rejection escape; every caller is
//   fire-and-forget (void playIndex(...)), so a corrupt queued file leaked
//   an unhandled promise rejection on every navigation attempt.
// - clear() used to empty the queue without stopping playback, leaving a
//   "ghost" video playing with hasMedia still true (home screen never came
//   back) and an index of -1 pointing at nothing.
describe('usePlaylist error handling', () => {
  it('playIndex swallows a loadFile rejection (no unhandled rejection, index not committed)', async () => {
    // The first load (append's auto-play of index 0) succeeds; the second
    // file is corrupt and its load rejects.
    let call = 0
    const loadFile = vi.fn(async () => {
      call++
      if (call === 2) throw new Error('corrupt file')
    })
    const onError = vi.fn()
    const { result } = renderHook(() =>
      usePlaylist({ ready: true, loadFile, onError }),
    )
    await act(async () => {
      result.current.append(['/videos/good.mkv', '/videos/bad.mkv'])
    })
    // The first file (good.mkv) loaded fine; the queue has 2 entries and
    // currentIndex is 0.
    expect(result.current.currentIndex).toBe(0)

    // playIndex(1) hits the corrupt file: loadFile rejects, playIndex
    // must catch it and leave currentIndex at 0 (not commit the ghost).
    await act(async () => {
      await result.current.playIndex(1)
    })
    expect(result.current.currentIndex).toBe(0)
  })

  it('playNext does not throw when the next file fails to load', async () => {
    let call = 0
    const loadFile = vi.fn(async () => {
      call++
      if (call === 2) throw new Error('corrupt file')
    })
    const { result } = renderHook(() =>
      usePlaylist({ ready: true, loadFile, onError: vi.fn() }),
    )
    await act(async () => {
      result.current.append(['/videos/a.mkv', '/videos/bad.mkv'])
    })
    // playNext is fire-and-forget internally (void playIndex); the
    // rejection must be swallowed inside playIndex, not propagate.
    await act(async () => {
      result.current.playNext()
      // Let the microtask queue drain so any unhandled rejection would
      // surface before the assertion.
      await new Promise((r) => setTimeout(r, 10))
    })
    // Index stays at 0 because the load of bad.mkv failed.
    expect(result.current.currentIndex).toBe(0)
  })

  it('clear() stops playback (no ghost video after emptying the queue)', async () => {
    const stopPlayback = vi.fn(async () => {})
    const { result } = renderHook(() =>
      usePlaylist({ ready: true, loadFile: vi.fn(async () => {}), stopPlayback, onError: vi.fn() }),
    )
    await act(async () => {
      result.current.append(['/videos/a.mkv', '/videos/b.mkv'])
    })
    expect(result.current.queue).toHaveLength(2)

    await act(async () => {
      result.current.clear()
    })
    expect(result.current.queue).toHaveLength(0)
    expect(result.current.currentIndex).toBe(-1)
    expect(stopPlayback).toHaveBeenCalledTimes(1)
  })
})

// Regression tests (audit #2, N5): clear() and removeAt() call the injected
// stopPlayback fire-and-forget (`void stopPlaybackRef.current?.()`). The
// real stopPlayback awaits mpv's command('stop'), which rejects when mpv is
// shutting down or already stopped -- and that rejection escaped as an
// unhandled promise rejection on every queue clear / last-item removal.
// Both call sites now wrap the call in Promise.resolve(...).catch(...).
// The stopPlayback prop here is a PLAIN rejecting async fn (not a vi.fn):
// vitest's mock wrapper swallows the process-level unhandledRejection
// event, while a plain async fn fires it -- the assertion is only genuine
// through a plain function.
describe('usePlaylist fire-and-forget stopPlayback swallows rejections', () => {
  it('clear() does not leak an unhandled rejection when stopPlayback rejects', async () => {
    // Plain async fn: its rejection fires the process-level
    // unhandledRejection event the counter above listens for.
    const stopPlayback = async (): Promise<void> => {
      throw new Error('mpv stop failed')
    }
    const { result } = renderHook(() =>
      usePlaylist({ ready: true, loadFile: vi.fn(async () => {}), stopPlayback, onError: vi.fn() }),
    )
    await act(async () => {
      result.current.append(['/videos/a.mkv', '/videos/b.mkv'])
    })
    expect(result.current.queue).toHaveLength(2)

    const before = unhandledRejections.length
    await act(async () => {
      result.current.clear()
    })
    // The queue is cleared synchronously; the rejection settles async.
    expect(result.current.queue).toHaveLength(0)
    expect(result.current.currentIndex).toBe(-1)
    // setTimeout(0) first: lets the rejection settle into the
    // unhandledRejection event before the longer drain.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0))
      await new Promise((r) => setTimeout(r, 10))
    })
    expect(unhandledRejections.length).toBe(before)
  })

  it('removeAt of the last playing item does not leak an unhandled rejection when stopPlayback rejects', async () => {
    const stopPlayback = async (): Promise<void> => {
      throw new Error('mpv stop failed')
    }
    const { result } = renderHook(() =>
      usePlaylist({ ready: true, loadFile: vi.fn(async () => {}), stopPlayback, onError: vi.fn() }),
    )
    await act(async () => {
      result.current.append(['/videos/a.mkv'])
    })
    expect(result.current.currentIndex).toBe(0)

    const before = unhandledRejections.length
    await act(async () => {
      result.current.removeAt(0)
    })
    expect(result.current.queue).toHaveLength(0)
    expect(result.current.currentIndex).toBe(-1)
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0))
      await new Promise((r) => setTimeout(r, 10))
    })
    expect(unhandledRejections.length).toBe(before)
  })

  // Meta-test: proves the unhandledRejection listener above actually fires
  // in this file's setup. Without it, a broken listener would make the two
  // tests above vacuously green.
  it('meta: the unhandledRejection listener fires in this file', async () => {
    const rejecting = async (): Promise<void> => {
      throw new Error('meta-probe')
    }
    const before = unhandledRejections.length
    void rejecting()
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0))
      await new Promise((r) => setTimeout(r, 10))
    })
    expect(unhandledRejections.length).toBe(before + 1)
  })
})

// Regression tests (audit #3):
// - removeAt used to update only the queue ref synchronously; indexRef was
//   left stale until the next render, so a same-tick end-file event (EOF
//   racing a removal) computed auto-advance off the removed item's index.
//   The ref sync is not directly observable, so the test drives the real
//   end-file listener right after removeAt -- before any commit -- and
//   asserts it advances from the POST-removal index.
describe('usePlaylist removeAt indexRef sync (audit #3)', () => {
  it('an end-file event in the same tick as removeAt advances from the post-removal index', async () => {
    const { result } = await setupWithQueue()
    // Queue: [a, b, c, d], playing index 2 (c). removeAt(1) and the EOF
    // event fire in the SAME synchronous tick -- before React commits and
    // the render-time ref sync repairs indexRef. playNext must read the
    // value removeAt synchronized (1) and advance to 2 (d); with the old
    // code the stale ref (2) made it advance to 3, out of bounds.
    act(() => {
      result.current.removeAt(1) // remove b, index shifts to 1 (c)
      mpvEventsCb!({ event: 'end-file', reason: 'eof' })
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10))
    })
    expect(result.current.currentIndex).toBe(2)
    expect(result.current.queue[result.current.currentIndex]?.name).toBe('d.mkv')
  })

  async function setupWithQueue() {
    const loadFile = vi.fn(async () => {})
    const { result } = renderHook(() =>
      usePlaylist({ ready: true, loadFile, onError: vi.fn() }),
    )
    await act(async () => {
      result.current.append(['/v/a.mkv', '/v/b.mkv', '/v/c.mkv', '/v/d.mkv'])
    })
    // append on an empty queue starts playing index 0; jump to index 2.
    await act(async () => {
      await result.current.playIndex(2)
    })
    return { result, loadFile }
  }
})

// Regression test (audit #3): toggleShuffle/toggleRepeat used to run
// updateSettings INSIDE the state updater function. React may invoke an
// updater twice (StrictMode double-invoke), persisting twice per toggle.
// The fixed version computes the value outside the updater and persists
// exactly once per call.
describe('usePlaylist toggle persistence side effects (audit #3)', () => {
  it('persists exactly once per toggle even when React double-invokes updaters', async () => {
    updateSettingsMock.mockClear()
    settingsState = { shuffle: true }
    const loadFile = vi.fn(async () => {})
    const { result } = renderHook(() =>
      usePlaylist({ ready: true, loadFile, onError: vi.fn() }),
    )
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10))
    })
    updateSettingsMock.mockClear()
    await act(async () => {
      result.current.toggleShuffle() // true -> false
    })
    expect(result.current.shuffle).toBe(false)
    // Exactly one persistence call per user toggle, not one per updater
    // invocation: the side effect must live outside the updater.
    expect(updateSettingsMock).toHaveBeenCalledTimes(1)
    expect(updateSettingsMock).toHaveBeenCalledWith({ shuffle: false })
  })
})

describe('usePlaylist rapid preference toggles', () => {
  it('applies both toggles in the same tick instead of losing the second one', async () => {
    const { result } = setup()
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10))
    })
    updateSettingsMock.mockClear()

    await act(async () => {
      result.current.toggleShuffle()
      result.current.toggleShuffle()
      result.current.toggleRepeat()
      result.current.toggleRepeat()
    })

    expect(result.current.shuffle).toBe(false)
    expect(result.current.repeat).toBe(false)
    expect(updateSettingsMock.mock.calls).toEqual([
      [{ shuffle: true }],
      [{ shuffle: false }],
      [{ repeat: true }],
      [{ repeat: false }],
    ])
  })
})

describe('usePlaylist removal during an active load', () => {
  it('cancels and stops the removed load before restoring a remaining item', async () => {
    const loadFile = vi.fn(async () => {})
    const cancelLoad = vi.fn()
    const stopPlayback = vi.fn(async () => {})
    const loadingPathRef = { current: '/videos/b.mkv' }
    const { result } = renderHook(() => usePlaylist({
      ready: true,
      loadFile,
      cancelLoad,
      loadingPathRef,
      stopPlayback,
      onError: vi.fn(),
    }))
    await act(async () => {
      result.current.append(['/videos/a.mkv', '/videos/b.mkv', '/videos/c.mkv'])
    })
    expect(result.current.currentIndex).toBe(0)
    loadFile.mockClear()

    await act(async () => {
      result.current.removeAt(1)
      await new Promise((r) => setTimeout(r, 0))
    })

    expect(cancelLoad).toHaveBeenCalledWith('/videos/b.mkv')
    expect(stopPlayback).toHaveBeenCalledTimes(1)
    expect(loadFile).toHaveBeenCalledWith('/videos/a.mkv')
    expect(result.current.queue.map((item) => item.path)).toEqual([
      '/videos/a.mkv', '/videos/c.mkv',
    ])
    expect(result.current.currentIndex).toBe(0)
  })
})

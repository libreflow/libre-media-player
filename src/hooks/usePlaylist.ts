import { useCallback, useEffect, useRef, useState } from 'react'
import { listenEvents, setProperty, type MpvEvent } from '../mpvApi'

import { loadSettings, updateSettings } from '../settings'
import { basename } from '../utils'
import { userFacingMessage } from '../errors'
import { t } from '../i18n'
import { describeEndFileError } from '../mpvErrors'

export interface PlaylistItem {
  path: string
  name: string
}

// Playback queue. Files are appended (multi-file drag-drop, file dialog),
// navigated with next/previous (buttons, `n`/`p` keys), and playback
// auto-advances when mpv reports the current file ended (EOF).
//
// `loadFile` must be the player's single-file loader: it resets resume
// tracking and reads back the real pause state, so reusing it for
// navigation keeps all of that behavior consistent.
export function usePlaylist(opts: {
  ready: boolean
  loadFile: (path: string) => Promise<void>
  // Stops playback entirely (used when the currently-playing item is
  // removed and nothing else remains to advance to).
  stopPlayback?: () => void | Promise<void>
  // True while the player is loading a file: an end-file event landing during
  // a load switch comes from the outgoing file, not a natural EOF, and must
  // not trigger an auto-advance that would race the load in flight.
  loadInFlightRef?: { current: boolean }
  cancelLoad?: (path: string) => void
  loadingPathRef?: { current: string | null }
  // Whether mpv currently holds a file (out-of-queue playback -- a file
  // opened via file association or the recents list bypasses the queue).
  // append() must NOT auto-play (and abruptly replace that playback) when
  // something already plays outside the queue: the dropped files just join
  // the queue behind it.
  hasMedia?: boolean
  onError: (msg: string) => void
}) {
  const [queue, setQueue] = useState<PlaylistItem[]>([])
  const [currentIndex, setCurrentIndex] = useState(-1)
  const [panelOpen, setPanelOpen] = useState(false)
  const [shuffle, setShuffleState] = useState(false)
  const [repeat, setRepeatState] = useState(false)
  // Restore the persisted shuffle/repeat preferences once on mount. Like
  // every other settings-backed value (volume), they
  // used to be plain useState(false) and silently reset on every restart.
  // The restore yields to an early user toggle (racing the async disk
  // read): without the touched refs, toggling shuffle before loadSettings
  // landed applied the user's toggle, persisted it, and then had the
  // stale persisted value overwrite the UI state -- contradicting both
  // the user and settings.json until the next toggle.
  const shuffleTouchedRef = useRef(false)
  const repeatTouchedRef = useRef(false)
  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const settings = await loadSettings()
        if (cancelled) return
        if (!shuffleTouchedRef.current) setShuffleState(settings.shuffle)
        if (!repeatTouchedRef.current) setRepeatState(settings.repeat)
      } catch {
        // best-effort; defaults (false) apply
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])

  // Refs mirroring state so the once-attached end-file listener sees fresh
  // values without re-subscribing on every queue change. The mirrors are
  // written in the single effect below, NOT during render (React 19 rule:
  // never write ref.current in the render body).
  const queueRef = useRef<PlaylistItem[]>([])
  const indexRef = useRef(-1)
  const shuffleRef = useRef(false)
  const repeatRef = useRef(false)

  // loadFile is stable (memoized with [resume] in usePlayer), but mirroring
  // it in a ref keeps playIndex itself identity-stable so the end-file
  // listener below never re-subscribes.
  const loadFileRef = useRef(opts.loadFile)

  const playIndex = useCallback(
    async (index: number) => {
      const item = queueRef.current[index]
      if (!item) return
      // Only commit the index once the file actually loads -- a corrupt
      // file used to leave the queue pointing at an unplayable "ghost"
      // item, breaking prev/next navigation and EOF auto-advance.
      try {
        await loadFileRef.current(item.path)
      } catch {
        // loadFileInner already surfaced the error via player.error
        // (setError + re-throw). Swallow the rejection here: every caller
        // of playIndex is fire-and-forget (void playIndex(...) in
        // playNext/playPrevious/removeAt/append, onPlay in the panel), so
        // without this catch a corrupt queued file leaks an unhandled
        // promise rejection on every navigation attempt.
        return
      }
      if (queueRef.current[index] === item) setCurrentIndex(index)
    },
    [],
  )

  // mpv playback state mirror (render-synced like the refs above): lets
  // append's auto-play guard see whether a file plays OUTSIDE the queue
  // (file association / recents bypass it) without the hook knowing the
  // player itself.
  const playingRef = useRef(!!opts.hasMedia)

  // Append files to the queue. When the queue was empty AND nothing is
  // playing, the first file is played immediately (standard player
  // behavior). A file playing outside the queue (opened via file
  // association or the recents list) must keep playing: dropping files
  // used to trigger the auto-play and abruptly REPLACE that playback --
  // the user's open was lost with no way back through prev/next.
  //
  // Paths already present in the queue (including the currently-playing
  // one) are skipped: dropping/multi-picking a file that's already queued
  // must be a no-op, not a duplicate entry. Also dedupes within the
  // incoming batch itself (e.g. the same file dropped twice at once).
  const append = useCallback(
    (paths: string[]) => {
      if (paths.length === 0) return
      const existing = new Set(queueRef.current.map((i) => i.path))
      const newPaths: string[] = []
      for (const p of paths) {
        if (existing.has(p)) continue
        existing.add(p)
        newPaths.push(p)
      }
      if (newPaths.length === 0) return
      const items = newPaths.map((p) => ({ path: p, name: basename(p) }))
      const wasEmpty = queueRef.current.length === 0
      queueRef.current = [...queueRef.current, ...items]
      setQueue(queueRef.current)
      if (wasEmpty && !playingRef.current) void playIndex(0)
    },
    [playIndex],
  )

  const playNext = useCallback(() => {
    // currentIndex -1 means the playing item was removed from the queue:
    // "next" would compute index 0 and jump to an arbitrary file, so stay
    // put until the user picks something explicit.
    if (indexRef.current === -1) return
    const len = queueRef.current.length
    if (len === 0) return
    if (shuffleRef.current && len > 1) {
      // Pick a random index other than the current one.
      let next = indexRef.current
      while (next === indexRef.current) {
        next = Math.floor(Math.random() * len)
      }
      void playIndex(next)
      return
    }
    const next = indexRef.current + 1
    if (next < len) void playIndex(next)
    else if (repeatRef.current) void playIndex(0)
  }, [playIndex])

  const playPrevious = useCallback(() => {
    if (indexRef.current === -1) return
    if (indexRef.current > 0) {
      void playIndex(indexRef.current - 1)
    } else if (repeatRef.current && queueRef.current.length > 0) {
      // Mirror playNext's repeat behavior: wrapping back from the first
      // item jumps to the last one instead of being a dead end.
      void playIndex(queueRef.current.length - 1)
    }
  }, [playIndex])

  const stopPlaybackRef = useRef(opts.stopPlayback)
  const cancelLoadRef = useRef(opts.cancelLoad)
  const loadingPathRef = useRef(opts.loadingPathRef)
  // Single state->ref sync point, run after every commit. removeAt/clear
  // additionally write queueRef/indexRef synchronously at mutation time so
  // same-tick readers (the end-file listener) see the new queue before the
  // next render commits.
  useEffect(() => {
    queueRef.current = queue
    indexRef.current = currentIndex
    shuffleRef.current = shuffle
    repeatRef.current = repeat
    loadFileRef.current = opts.loadFile
    playingRef.current = !!opts.hasMedia
    stopPlaybackRef.current = opts.stopPlayback
    cancelLoadRef.current = opts.cancelLoad
    loadingPathRef.current = opts.loadingPathRef
  })
  const removeAt = useCallback((index: number) => {
    const current = indexRef.current
    const removed = queueRef.current[index]
    const removesLoadingItem = removed != null && loadingPathRef.current?.current === removed.path
    if (removed) cancelLoadRef.current?.(removed.path)
    const next = queueRef.current.filter((_, i) => i !== index)
    // Mirror the queue ref synchronously AND the index ref: the end-file
    // listener (and any other callback-driven flow) reads indexRef in the
    // same tick as this mutation, before React commits and the render-time
    // ref sync runs. A stale index there computed auto-advance off the
    // removed item's position.
    queueRef.current = next
    setQueue(next)

    if (removesLoadingItem) {
      // The native load may already be in flight. Cancel its token, stop it
      // in the player chain, then restore the nearest remaining item instead
      // of allowing the removed file to finish initialization.
      indexRef.current = -1
      setCurrentIndex(-1)
      const fallbackIndex = current >= 0
        ? Math.max(0, current - (index < current ? 1 : 0))
        : Math.min(index, next.length - 1)
      void Promise.resolve(stopPlaybackRef.current?.())
        .then(() => {
          if (fallbackIndex >= 0 && fallbackIndex < next.length) void playIndex(fallbackIndex)
        })
        .catch(() => {})
      return
    }

    if (current === -1) return
    if (index < current) {
      indexRef.current = current - 1
      setCurrentIndex(current - 1)
      return
    }
    if (index !== current) return
    // Removing the playing item advances to the item that just shifted into
    // its slot (VLC behavior). Previously this left the index at -1 while
    // the file kept playing -- a "ghost" entry with disabled prev/next.
    if (index < next.length) {
      indexRef.current = index
      void playIndex(index)
    } else {
      indexRef.current = -1
      setCurrentIndex(-1)
      // stopPlayback awaits command('stop') which can reject (mpv shutting
      // down, already stopped) -- catch so this fire-and-forget call never
      // leaks an unhandled rejection. Promise.resolve wraps the optional
      // call so a sync-void stopPlayback still gets a uniform .catch.
      void Promise.resolve(stopPlaybackRef.current?.()).catch(() => {})
    }
  }, [playIndex])

  // Clearing the queue also stops playback (VLC behavior): without
  // stopPlayback the video kept playing with an empty queue -- a "ghost"
  // playback with hasMedia still true, so the home screen never reappeared.
  const clear = useCallback(() => {
    queueRef.current = []
    indexRef.current = -1
    setQueue([])
    setCurrentIndex(-1)
    // Same as removeAt: stopPlayback's command('stop') can reject -- catch.
    void Promise.resolve(stopPlaybackRef.current?.()).catch(() => {})
  }, [])

  // Auto-advance when the current file reaches EOF. The plugin emits every
  // mpv event under the single Tauri event name 'mpv-event-{window}' with the
  // event type in the payload (listenEvents handles the name/payload shape),
  // so the OLD listener on a bare 'end-file' Tauri event name NEVER fired --
  // auto-advance was silently dead. Only advance on a natural end (reason
  // 'eof'), not on an error or a manual loadfile switch (those set reason
  // 'redirect'/'stop' and are user-driven anyway).
  useEffect(() => {
    if (!opts.ready) return
    let cancelled = false
    // Detached via the promise, not a `let` the async closure reassigns:
    // an unmount racing the not-yet-attached listener used to leak it
    // forever (the cleanup saw `unlisten` still undefined).
    const unlistenPromise = listenEvents((mpvEvent: MpvEvent) => {
          if (mpvEvent.event !== 'end-file') return
          // A load switch's end-file comes from the OUTGOING file, not a
          // natural end -- never advance nor surface it.
          if (opts.loadInFlightRef?.current) return
          if (mpvEvent.reason === 'eof') playNext()
          // mpv rejects unreadable/corrupt files ASYNCHRONOUSLY (loadfile
          // resolves fine): without this branch the failure was 100% silent
          // -- frozen screen or home stuck, no banner. Do NOT auto-advance
          // on error: the natural-EOL path is the user's queue decision.
          else if (mpvEvent.reason === 'error') opts.onError(describeEndFileError())
    }).catch((e) => {
      if (!cancelled) opts.onError(userFacingMessage(t('errPlaylistBad'), e).message)
    })
    return () => {
      cancelled = true
      // The catch handler resolves the chain to void on a failed attach:
      // optional-call keeps both constituents valid.
      void unlistenPromise.then((unlisten) => { unlisten?.() }, () => {})
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- intentional: playNext reads refs and is stable
  }, [opts.ready, playNext])

  // Keep mpv's keep-open consistent with playback position in the queue:
  // auto-advance handles EOF when there IS a next item, so keep-open must
  // not hold the last frame; otherwise hold it. Keyed on "has a next" rather
  // than queue length: a 2-file queue playing the second (last) item would
  // otherwise hit EOF with keep-open='no' and show a black window instead
  // of the frozen final frame.
  // With repeat ON, the end of the last item wraps to the first (playNext),
  // so it counts as "has a next" too: keep-open='always' would freeze the
  // final frame, mpv would never emit the eof end-file event, and the
  // queue would silently stop instead of looping. Shuffle is handled the
  // same way: with >1 item, playNext always picks another one.
  useEffect(() => {
    if (!opts.ready) return
    const hasNext =
      currentIndex >= 0 &&
      (currentIndex < queue.length - 1 ||
        (repeat && queue.length > 0) ||
        (shuffle && queue.length > 1))
    // Fire-and-forget, but swallow rejections (mpv shutting down mid-update
    // would otherwise raise an unhandled rejection).
    void setProperty('keep-open', hasNext ? 'no' : 'always').catch(() => {})
    // eslint-disable-next-line react-hooks/exhaustive-deps -- intentional: queue position only
  }, [opts.ready, queue.length, currentIndex, repeat, shuffle])

  // Compute the next value OUTSIDE the state updater: React may invoke an
  // updater twice (StrictMode double-invoke in dev), and an updateSettings
  // call inside it would persist twice. Reading the ref (synced every
  // render) for the current value keeps the toggle correct even when two
  // toggles land before the next commit.
  const toggleShuffle = useCallback(() => {
    const next = !shuffleRef.current
    shuffleRef.current = next
    shuffleTouchedRef.current = true
    setShuffleState(next)
    void updateSettings({ shuffle: next }).catch(() => {})
  }, [])
  const toggleRepeat = useCallback(() => {
    const next = !repeatRef.current
    repeatRef.current = next
    repeatTouchedRef.current = true
    setRepeatState(next)
    void updateSettings({ repeat: next }).catch(() => {})
  }, [])

  return {
    queue,
    currentIndex,
    panelOpen,
    setPanelOpen,
    shuffle,
    repeat,
    toggleShuffle,
    toggleRepeat,
    append,
    playIndex,
    playNext,
    playPrevious,
    removeAt,
    clear,
  }
}

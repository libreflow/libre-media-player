import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  setProperty,
  getProperty,
  listenEvents,
} from '../mpvApi'

import { useMpvLifecycle, type MpvPropertyEvent } from './useMpvLifecycle'

// mpv commands go through the app-side whitelisted `mpv_command` (the raw
// plugin command IPC is denied to the webview -- see capabilities + lib.rs).
import { command } from '../mpvCommand'
import { loadSettings, updateSettings } from '../settings'
import { describeEndFileError, describeLoadError } from '../mpvErrors'

import { MpvLoadCancelledError, isLoadCancelledError } from '../loadErrors'
import { screenshotPath } from '../screenshot'
// Arbitrary-path existence probe, done app-side (path_exists): the webview
// no longer holds the fs exists permission on "**".
import { pathExists } from '../fsExists'
import { useResumePosition } from './useResumePosition'
import { nextPlaybackSpeed } from '../utils'
import { createVolumeSaver } from '../volumeSaver'

class MpvLoadEndedError extends Error {}

type LoadToken = { path: string; error: MpvLoadEndedError | null; cancelled: boolean }

function loadErrorMessage(error: unknown): string {
  return error instanceof MpvLoadEndedError ? error.message : describeLoadError(error)
}

function throwIfLoadInterrupted(token: LoadToken): void {
  if (token.error) throw token.error
  if (token.cancelled) throw new MpvLoadCancelledError()
}

export interface PlayerState {
  ready: boolean
  error: string | null
  filename: string | null
  paused: boolean
  /** Optimistic mirror of mpv's pause (flip is immediate; the React state
   * only follows the property observer). Read at interaction time when the
   * CURRENT value matters more than the last committed render. */
  pausedRef: React.MutableRefObject<boolean>
  timePos: number | null
  duration: number | null
  volume: number
}

export function usePlayer(
  // loadGeneration identifies the mpv load that produced this callback
  // (incremented per loadfile and per stop) -- see loadGenerationRef below.
  onFileLoaded?: (path: string, loadGeneration: number) => void,
  onLoadError?: (path: string) => void,
): PlayerState & {
  loadFile: (path: string) => Promise<void>
  cancelLoad: (path: string) => void
  loadingPathRef: React.MutableRefObject<string | null>
  loadInFlightRef: React.MutableRefObject<boolean>
  seekingRef: React.MutableRefObject<boolean>
  readyRef: React.MutableRefObject<boolean>
  whenReady: () => Promise<void>
  setTimePos: (t: number) => void
  resyncTimePos: () => Promise<void>
  togglePause: () => void
  setVolume: (v: number) => void
  // mpv's audio-delay property (seconds, negative = audio earlier). Kept in
  // state so the UI can display the current compensation.
  adjustAudioDelay: (delta: number) => void
  audioDelay: number
  // mpv's sub-delay property (seconds). Positive delays subtitles.
  adjustSubDelay: (delta: number) => void
  subDelay: number
  // mpv's playback speed property (1 = normal). Speed is a per-file
  // diagnostic like A/V delay, NOT a preference: mpv resets it on
  // loadfile and so does the mirrored React state.
  adjustSpeed: (delta: number) => number
  speed: number
  // Captures the displayed frame (subtitles included) to a PNG next to
  // the video (roadmap #60). Returns the destination path so the caller
  // can show a confirmation OSD.
  takeScreenshot: () => Promise<string>
  // Stops playback and clears the current file, returning the player to
  // its empty state.
  stopPlayback: () => Promise<void>
  // Re-runs mpv init after a failure (clears the rejected init promise).
  // Exposed so the UI can offer a "Réessayer" button on the error banner.
  retryInit: () => void
  // Clears the player error banner without re-running init -- for a
  // transient load failure (e.g. one corrupt file) the player is still
  // fully usable, and the banner used to be un-dismissable until the next
  // successful load.
  clearError: () => void
} {
  const [filename, setFilename] = useState<string | null>(null)
  const [paused, setPaused] = useState(true)
  const [timePos, setTimePos] = useState<number | null>(null)
  const nativeTimePosRef = useRef<number | null>(null)
  const [duration, setDuration] = useState<number | null>(null)
  const [volume, setVolumeState] = useState(100)
  const [audioDelay, setAudioDelayState] = useState(0)
  const [subDelay, setSubDelayState] = useState(0)
  const [speed, setSpeedState] = useState(1)
  const speedRef = useRef(1)
  const speedOperationRef = useRef(0)
  const seekingRef = useRef(false)
  const pausedRef = useRef(true)
  // Full path of the currently loaded file, as passed to loadFile -- NOT
  // the same as `filename` (mpv's observed 'filename' property is just the
  // basename, which is ambiguous as a resume-map key across directories).
  const currentPathRef = useRef<string | null>(null)
  // Generation counter incremented on every mpv load transition (successful
  // loadfile, stop). Passed to onFileLoaded so consumers (useSubtitles) can
  // tell "same file, still the same load" (don't re-add the sidecar) from
  // "same path reloaded" (mpv discarded sub-add tracks; the sidecar must be
  // re-added -- repeat loop, stop then reopen from recents).
  const loadGenerationRef = useRef(0)
  const loadEpochRef = useRef(0)
  const activeLoadRef = useRef<LoadToken | null>(null)
  const loadTokensRef = useRef(new Set<LoadToken>())
  const loadingPathRef = useRef<string | null>(null)

  // Debounced volume persistence (module-pure saver, see volumeSaver.ts) --
  // lazy-init ref (the one ref write allowed during render).
  const volumeSaverRef = useRef<ReturnType<typeof createVolumeSaver> | null>(null)
  if (volumeSaverRef.current == null) {
    volumeSaverRef.current = createVolumeSaver((v) => void updateSettings({ volume: v }))
  }

  // Reads the current audio/sub track selection from mpv into the resume
  // tracking state. Reading per-save (rather than in the property observer)
  // avoids a stale sid/aid when the user switches tracks right before
  // pausing or closing. trackSelection is reached through a ref because
  // it lives on the resume object which is created just below.
  const trackSelectionRef = useRef<(sel: { sid: string | null; aid: string | null }) => void>(() => {})
  const captureTrackSelection = useCallback(async () => {
    // Flush a pending debounced volume save: this callback runs before
    // every resume checkpoint, including the AWAITED one on window close --
    // without this, a volume changed within the 600ms debounce window was
    // lost when quitting right after adjusting it.
    // Flush a pending debounced volume save synchronously.
    const pendingVolume = volumeSaverRef.current?.flush() ?? null
    if (pendingVolume != null) await updateSettings({ volume: pendingVolume })
    try {
      const [sid, aid] = await Promise.all([
        getProperty('sid', 'string'),
        getProperty('aid', 'string'),
      ])
      trackSelectionRef.current({ sid, aid })
    } catch {
      // Track selection is optional enrichment for resume; ignore failures.
    }
  }, [])

  // mpv native lifecycle (init/observe/ready/error/retry/destroy) vit dans
  // son propre hook -- usePlayer n'orchestre plus que la lecture.
  const onPropertyRef = useRef<(event: MpvPropertyEvent) => void>(() => {})
  const onReadyRef = useRef<() => void>(() => {})
  const lifecycle = useMpvLifecycle({
    onProperty: useCallback((event: MpvPropertyEvent) => onPropertyRef.current(event), []),
    onReady: useCallback(() => onReadyRef.current(), []),
  })
  const { ready, error, setError, retryInit, clearError, whenReady, readyRef } = lifecycle

  const resume = useResumePosition(ready, captureTrackSelection)
  // Keep the latest onFileLoaded callback reachable from the stable
  // loadFile without re-creating loadFile (and the listeners that depend
  // on its identity) on every render.
  const onFileLoadedRef = useRef(onFileLoaded)
  const onLoadErrorRef = useRef(onLoadError)
  // React 19 rule (react.dev): never write ref.current during render --
  // sync the latest callback/trackSelection in an effect instead. They
  // only need to be current at the moment the callbacks actually run.
  useEffect(() => {
    trackSelectionRef.current = resume.trackSelection
    onFileLoadedRef.current = onFileLoaded
    onLoadErrorRef.current = onLoadError
  }, [resume.trackSelection, onFileLoaded, onLoadError])

  // mpv property observer -> React state + resume tracking, passed to the
  // lifecycle through onPropertyRef (declared before the lifecycle call).
  const onMpvProperty = useCallback((event: MpvPropertyEvent) => {
    switch (event.name) {
      case 'pause':
        pausedRef.current = event.data
        setPaused(event.data)
        // Checkpoint immediately on pause -- the user stopping to step away
        // is exactly the moment a resume point matters most.
        if (event.data) void resume.checkpoint()
        break
      case 'time-pos':
        // Skip the transition window: the OLD file keeps emitting until the
        // new one starts, and after onFileChangeIncoming the tracked path
        // already points at the NEW file -- a tick landing in that gap saved
        // A's position under B's key (see loadFileInner's comments).
        if (loadInFlightRef.current) break
        nativeTimePosRef.current = event.data
        resume.track({ timePos: event.data })
        if (!seekingRef.current) setTimePos(event.data)
        break
      case 'duration':
        resume.track({ duration: event.data })
        setDuration(event.data)
        break
      case 'filename':
        setFilename(event.data)
        break
      case 'volume':
        setVolumeState(event.data)
        break
      case 'speed':
        speedRef.current = event.data
        setSpeedState(event.data)
        break
    }
  }, [resume])

  // Restore the persisted volume once the player is up (mpv's own default is
  // 100 and would otherwise override the saved value).
  const restoreVolume = useCallback(async () => {
    try {
      const { volume: saved } = await loadSettings()
      await setProperty('volume', saved)
      setVolumeState(saved)
    } catch {
      // best-effort; default volume (100) stays
    }
  }, [])

  useEffect(() => {
    onPropertyRef.current = onMpvProperty
    onReadyRef.current = () => void restoreVolume()
  }, [onMpvProperty, restoreVolume])

  const resyncTimePos = useCallback(async () => {
    try {
      const actual = await getProperty('time-pos', 'double')
      if (actual != null) {
        nativeTimePosRef.current = actual
        resume.track({ timePos: actual })
        if (!seekingRef.current) setTimePos(actual)
        return
      }
    } catch {
      // Fall back to the last observed native position below.
    }
    const actual = nativeTimePosRef.current
    if (!seekingRef.current) setTimePos(actual)
  }, [resume])

  // The control bar used to reserve a bottom video margin via
  // setVideoMarginRatio so the picture never sat under it -- but that
  // visibly SHRANK the video (black bars appearing at the sides/bottom in
  // fullscreen) every time the controls showed or hid. The controls are
  // now a true overlay: the video keeps its full size at all times and
  // the bar simply floats above it with a gradient fade. Nothing to sync
  // anymore.

  // Cancel a pending debounced volume save on unmount. A real quit flushes
  // the pending value through the close checkpoint (captureTrackSelection
  // flushes it before persisting resume state); this cleanup only guards
  // dev StrictMode remounts, where dropping the save is harmless (the next
  // mount re-reads the persisted settings).
  useEffect(() => () => volumeSaverRef.current?.cancel(), [])

  // Post-load enrichment after a SUCCESSFUL loadfile: read back the real
  // pause state, apply the resume position and the remembered track
  // selection. Best-effort by design -- the file IS loading, so a failure
  // here (mpv busy on getProperty, resume store hiccup) must NOT bubble to
  // loadFileInner's outer catch and show "Impossible de lire ce fichier"
  // while the video actually plays.
  const finalizeLoad = useCallback(async (path: string, token: LoadToken) => {
    // mpv starts playback automatically on loadfile; read the REAL state
    // back instead of assuming one, since observeProperties only fires on
    // CHANGE and never emits if our guess already matched reality.
    try {
      const actuallyPaused = await getProperty('pause', 'flag')
      if (token.error || token.cancelled) return
      pausedRef.current = actuallyPaused ?? false
      setPaused(actuallyPaused ?? false)
    } catch {
      if (token.error || token.cancelled) return
      // keep the current mirror
    }
    // Resume where we left off, if we have a remembered position for
    // THIS exact path (not just "some" file -- see getResumePosition's
    // own threshold logic for "too close to start"/"already finished").
    // Best-effort with a short retry: mpv executes loadfile asynchronously
    // and a seek issued before the file is fully up can be rejected with
    // "error running command" -- the file itself loads and plays fine, so
    // this must NOT fail the whole load.
    try {
      const resumeAt = await resume.resumeAt(path)
      if (token.error || token.cancelled) return
      if (resumeAt != null && currentPathRef.current === path) {
        const seekResume = async (attempts: number): Promise<boolean> => {
          if (token.error || token.cancelled) return false
          try {
            await command('seek', [resumeAt, 'absolute'])
            return !token.error && !token.cancelled
          } catch {
            if (!token.error && !token.cancelled && attempts > 0 && currentPathRef.current === path) {
              await new Promise((r) => setTimeout(r, 100))
              return seekResume(attempts - 1)
            }
            return false
          }
        }
        if (await seekResume(5) && !token.error && !token.cancelled) {
          nativeTimePosRef.current = resumeAt
          resume.track({ timePos: resumeAt })
          setTimePos(resumeAt)
        }
      }
    } catch {
      if (token.error || token.cancelled) return
      // no resume applied; playback starts from 0
    }
    // Restore the remembered audio/sub track selection, if any. Track ids
    // refer to THIS file's track-list (ids are per-file in mpv), so a bad
    // id (file changed since) is rejected by mpv and ignored here.
    try {
      const tracks = await resume.resumeTracks(path)
      if (token.error || token.cancelled) return
      if (tracks && currentPathRef.current === path) {
        if (tracks.sid != null) {
          await setProperty('sid', tracks.sid)
          if (token.error || token.cancelled) return
        }
        if (tracks.aid != null) {
          await setProperty('aid', tracks.aid)
          if (token.error || token.cancelled) return
        }
      }
    } catch {
      if (token.error || token.cancelled) return
      // best-effort; defaults apply
    }
    if (token.error || token.cancelled) return
    onFileLoadedRef.current?.(path, loadGenerationRef.current)
  }, [resume])

  const loadFileInner = useCallback(async (path: string, token: LoadToken) => {
    setError(null)
    // Grab the outgoing file's resume state synchronously, BEFORE loadfile:
    // the old file keeps emitting time-pos/pause events for as long as the
    // switch takes, and tracking must still point at it until the new file
    // actually starts. The actual tracking reset happens after loadfile
    // succeeds -- resetting earlier let the old file's positions be saved
    // under the new file's key (see the checkpoint in the observer).
    await resume.onFileChangeOutgoing()
    throwIfLoadInterrupted(token)
    const previousPath = currentPathRef.current
    currentPathRef.current = path
    try {
      await command('loadfile', [path])
    } catch (e) {
      // Restore the previous file's tracking on failure so the seek/resume
      // logic doesn't point at a file that never actually loaded.
      currentPathRef.current = previousPath
      throw e
    }
    throwIfLoadInterrupted(token)
    loadGenerationRef.current += 1
    // The new file owns the tracking from here on.
    resume.onFileChangeIncoming(path)
    // Observed properties only fire on CHANGE -- without this reset the
    // seek bar kept showing the previous file's duration/position until
    // the new file's first events landed.
    setDuration(null)
    setTimePos(null)
    nativeTimePosRef.current = null
    // A/V and subtitle delay compensation are per-file diagnostics, not a
    // preference: mpv resets them on loadfile, so mirroring that reset in
    // React state keeps the UI honest (roadmap #55/#59). Playback speed
    // is reset the same way (mpv restores speed=1 on loadfile).
    setAudioDelayState(0)
    setSubDelayState(0)
    speedOperationRef.current += 1
    speedRef.current = 1
    setSpeedState(1)
    // Post-load enrichment (pause read-back, resume seek, track restore)
    // is best-effort inside finalizeLoad -- see its comment.
    await finalizeLoad(path, token)
    throwIfLoadInterrupted(token)
  }, [resume, finalizeLoad, setError])

  // Serializes loadFile calls: two concurrent loadfile commands against the
  // same mpv instance (e.g. a double-clicked file arriving while an EOF
  // auto-advance is still loading) crash the native player. Every load
  // chains behind the previous one; a failed load still lets the next run.
  const loadChainRef = useRef<Promise<void>>(Promise.resolve())
  const loadInFlightRef = useRef(false)

  const cancelLoad = useCallback((path: string) => {
    // Tokens are registered at call time, so this also cancels queued loads
    // which have not reached the native loadfile command yet.
    for (const token of loadTokensRef.current) {
      if (token.path === path) token.cancelled = true
    }
  }, [])

  const loadFile = useCallback((path: string) => {
    const token: LoadToken = { path, error: null, cancelled: false }
    loadTokensRef.current.add(token)
    const requestEpoch = loadEpochRef.current
    const run = loadChainRef.current.then(async () => {
      try {
        if (token.cancelled || requestEpoch !== loadEpochRef.current) {
          throw new MpvLoadCancelledError()
        }
        activeLoadRef.current = token
        loadingPathRef.current = path
        loadInFlightRef.current = true
        await loadFileInner(path, token)
        throwIfLoadInterrupted(token)
      } catch (e) {
        if (!isLoadCancelledError(e)) setError(loadErrorMessage(e))
        throw e
      } finally {
        loadTokensRef.current.delete(token)
        if (activeLoadRef.current === token) {
          activeLoadRef.current = null
          loadingPathRef.current = null
        }
        loadInFlightRef.current = false
      }
    })
    // Keep the chain alive even when a load fails (unhandled rejections
    // would both log noise and kill the chain).
    loadChainRef.current = run.catch(() => {})
    return run
  }, [loadFileInner, setError])

  // loadfile can resolve before mpv discovers that the file is unreadable.
  // Associate end-file/error with the active load so playIndex and recents
  // do not treat that asynchronous failure as a successful open. Playlist
  // still handles errors outside an active load; this listener covers the
  // transition window where usePlaylist intentionally ignores end-file.
  useEffect(() => {
    if (!ready) return
    const unlistenPromise = listenEvents((event) => {
      if (event.event !== 'end-file' || event.reason !== 'error') return
      const token = activeLoadRef.current
      // Also notify after loadFile has resolved: mpv can report a corrupt
      // file just after the command promise, and recents must not keep it.
      const path = token?.path ?? currentPathRef.current
      if (path) onLoadErrorRef.current?.(path)
      if (!token || token.error || token.cancelled) return
      const error = new MpvLoadEndedError(describeEndFileError())
      token.error = error
      setError(error.message)
    })
    return () => {
      void unlistenPromise.then((unlisten) => unlisten(), () => {})
    }
  }, [ready, setError])

  // Audio/sub delay compensation (roadmap #55/#58/#59). mpv's properties
  // are the single source of truth; React state mirrors them for display.
  // Applied with += semantics (mpv accepts additive assignments like
  // "audio-delay +0.1" through setProperty as a plain string value).
  // Optimistic flip for instant OSD feedback, then resync from mpv (the
  // source of truth): audio-delay/sub-delay are NOT in OBSERVED_PROPERTIES,
  // so a rejected `add` would otherwise leave the React state diverged from
  // mpv forever. The resync runs on success AND on failure.
  const resyncDelay = useCallback((prop: 'audio-delay' | 'sub-delay', set: (v: number) => void) => {
    void getProperty(prop, 'double')
      .then((v) => {
        if (v != null) set(v)
      })
      .catch(() => {})
  }, [])

  const adjustAudioDelay = useCallback((delta: number) => {
    setAudioDelayState((d) => d + delta)
    void command('add', ['audio-delay', delta])
      .catch(() => {})
      .finally(() => resyncDelay('audio-delay', setAudioDelayState))
  }, [resyncDelay])

  const adjustSubDelay = useCallback((delta: number) => {
    setSubDelayState((d) => d + delta)
    void command('add', ['sub-delay', delta])
      .catch(() => {})
      .finally(() => resyncDelay('sub-delay', setSubDelayState))
  }, [resyncDelay])

  // Playback speed (< / > shortcuts): mpv's `speed` property is the source
  // of truth, mirrored in React state for the OSD. The clamped next value
  // is returned so the caller can display it without awaiting the property
  // observer round-trip.
  const adjustSpeed = useCallback((delta: number): number => {
    const apply = (): number => {
      const previous = speedRef.current
      const next = nextPlaybackSpeed(previous, delta)
      const operation = ++speedOperationRef.current
      speedRef.current = next
      setSpeedState(next)
      void setProperty('speed', next).catch(() => {
        if (operation !== speedOperationRef.current) return
        // The optimistic mirror must not stay wrong when mpv rejects the
        // change. Read the native value back; if that also fails, restore
        // the last known value rather than leaving a permanent divergence.
        void getProperty('speed', 'double')
          .then((actual) => {
            if (operation !== speedOperationRef.current) return
            const value = actual ?? previous
            speedRef.current = value
            setSpeedState(value)
          })
          .catch(() => {
            if (operation !== speedOperationRef.current) return
            speedRef.current = previous
            setSpeedState(previous)
          })
      })
      return next
    }
    // A load is mid-flight: mpv applies reset-on-next-file when the new
    // file starts, which would fight a delta applied NOW (the mirror was
    // already reset to 1). Queue the delta behind the load instead of
    // dropping the keypress -- the returned value is the best immediate
    // approximation for the OSD (the chain resolves in well under a
    // second).
    if (loadInFlightRef.current) {
      const chained = loadChainRef.current.then(() => {
        void apply()
      })
      loadChainRef.current = chained.catch(() => {})
      return nextPlaybackSpeed(1, delta)
    }
    return apply()
  }, [])

  const togglePause = useCallback(() => {
    const next = !pausedRef.current
    pausedRef.current = next
    void setProperty('pause', next).catch(() => {
      // mpv didn't take it (instance busy/destroyed): roll the optimistic
      // flip back so the next flash icon reflects the REAL state.
      pausedRef.current = !next
    })
  }, [])

  // Stops playback and clears the current file, returning the player to
  // its empty state (drop zone). mpv's `stop` clears the observed filename
  // property back to null, which propagates through the property observer
  // and flips hasMedia to false. The local state resets mirror loadFileInner's
  // post-load resets (observed properties only fire on CHANGE, so a leftover
  // duration/timePos would otherwise survive on the UI side).
  const stopPlayback = useCallback(() => {
    // Invalidate immediately, before awaiting anything: finalization and
    // queued loads must not call onFileLoaded or commit a removed file.
    loadEpochRef.current += 1
    if (activeLoadRef.current) activeLoadRef.current.cancelled = true
    // mpv's stop discards tracks added via sub-add, so a later reopen of the
    // SAME path must re-run the sidecar load.
    loadGenerationRef.current += 1
    speedOperationRef.current += 1

    // Use the same chain as loadFile. Besides preventing native loadfile/stop
    // races, this makes a load requested after stop queue behind the stop.
    const run = loadChainRef.current.then(async () => {
      // Checkpoint the position BEFORE stopping; stop discards the tracked
      // position immediately afterwards.
      await resume.checkpoint().catch(() => {})
      resume.onFileChangeIncoming(null)
      currentPathRef.current = null
      setPaused(true)
      pausedRef.current = true
      setDuration(null)
      setTimePos(null)
      nativeTimePosRef.current = null
      setFilename(null)
      // 'stop' keeps mpv's runtime speed; the next loadfile restores 1.
      speedRef.current = 1
      setSpeedState(1)
      await command('stop')
    })
    loadChainRef.current = run.catch(() => {})
    return run
  }, [resume])

  // Screenshot capture: mpv's screenshot-to-file OVERWRITES an existing
  // file (mpv manual: "the file is overwritten if it already exists"), so
  // the destination name is computed from the set of PNGs that already
  // exist to KEEP previous captures -- both from this session (the
  // in-memory set) and on disk from previous runs (exists()). Without the
  // disk probe, a second launch of the app would overwrite the previous
  // session's "movie.1.png".
  const screenshotTakenRef = useRef(new Set<string>())
  const screenshotChainRef = useRef<Promise<unknown>>(Promise.resolve())
  const takeScreenshot = useCallback(async (): Promise<string> => {
    const videoPath = currentPathRef.current
    if (!videoPath) throw new Error('aucune vidéo en lecture')
    // Serialize the complete allocation + native capture. Reserving only
    // after await screenshotPath() left a race where two callers both chose
    // the same free PNG while the disk probes were pending.
    const run = screenshotChainRef.current.then(async () => {
      if (currentPathRef.current !== videoPath) {
        throw new Error('vidéo changée pendant la capture')
      }
      const dest = await screenshotPath(videoPath, screenshotTakenRef.current, pathExists)
      // Reserve before the native round-trip; roll back on failure so the
      // slot remains reusable.
      screenshotTakenRef.current.add(dest.toLowerCase())
      try {
        await command('screenshot-to-file', [dest, 'subtitles'])
      } catch (e) {
        screenshotTakenRef.current.delete(dest.toLowerCase())
        throw e
      }
      return dest
    })
    screenshotChainRef.current = run.catch(() => {})
    return run
  }, [])

  // Debounced persistence for the volume: the slider fires setVolume on
  // every input event during a drag (~60/s), and persisting on each call
  // meant a settings.json read+write per tick. React state and mpv stay
  // instant; only the disk write waits for the value to settle.
  const setVolume = useCallback((v: number) => {
    setVolumeState(v)
    void setProperty('volume', v).catch(() => {})
    volumeSaverRef.current?.set(v)
  }, [])

  // Memoized so consumers that depend on individual fields (App's
  // takeScreenshot / setVolumeWithOsd useCallbacks take `player` as a dep)
  // don't get a fresh object -- and fresh callbacks -- on every mpv tick.
  return useMemo(
    () => ({
      ready,
      error,
      filename,
      paused,
      // Optimistic mirror (togglePause flips it immediately; the React state
      // only follows the mpv observer). Callers needing the CURRENT pause
      // state at interaction time (the App pause flash) read this instead of
      // the possibly-stale state value.
      pausedRef,
      timePos,
      duration,
      volume,
      loadFile,
      cancelLoad,
      loadingPathRef,
      loadInFlightRef,
      seekingRef,
      readyRef,
      whenReady,
      setTimePos,
      resyncTimePos,
      togglePause,
      setVolume,
      adjustAudioDelay,
      audioDelay,
      adjustSubDelay,
      subDelay,
      adjustSpeed,
      speed,
      stopPlayback,
      takeScreenshot,
      retryInit,
      clearError,
    }),
    [
      ready,
      error,
      filename,
      paused,
      pausedRef,
      timePos,
      duration,
      volume,
      loadFile,
      cancelLoad,
      loadingPathRef,
      loadInFlightRef,
      seekingRef,
      readyRef,
      whenReady,
      setTimePos,
      resyncTimePos,
      togglePause,
      setVolume,
      adjustAudioDelay,
      audioDelay,
      adjustSubDelay,
      subDelay,
      adjustSpeed,
      speed,
      stopPlayback,
      takeScreenshot,
      retryInit,
      clearError,
    ],
  )
}

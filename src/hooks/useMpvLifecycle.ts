import { useCallback, useEffect, useRef, useState } from 'react'

import {
  init,
  destroy,
  observeProperties,
  type MpvObservableProperty,
  type MpvEventFromProperties,
} from '../mpvApi'

import { userFacingMessage } from '../errors'
import { t } from '../i18n'

// Properties mirrored from mpv into React state by the observer below.
export const OBSERVED_PROPERTIES = [
  ['pause', 'flag'],
  ['time-pos', 'double', 'none'],
  ['duration', 'double', 'none'],
  ['filename', 'string', 'none'],
  ['volume', 'int64'],
  // speed stays a plain double (never none: mpv defaults to 1, even with
  // no file loaded), so the observer callback's value needs no null-case.
  ['speed', 'double'],
] as const satisfies MpvObservableProperty[]

export type MpvPropertyEvent = MpvEventFromProperties<(typeof OBSERVED_PROPERTIES)[number]>

// Owns the mpv NATIVE lifecycle: init (embedded in the current window), the
// observed-property subscription, readiness (whenReady/readyRef), the error
// banner state, retry after a failed init, and destroy on unmount.
// Extracted from usePlayer so the player hook only orchestrates playback.
export function useMpvLifecycle(opts: {
  onProperty: (event: MpvPropertyEvent) => void
  /** Runs once after a successful init (e.g. restore the persisted volume). */
  onReady?: () => void | Promise<void>
}) {
  const [ready, setReady] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const readyRef = useRef(false)
  // Resolved once mpv init completes -- lets callers (file association)
  // await readiness instead of polling readyRef. Re-installed on every mount
  // cycle so a StrictMode unmount/remount can't leave callers waiting on a
  // promise from a destroyed player. Initially resolved (not pending) so a
  // whenReady() call before the first effect doesn't hang; in practice this
  // hook's effect -- which installs the real pending promise -- always runs
  // before any consumer's effect (App calls usePlayer first).
  const readyPromiseRef = useRef<Promise<void>>(Promise.resolve())
  const whenReady = useCallback(() => readyPromiseRef.current, [])
  // Guards against StrictMode's double-mount racing two concurrent init()
  // calls against an mpv instance that only tolerates one.
  const initPromiseRef = useRef<Promise<unknown> | null>(null)
  // Cancellation signal + observeProperties unlisten for the CURRENT init
  // cycle, so cleanup (and retryInit) can always tear it down, even if the
  // component unmounts while observeProperties is still in flight.
  const initSignalRef = useRef<{ cancelled: boolean } | null>(null)
  const observeUnlistenRef = useRef<(() => void) | null>(null)
  // True while a doInit cycle runs; retryInit refuses a second concurrent
  // cycle (two native init() calls are the double-click race).
  const initInFlightRef = useRef(false)
  const destroyRequestedRef = useRef(false)
  const readyResolveRef = useRef<(() => void) | null>(null)
  // Latest callbacks via a ref (synced in an effect, not during render) so
  // doInit keeps a stable identity.
  const optsRef = useRef(opts)
  useEffect(() => {
    optsRef.current = opts
  })

  const destroyOrphanedInit = useCallback((signal: { cancelled: boolean }) => {
    // StrictMode installs a new signal during its immediate remount. In that
    // case the new mount still owns the shared init promise and must keep it.
    // On a real unmount the signal remains current, so destroy the native
    // instance as soon as a pending init completes.
    if (initSignalRef.current !== signal || destroyRequestedRef.current) return
    destroyRequestedRef.current = true
    void destroy().catch(() => {})
  }, [])

  // The effect body is extracted into a retryable `doInitInner` so a failed
  // init (missing libmpv DLL, GPU init error, ...) can be retried by the user
  // instead of leaving the app stuck on the error banner forever.
  const doInitInner = useCallback(async (signal: { cancelled: boolean }) => {
    // Reuse the in-flight (or completed) init across StrictMode's
    // unmount/remount cycle instead of calling init() twice.
    if (!initPromiseRef.current) {
      initPromiseRef.current = init({
        initialOptions: {
          vo: 'gpu-next',
          hwdec: 'auto-safe',
          'keep-open': 'always',
          'force-window': 'yes',
          // mpv KEEPS runtime option changes from one file to the next
          // ("Normally, mpv will try to keep all settings when playing the
          // next file") -- the React-side resets in loadFileInner assumed
          // the opposite, desyncing the mirror state when a file was
          // opened at a non-default speed/delay. Declaring the resets
          // here makes mpv itself restore the defaults on every loadfile.
          'reset-on-next-file': 'speed,audio-delay,sub-delay',
        },
        observedProperties: OBSERVED_PROPERTIES,
      })
    }
    await initPromiseRef.current
    if (signal.cancelled) {
      destroyOrphanedInit(signal)
      return
    }
    const unlisten = await observeProperties(OBSERVED_PROPERTIES, (event) => {
      optsRef.current.onProperty(event)
    })
    if (signal.cancelled) {
      unlisten()
      destroyOrphanedInit(signal)
      return
    }
    observeUnlistenRef.current = unlisten
    // Post-init hook (e.g. restore the persisted volume): best-effort.
    try {
      await optsRef.current.onReady?.()
    } catch {
      // best-effort
    }
    if (signal.cancelled) {
      destroyOrphanedInit(signal)
      return
    }
    setError(null)
    setReady(true)
    readyRef.current = true
    readyResolveRef.current?.()
    readyResolveRef.current = null
  }, [destroyOrphanedInit])

  // Wrapper around doInitInner that tracks the in-flight state so retryInit
  // can refuse to start a second concurrent init cycle.
  const doInit = useCallback(async (signal: { cancelled: boolean }) => {
    initInFlightRef.current = true
    try {
      await doInitInner(signal)
    } finally {
      initInFlightRef.current = false
    }
  }, [doInitInner])

  // Clears the error banner without re-running init -- for a transient load
  // failure the player is still fully usable.
  const clearError = useCallback(() => setError(null), [])

  // Manual retry after a failed init: clears the cached init promise (the old
  // one already rejected; keeping it would make every retry await the same
  // rejection) and re-runs doInit. An in-flight init is IGNORED, not
  // cancelled-and-replaced (replacing would start a SECOND native init()
  // while the first still runs).
  const retryInit = useCallback(() => {
    if (initInFlightRef.current) return
    if (initSignalRef.current) initSignalRef.current.cancelled = true
    observeUnlistenRef.current?.()
    observeUnlistenRef.current = null
    initPromiseRef.current = null
    setError(null)
    setReady(false)
    readyRef.current = false
    const signal = { cancelled: false }
    initSignalRef.current = signal
    readyPromiseRef.current = new Promise<void>((resolve) => {
      readyResolveRef.current = resolve
    })
    void doInit(signal).catch((e) => {
      if (signal.cancelled) return
      // The raw technical reason (e.g. a missing DLL name) must not leak to
      // the banner -- only the summary.
      setError(userFacingMessage(t('errInitEngine'), e).message)
    })
  }, [doInit])

  useEffect(() => {
    readyPromiseRef.current = new Promise<void>((resolve) => {
      readyResolveRef.current = resolve
    })
    const signal = { cancelled: false }
    initSignalRef.current = signal

    // eslint-disable-next-line react/set-state-in-effect -- doInit only calls setState asynchronously (after await init()); the banner must still be set when init fails.
    void doInit(signal).catch((e) => {
      if (signal.cancelled) return
      setError(userFacingMessage(t('errInitEngine'), e).message)
    })

    return () => {
      signal.cancelled = true
      observeUnlistenRef.current?.()
      observeUnlistenRef.current = null
      // Only destroy when init actually completed; otherwise a StrictMode
      // double-mount would call destroy() on an uninitialized player.
      if (readyRef.current) {
        readyRef.current = false
        destroyOrphanedInit(signal)
      }
    }
  }, [doInit, destroyOrphanedInit])

  return { ready, error, setError, retryInit, clearError, whenReady, readyRef }
}

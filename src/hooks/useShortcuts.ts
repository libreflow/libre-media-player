import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { MAX_VOLUME, SPEED_STEP } from '../utils'
import { userFacingMessage } from '../errors'
import { t } from '../i18n'

// Seek step (seconds) for ArrowLeft/ArrowRight. 10s matches VLC's default
// arrow seek; 5s felt too short to make progress on long videos.
const SEEK_STEP = 10

// Global keyboard shortcuts. Read current state via a single ref mirroring
// `opts` (updated every render, like useFileAssociation's optsRef) rather
// than re-binding the listener when individual callbacks change identity --
// this keeps a single, stable keydown handler for the window's lifetime
// while still seeing fresh values/callbacks on every keypress.
//
// This used to depend on only [isFullscreen, volume, toggleFullscreen,
// togglePause], which left togglePlaylist (a plain inline arrow
// recreated every App render, not useCallback-memoized) captured by the
// closure from whichever render last changed one of those four deps -- in
// practice the very first render, since togglePause/toggleFullscreen are
// stable and volume/isFullscreen only change on user action. Pressing 'm'
// 'l' a second time called a stale closure of togglePlaylist,
// which still read the ORIGINAL `enabled`/`panelOpen` value from that first
// render and always computed the same "turn on" result -- so the shortcut
// visibly worked once, then appeared frozen until some other opts field
// happened to change and the effect re-subscribed.
export function useKeyboardShortcuts(opts: {
  hasMedia: boolean
  volume: number
  isFullscreen: boolean
  isPlaylistOpen: boolean
  togglePause: () => void
  toggleFullscreen: () => void
  toggleSubtitles: () => void
  playNext: () => void
  playPrevious: () => void
  togglePlaylist: () => void
  // Relative seek in seconds (negative = backward). Provided by the caller
  // so the hook stays mpv-free and testable; the caller also shows the OSD.
  seekBy: (delta: number) => void
  // Single volume path (same as the slider): updates React state + mpv AND
  // persists the value. The shortcuts used to setProperty('volume')
  // directly, which never ran updateSettings -- a keyboard-adjusted volume
  // was silently lost on restart.
  setVolume: (v: number) => void
  // Subtitle delay nudge in seconds (roadmap #59): z = earlier, Z (shift+z)
  // = later, matching mpv's own default bindings. Both fire on the same
  // physical key so keyboard layouts stay irrelevant.
  adjustSubDelay: (delta: number) => void
  // Audio delay nudge in seconds (roadmap #58): the [ and ] physical keys,
  // matching mpv's own default bindings for audio-delay up/down.
  adjustAudioDelay: (delta: number) => void
  // Playback speed nudge (roadmap follow-up): the Comma/Period physical
  // keys (mpv's own < and > speed bindings -- shifted on a QWERTY, dead
  // or reversed on other layouts, hence the PHYSICAL-key match like the
  // brackets above, layout-independent by construction).
  adjustSpeed: (delta: number) => void
  // Screenshot capture (roadmap #60). The KeyC physical key: 's' is already
  // the subtitle toggle here and Control+S is reserved by the OS/browser.
  takeScreenshot: () => void
  // Shortcuts help overlay: 'h' opens it, Escape closes it before touching
  // the queue panel or fullscreen (topmost layer closes first).
  isHelpOpen?: boolean
  toggleHelp?: () => void
  // Stop playback and return to the home screen (MediaStop hardware key).
  stopPlayback?: () => void
  // Open the file picker (Ctrl+O / Cmd+O). Standard desktop shortcut,
  // handled BEFORE the modifier-chord rejection below so it is not
  // swallowed by the blanket `ctrlKey || altKey || metaKey` guard.
  onOpenFile?: () => void
}) {
  const optsRef = useRef(opts)
  // Keep the ref in sync inside an effect (not during render) so the
  // keydown listener below always reads the latest opts.
  useEffect(() => {
    optsRef.current = opts
  })

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      const opts = optsRef.current
      // Don't hijack typing in a focused text input (e.g. a future search
      // box). Range sliders (seek bar, volume) are exempt: they keep focus
      // after a click, and arrows must still seek/adjust the volume then --
      // our preventDefault() below also cancels the slider's native arrow
      // step, so the keypress does not move the slider AND seek at once.
      // Don't hijack typing/native navigation in a focused form control
      // (select, textarea, text input). Range sliders stay exempt: arrows
      // on them must keep seeking/adjusting, and preventDefault below
      // cancels their native step so they don't double-act.
      if (
        (e.target instanceof HTMLInputElement && e.target.type !== 'range') ||
        e.target instanceof HTMLSelectElement ||
        e.target instanceof HTMLTextAreaElement
      ) return
      // Let Space activate a focused button natively instead of also firing
      // the play/pause shortcut (double action on a single keypress).
      if (e.code === 'Space' && e.target instanceof HTMLButtonElement) return
      // Ctrl/Cmd+Q quitte l'application. close() passe par l'événement
      // close-requested, donc le checkpoint de position de reprise
      // (useResumePosition) s'exécute avant la fermeture réelle.
      if ((e.ctrlKey || e.metaKey) && e.code === 'KeyQ') {
        e.preventDefault()
        void getCurrentWindow().close()
        return
      }
      // Ctrl+O / Cmd+O opens the file picker -- the universal desktop
      // "Open" shortcut. Handled BEFORE the blanket modifier-chord
      // rejection below: that guard exists to avoid hijacking OS/extension
      // shortcuts, but Ctrl+O is ours to claim (no OS or browser default
      // binds it inside a native desktop window). Physical KeyO keeps it
      // layout-independent like every other letter shortcut. Alt and Shift
      // are excluded so Ctrl+Alt+O / Ctrl+Shift+O remain free for the OS.
      if (e.code === 'KeyO' && (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey) {
        e.preventDefault()
        opts.onOpenFile?.()
        return
      }
      // Route letters through e.code (the PHYSICAL key, layout-independent)
      // instead of e.key (the layout-produced character): matching e.key
      // made every letter shortcut hostage to the keyboard layout, working
      // on QWERTY but silently broken on layouts where those keys produce
      // a different character or sit behind a dead key. Physical-key
      // matching is layout-independent by construction. Ignore chords so
      // an OS/extension modifier shortcut is never hijacked. AltGr on Windows
      // AZERTY is reported as Ctrl+Alt (or Alt alone) for the physical bracket
      // keys; those layout-specific shortcuts must remain reachable.
      const isAltGrBracket =
        (e.code === 'BracketLeft' || e.code === 'BracketRight') &&
        e.altKey &&
        !e.metaKey
      if ((e.ctrlKey || e.altKey || e.metaKey) && !isAltGrBracket) return
      // The help overlay is MODAL: while it is open every other shortcut
      // would act on the video BEHIND the dimmed backdrop (space pausing
      // the film, 'c' writing a PNG, 'l' opening the queue invisibly) --
      // gate everything except closing/toggling the overlay itself.
      if (opts.isHelpOpen) {
        if (e.code === 'KeyH' || e.key === 'Escape') {
          e.preventDefault()
          opts.toggleHelp?.()
          return
        }
        // Keys targeting the dialog itself keep native behavior (Tab for
        // the focus trap, Space on the close button). Everything else
        // must NOT act on the controls BEHIND the backdrop: without
        // preventDefault a focused range slider still moved natively
        // under the overlay (arrows) and Space still clicked whatever
        // held focus back there.
        if (e.target instanceof HTMLElement && e.target.closest('.shortcuts-help')) return
        e.preventDefault()
        return
      }
      // Shift widens the letter shortcut alphabet without extra physical keys
      // (e.g. z = subtitles earlier, Z = subtitles later); physical-key
      // matching below keeps both layout-independent.
      const letter = letterShortcut(e)
      // Non-letter keys fall back to e.key (Space, arrows, Escape are the
      // same on every layout) -- except the bracket keys: on AZERTY the
      // unshifted BracketLeft/BracketRight produce a dead '^' and '[' / ']'
      // require AltGr (a chord, ignored above), so e.key never matches.
      // Match those two on the PHYSICAL key instead, like letters.
      const bracket = e.code === 'BracketLeft' ? '[' : e.code === 'BracketRight' ? ']' : null
      const angleValue = e.code === 'Comma' ? '<' : e.code === 'Period' ? '>' : null
      switch (letter != null ? `${e.shiftKey ? letter.toUpperCase() : letter}` : (bracket ?? angleValue ?? e.key)) {
        // Hardware media keys (multimedia keyboards): these arrive as
        // e.key values, not e.code, and are the same on every layout.
        // Gated on hasMedia like every other playback shortcut, and on
        // the help-overlay modal check above like all other shortcuts.
        case 'MediaPlayPause':
          if (opts.hasMedia) {
            e.preventDefault()
            opts.togglePause()
          }
          break
        case 'MediaTrackNext':
          if (opts.hasMedia) {
            e.preventDefault()
            opts.playNext()
          }
          break
        case 'MediaTrackPrevious':
          if (opts.hasMedia) {
            e.preventDefault()
            opts.playPrevious()
          }
          break
        case 'MediaStop':
          if (opts.hasMedia) {
            e.preventDefault()
            opts.stopPlayback?.()
          }
          break
        case ' ':
        case 'k':
          e.preventDefault()
          if (opts.hasMedia) opts.togglePause()
          break
        case 'f':
          if (opts.hasMedia) {
            e.preventDefault()
            opts.toggleFullscreen()
          }
          break
        case 's':
          if (opts.hasMedia) {
            e.preventDefault()
            opts.toggleSubtitles()
          }
          break
        case 'z':
          if (opts.hasMedia) {
            e.preventDefault()
            // mpv semantics: sub-delay -0.1 moves subs earlier.
            opts.adjustSubDelay(-0.1)
          }
          break
        case 'Z':
          if (opts.hasMedia) {
            e.preventDefault()
            opts.adjustSubDelay(0.1)
          }
          break
        case 'c':
          if (opts.hasMedia) {
            e.preventDefault()
            opts.takeScreenshot()
          }
          break
        case 'h':
          e.preventDefault()
          // Available with or without a video -- knowing the shortcuts is
          // exactly as useful on the drop zone.
          opts.toggleHelp?.()
          break
        case 'n':
          if (opts.hasMedia) {
            e.preventDefault()
            opts.playNext()
          }
          break
        case 'p':
          if (opts.hasMedia) {
            e.preventDefault()
            opts.playPrevious()
          }
          break
        case 'l':
          e.preventDefault()
          // The queue panel is useful without a playing file too (it lists
          // what will play next once one is opened), but opening it on the
          // home screen with an EMPTY queue is pure noise -- gate on media
          // presence so 'l' on the drop zone does nothing instead of showing
          // a bare panel.
          if (opts.hasMedia) opts.togglePlaylist()
          break
        case 'Escape':
          // Close the topmost layer first: the help overlay, then the
          // queue panel, then fullscreen.
          if (opts.isHelpOpen) opts.toggleHelp?.()
          else if (opts.isPlaylistOpen) opts.togglePlaylist()
          else if (opts.isFullscreen) opts.toggleFullscreen()
          break
        case 'ArrowRight':
          if (opts.hasMedia) {
            e.preventDefault()
            opts.seekBy(SEEK_STEP)
          }
          break
        case 'ArrowLeft':
          if (opts.hasMedia) {
            e.preventDefault()
            opts.seekBy(-SEEK_STEP)
          }
          break
        case 'ArrowUp':
          if (opts.hasMedia) {
            e.preventDefault()
            opts.setVolume(Math.min(MAX_VOLUME, opts.volume + 5))
          }
          break
        case 'ArrowDown':
          if (opts.hasMedia) {
            e.preventDefault()
            opts.setVolume(Math.max(0, opts.volume - 5))
          }
          break
        case '[':
          if (opts.hasMedia) {
            e.preventDefault()
            opts.adjustAudioDelay(0.1)
          }
          break
        case ']':
          if (opts.hasMedia) {
            e.preventDefault()
            opts.adjustAudioDelay(-0.1)
          }
          break
        case '<':
          if (opts.hasMedia) {
            e.preventDefault()
            opts.adjustSpeed(-SPEED_STEP)
          }
          break
        case '>':
          if (opts.hasMedia) {
            e.preventDefault()
            opts.adjustSpeed(SPEED_STEP)
          }
          break
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
    // Deps intentionally []: optsRef always carries the latest opts (every
    // field, including callbacks of any stability), so the listener never
    // needs to re-subscribe -- see the hook-level comment above.
  }, [])
}

// Maps a keydown to the letter shortcut it should trigger, based on the
// PHYSICAL key (e.code) rather than the character it produced (e.key):
// matching e.key worked on QWERTY but silently broke on layouts where our
// letters sit behind Shift or dead keys. Physical-key matching makes every
// shortcut layout-independent by construction (the 'KeyN' position always
// means next, whether the layout prints 'n', digits-with-Shift or a
// composed accent). Returns null for non-letter keys so the caller falls
// back to e.key (Space, arrows and Escape are the same on every layout).
function letterShortcut(e: KeyboardEvent): string | null {
  const m = /^Key([A-Z])$/.exec(e.code)
  return m ? m[1].toLowerCase() : null
}

export function useFullscreen(onError: (msg: string) => void) {
  const [isFullscreen, setIsFullscreen] = useState(false)
  const isFullscreenRef = useRef(false)
  const requestRef = useRef(0)
  useEffect(() => {
    isFullscreenRef.current = isFullscreen
  }, [isFullscreen])

  const toggleFullscreen = useCallback(() => {
    const win = getCurrentWindow()
    const request = ++requestRef.current
    const target = !isFullscreenRef.current
    // Reserve the target synchronously. Otherwise two toggles before the
    // first promise/render both read the same old value and request the
    // same state instead of toggling twice.
    isFullscreenRef.current = target
    // Only flip the React state after the window confirms the change --
    // an optimistic flip used to leave the button icon stale when
    // setFullscreen itself failed (the state claimed fullscreen while
    // the window wasn't). Ignore superseded completions so they cannot
    // overwrite the latest requested state.
    void win
      .setFullscreen(target)
      .then(() => {
        if (request === requestRef.current) setIsFullscreen(target)
      })
      .catch((e) => {
        if (request !== requestRef.current) return
        // The native state may have changed despite the rejection. Read it
        // back instead of guessing whether the previous target was applied.
        void win.isFullscreen()
          .then((actual) => {
            if (request !== requestRef.current) return
            isFullscreenRef.current = actual
            setIsFullscreen(actual)
          })
          .catch(() => {})
        onError(userFacingMessage(t('errFullscreenBad'), e).message)
      })
  }, [onError])

  // Keep the React state in sync when fullscreen is toggled from outside
  // our own UI (OS-native F11, window-manager shortcuts, ...). Without
  // this listener the fullscreen button icon would go stale. The window
  // object exposes no onFullscreenChanged helper; the raw event works.
  useEffect(() => {
    // Tauri 2 emits NO fullscreen-changed event (tao only signals
    // Resized) -- the listener this replaced was dead code the day an
    // external toggle (F11, window-manager shortcut) appears. A resize
    // always accompanies a fullscreen transition, so re-reading the real
    // state on every resize keeps the icon honest.
    const unlistenPromise = getCurrentWindow().onResized(() => {
      // A native resize supersedes any pending toggle completion.
      requestRef.current += 1
      void getCurrentWindow().isFullscreen().then(
        (fs) => {
          isFullscreenRef.current = fs
          setIsFullscreen(fs)
        },
        () => {},
      )
    })
    // Detach via the promise rather than a `let` reassigned from the async
    // closure (react/immutability); unlisten resolves before cleanup runs
    // in practice, and passing the promise along keeps the effect
    // render-pure either way.
    return () => {
      void unlistenPromise.then((unlisten) => unlisten(), () => {})
    }
  }, [])

  return { isFullscreen, toggleFullscreen }
}

export function useControlsVisibility() {
  const [showControls, setShowControls] = useState(true)
  const hideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  // --controls-hide-delay (index.css) is the single source of truth for
  // how long the controls linger; jsdom (tests) returns '' and falls back
  // to the 2600 that CSS documents anyway. Computed ONCE via useMemo --
  // App re-renders on every mpv tick, an IIFE here re-read the CSS each time.
  const hideDelayMs = useMemo(() => {
    const raw = getComputedStyle(document.documentElement)
      .getPropertyValue('--controls-hide-delay')
      .trim()
    // parseFloat: CSS values carry units ("2600ms") and Number("2600ms")
    // is NaN -- the token was never truly honored, today's 2600 worked by
    // coincidence.
    const parsed = parseFloat(raw)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 2600
  }, [])

  const scheduleHideControls = useCallback(() => {
    if (hideTimerRef.current) clearTimeout(hideTimerRef.current)
    hideTimerRef.current = setTimeout(() => setShowControls(false), hideDelayMs)
  }, [hideDelayMs])

  const onPointerActivity = useCallback(() => {
    setShowControls(true)
    scheduleHideControls()
  }, [scheduleHideControls])

  useEffect(() => () => {
    if (hideTimerRef.current) clearTimeout(hideTimerRef.current)
  }, [])

  return { showControls, onPointerActivity }
}

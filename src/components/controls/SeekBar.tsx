import { useEffect, useRef, useState } from 'react'
import { formatTime } from '../../utils'
import { t } from '../../i18n'
import { chapterAt, type Chapter } from '../../chapters'

interface SeekBarProps {
  timePos: number | null
  duration: number | null
  /** Current playback speed: time advances faster than the wall clock
   * above 1x and the rAF extrapolation must match or the bar glides at the
   * wrong rate between mpv ticks. */
  speed?: number
  seekingRef: React.MutableRefObject<boolean>
  onSeekChange: (t: number) => void
  onSeekCommit: (t: number) => void
  paused: boolean
  visible: boolean
  chapters: Chapter[]
}

// Smooth progress rendering. mpv reports time-pos on its internal ticks
// (~1s apart or coarser depending on options), so rendering the raw value
// makes the bar jump in visible steps. Between ticks we extrapolate the
// playback position with requestAnimationFrame, giving a continuously
// gliding bar like VLC/modern web players. Extrapolation stops while
// paused, while the user is dragging (seekingRef), and when the video
// hasn't started (timePos == null).
export function SeekBar({ timePos, duration, seekingRef, onSeekChange, onSeekCommit, paused, visible, chapters, speed = 1 }: SeekBarProps) {
  // Live streams report duration = Infinity: clamp to a finite value so the
  // range input's max, the fill %, the hover math and the chapter markers
  // all stay computable (formatTime(Infinity) renders "--:--").
  const safeDuration = duration != null && Number.isFinite(duration) && duration > 0 ? duration : 0
  const [displayPos, setDisplayPos] = useState<number | null>(timePos)
  // Hover preview (roadmap #61): position hovered on the track and the
  // chapter (if any) it would jump to, shown in a floating tooltip.
  // Track and tooltip widths are measured IN THE POINTER HANDLER (reading
  // refs during render is forbidden and unnecessary): the first move after
  // mount falls back to the percentage clamp, every later move clamps the
  // tooltip in pixels so it never sticks out of the track at the edges.
  const [hover, setHover] = useState<
    { pos: number; chapter: Chapter | null; trackWidth: number; tipWidth: number } | null
  >(null)
  const hoverElRef = useRef<HTMLSpanElement | null>(null)
  const trackRef = useRef<HTMLDivElement>(null)
  const timePosRef = useRef<number | null>(timePos)
  // Extrapolated position carried across rAF frames. Each frame must build on
  // the PREVIOUS frame's value, not recompute from the raw timePos: mpv only
  // ticks time-pos about once per second, so a per-frame recompute advanced
  // the bar by a single frame-delta between ticks and the bar stayed
  // essentially frozen instead of gliding.
  const displayPosRef = useRef<number | null>(timePos)
  const pausedRef = useRef(paused)
  const durationRef = useRef<number | null>(duration)
  // Pending rAF id and the timestamp of the last handled frame (rAF loop
  // state) -- refs like the other rAF inputs, because rAF-loop locals can't
  // be reassigned from the frame callback (react/immutability).
  const rafRef = useRef(0)
  const rafLastRef = useRef(0)
  // Mirrored into refs for the rAF callback, but only inside an effect:
  // writing refs during render is a side effect the React Compiler lint
  // (rightly) flags; the rAF loop only reads them after commit anyway.
  useEffect(() => {
    timePosRef.current = timePos
    pausedRef.current = paused
    durationRef.current = duration
  }, [timePos, paused, duration])

  // Follow the raw position whenever it changes (or is cleared), EXCEPT
  // while the user is dragging: during a drag the input's own value is the
  // source of truth and observer updates must not snap the thumb back.
  useEffect(() => {
    if (seekingRef.current) return
    displayPosRef.current = timePos
    setDisplayPos(timePos)
  }, [timePos, seekingRef])

  // rAF loop: advance the displayed position between observer ticks. It
  // only runs while the bar is actually on screen (the controls overlay is
  // hidden during playback after the idle timeout) -- extrapolating a
  // position nobody can see re-rendered this subtree at ~60fps for the
  // entire duration of every video.
  useEffect(() => {
    if (!visible || paused || timePos == null || safeDuration <= 0) return
    rafLastRef.current = performance.now()
    const tick = (now: number) => {
      if (!seekingRef.current && !pausedRef.current && timePosRef.current != null) {
        const dur = durationRef.current
        if (dur != null && Number.isFinite(dur) && dur > 0) {
          // Wall-clock delta scaled by the playback speed: at 2x the
          // position advances twice as fast between two mpv ticks, and an
          // unscaled glide visibly jumps back into sync every tick.
          const elapsed = ((now - rafLastRef.current) / 1000) * speed
          const base = displayPosRef.current ?? timePosRef.current
          const next = Math.min(base + elapsed, dur)
          displayPosRef.current = next
          setDisplayPos(next)
        }
      }
      rafLastRef.current = now
      rafRef.current = requestAnimationFrame(tick)
    }
    rafRef.current = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(rafRef.current)
  }, [visible, paused, timePos, safeDuration, seekingRef, speed])

  // Safety net for a drag that ends outside the window (or on focus loss):
  // the input's own mouseup/touchend then never fires and seekingRef would
  // stay true forever, freezing the bar's follow of timePos. Commit the
  // dragged position; onSeekCommit resets seekingRef.
  useEffect(() => {
    const commitIfDragging = () => {
      if (seekingRef.current && displayPosRef.current != null) {
        onSeekCommit(displayPosRef.current)
      }
    }
    window.addEventListener('pointerup', commitIfDragging)
    window.addEventListener('pointercancel', commitIfDragging)
    window.addEventListener('blur', commitIfDragging)
    return () => {
      window.removeEventListener('pointerup', commitIfDragging)
      window.removeEventListener('pointercancel', commitIfDragging)
      window.removeEventListener('blur', commitIfDragging)
    }
  }, [seekingRef, onSeekCommit])

  const fillPercent = safeDuration > 0
    ? `${Math.min(100, Math.max(0, ((displayPos ?? 0) / safeDuration) * 100))}%`
    : '0%'

  // Maps a pointer x within the track to a time value.
  const posFromClientX = (clientX: number): number | null => {
    const rect = trackRef.current?.getBoundingClientRect()
    if (!rect || rect.width === 0 || safeDuration <= 0) return null
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width))
    return ratio * safeDuration
  }

  const currentChapter = chapterAt(chapters, displayPos)


  return (
    <div className="seek-row">
      <span className="time">{formatTime(displayPos)}</span>
      <div
        className="seek-track-wrap"
        ref={trackRef}
        onPointerMove={(e) => {
          const pos = posFromClientX(e.clientX)
          if (pos != null) {
            setHover({
              pos,
              chapter: chapterAt(chapters, pos),
              trackWidth: trackRef.current?.clientWidth ?? 0,
              tipWidth: hoverElRef.current?.offsetWidth ?? 0,
            })
          }
        }}
        onPointerLeave={() => setHover(null)}
      >
        <input
          type="range"
          className="seek-bar"
          min={0}
          max={safeDuration}
          step={0.1}
          value={displayPos ?? 0}
          style={{ '--fill': fillPercent } as React.CSSProperties}
          // ARIA slider semantics (roadmap #56): the range input is already
          // a native slider, but the value textualized via aria-valuetext
          // lets screen readers announce the formatted time instead of a
          // raw second count.
          aria-valuetext={formatTime(displayPos)}
          aria-label={t('seekBar')}
          onChange={(e) => {
            seekingRef.current = true
            const v = Number(e.target.value)
            displayPosRef.current = v
            setDisplayPos(v)
            onSeekChange(v)
          }}
          onMouseUp={(e) => onSeekCommit(Number(e.currentTarget.value))}
          // onKeyUp only commits when a change actually happened (a real
          // keyboard drag: onChange fired and set seekingRef). When the
          // global arrow-key shortcut preventDefault'ed the keydown, no
          // onChange ran and seekingRef is still false -- committing here
          // would send a STALE absolute seek that cancels the relative seek
          // the shortcut just issued.
          onKeyUp={(e) => {
            if (seekingRef.current) onSeekCommit(Number(e.currentTarget.value))
          }}
          onTouchEnd={(e) => onSeekCommit(Number(e.currentTarget.value))}
        />
        {chapters.map((c, i) => (
          <span
            key={`chapter-${i}-${c.time}`}
            className="seek-chapter"
            // Clamp into the track: corrupt metadata can put a chapter past
            // the duration, which would draw the marker outside the bar.
            style={{ left: safeDuration > 0 ? `${Math.min(100, Math.max(0, (c.time / safeDuration) * 100))}%` : undefined }}
          />
        ))}
        {hover && (
          <span
            ref={hoverElRef}
            className="seek-hover"
            style={{
              // Pixel clamp when the widths are known; percentage fallback
              // for the first move after mount (and jsdom).
              left:
                safeDuration > 0 && hover.trackWidth > 0 && hover.tipWidth > 0
                  ? `${Math.min(
                      hover.trackWidth - hover.tipWidth / 2,
                      Math.max(hover.tipWidth / 2, (hover.pos / safeDuration) * hover.trackWidth),
                    )}px`
                  : `${Math.min(98, Math.max(2, (hover.pos / (safeDuration || 1)) * 100))}%`,
            }}
          >
            <span className="seek-hover__time">{formatTime(hover.pos)}</span>
            {hover.chapter && <span className="seek-hover__chapter">{hover.chapter.title}</span>}
          </span>
        )}
      </div>
      <span className="time">{formatTime(duration)}</span>
      {currentChapter && (
        <span className="chapter-label" role="status">{currentChapter.title}</span>
      )}
    </div>
  )
}

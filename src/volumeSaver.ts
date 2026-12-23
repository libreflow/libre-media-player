// Debounced persistence for the volume slider: the slider fires setVolume on
// every input event during a drag (~60/s), and persisting on each call meant
// a settings.json read+write per tick. React state and mpv stay instant; only
// the disk write waits for the value to settle.
//
// Extracted as a plain factory (not a hook) so the timer/pending state live in
// closures instead of refs mutated inside callbacks.
export interface VolumeSaver {
  /** Record a new value; schedules the persisted write after the debounce. */
  set: (v: number) => void
  /** Cancel the pending write and return the pending value, if any (used to
   * flush synchronously before a resume checkpoint / window close). */
  flush: () => number | null
  /** Drop any pending write (unmount cleanup). */
  cancel: () => void
}

export function createVolumeSaver(persist: (v: number) => void, delayMs = 600): VolumeSaver {
  let timer: ReturnType<typeof setTimeout> | null = null
  let pending: number | null = null
  return {
    set(v) {
      pending = v
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => {
        timer = null
        const p = pending
        pending = null
        if (p != null) persist(p)
      }, delayMs)
    },
    flush() {
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      const p = pending
      pending = null
      return p
    },
    cancel() {
      if (timer) clearTimeout(timer)
      timer = null
      pending = null
    },
  }
}

import { useEffect, useRef, useState } from 'react'
import { t as translate } from '../../i18n'
import type { MpvTrack } from '../../subtitles'

interface SubtitleButtonProps {
  subtitlesAvailable: boolean
  subtitlesVisible: boolean
  subTracks: MpvTrack[]
  disabledSelected: boolean
  onToggleSubtitles: () => void
  onSelectSubtrack: (id: number) => void
  onDisableSubtitles: () => void
  /** Non-zero when a full-screen overlay just opened: closes the menu so it
   * can't stay open UNDER the overlay. */
  closeSignal?: number
}

// Combined subtitle control: clicking the CC icon toggles subtitle visibility
// (the familiar quick action), while the small caret next to it opens the
// track picker -- one control instead of a toggle button plus a separate,
// easy-to-miss track menu button.
export function SubtitleButton({
  subtitlesAvailable,
  subtitlesVisible,
  subTracks,
  disabledSelected,
  onToggleSubtitles,
  onSelectSubtrack,
  onDisableSubtitles,
  closeSignal = 0,
}: SubtitleButtonProps) {
  const [open, setOpen] = useState(false)
  // Force-closed while a full-screen overlay (the shortcuts help) is up.
  // The signal must CONSUME the open state, not just mask it: masking
  // alone made the menu silently REAPPEAR when the overlay closed
  // (open never dropped). Derived ring + consuming effect.
  const shown = open && closeSignal === 0
  useEffect(() => {
    // eslint-disable-next-line react/set-state-in-effect -- deliberate: the signal must CONSUME 'open' (masking alone resurrects the menu when the overlay closes), and 'h' opening the overlay from the keyboard gives no DOM event to derive from.
    if (closeSignal) setOpen(false)
  }, [closeSignal])

  useEffect(() => {
    // eslint-disable-next-line react/set-state-in-effect -- deliberate: same as TrackMenu -- an emptied track list must close the menu, not leave it armed to reopen on the next file.
    if (subTracks.length === 0) setOpen(false)
  }, [subTracks.length])
  const rootRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!shown) return
    const onPointerDown = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false)
    }
    window.addEventListener('mousedown', onPointerDown)
    return () => window.removeEventListener('mousedown', onPointerDown)
  }, [shown])


  const hasTracks = subTracks.length > 0

  return (
    <div
      className="track-menu"
      ref={rootRef}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && shown) {
          setOpen(false)
          // Keep the global Escape chain (help -> queue -> fullscreen) out
          // of it: this keypress belongs to the topmost menu layer.
          e.stopPropagation()
        }
      }}
    >
      <div className="subtitle-btn-group">
        <button
          type="button"
          className={`icon-btn${subtitlesVisible ? ' is-active' : ''}`}
          disabled={!subtitlesAvailable}
          onClick={onToggleSubtitles}
          aria-label={subtitlesVisible ? translate('hideSubtitles') : translate('showSubtitles')}
          aria-pressed={subtitlesVisible}
          title={subtitlesAvailable ? `${translate('subtitles')} (s)` : translate('noSubtitles')}
        >
          <svg viewBox="0 0 24 24" fill="currentColor">
            <path d="M20 4H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2zM4 12h4v2H4v-2zm10 6H4v-2h10v2zm6 0h-4v-2h4v2zm-2-4H10v-2h8v2z" />
          </svg>
        </button>
        {hasTracks && (
          <button
            type="button"
            className={`icon-btn subtitle-caret${shown ? ' is-active' : ''}`}
            onClick={(e) => {
              e.stopPropagation()
              setOpen((v) => !v)
            }}
            aria-label={translate('chooseSubtrack')}
            aria-expanded={shown}
            title={translate('chooseSubtrack')}
            aria-haspopup="menu"
          >
            <svg viewBox="0 0 24 24" fill="currentColor" width="12" height="12">
              <path d="M7 10l5 5 5-5z" />
            </svg>
          </button>
        )}
      </div>
      {shown && hasTracks && (
        <div
          className="track-menu__panel"
          role="menu"
          aria-label={translate('subtitles')}
          onClick={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
        >
          <div className="track-menu__title">{translate('subtitles')}</div>
          <button
            type="button"
            className={`track-menu__item${disabledSelected ? ' is-selected' : ''}`}
            onClick={() => {
              onDisableSubtitles()
              setOpen(false)
            }}
          >
            {translate('disabled')}
          </button>
          {subTracks.map((t) => (
            <button
              key={`sub-${t.id}`}
              type="button"
              className={`track-menu__item${t.selected && !disabledSelected ? ' is-selected' : ''}`}
              role="menuitemradio"
              aria-checked={t.selected && !disabledSelected}
              onClick={() => {
                onSelectSubtrack(t.id)
                setOpen(false)
              }}
            >
              {t.title ?? t.lang ?? translate('track', { id: t.id })}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

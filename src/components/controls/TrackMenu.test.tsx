import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'

import { TrackMenu } from './TrackMenu'
import type { MpvTrack } from '../../subtitles'

const tracks: MpvTrack[] = [
  { id: 1, type: 'sub', lang: 'fre', selected: false },
  { id: 2, type: 'sub', title: 'English CC', selected: true },
]

function renderMenu(overrides: Partial<Parameters<typeof TrackMenu>[0]> = {}) {
  const onSelect = vi.fn()
  const onDisable = vi.fn()
  render(
    <TrackMenu
      label="Sous-titres"
      tracks={tracks}
      onSelect={onSelect}
      onDisable={onDisable}
      disabledSelected={false}
      {...overrides}
    />,
  )
  return { onSelect, onDisable }
}

describe('TrackMenu', () => {
  it('opens on click and selects a track, closing the menu', () => {
    const { onSelect } = renderMenu()
    fireEvent.click(screen.getByRole('button', { name: 'Sous-titres' }))
    const item = screen.getByRole('menuitemradio', { name: 'English CC' })
    fireEvent.click(item)
    expect(onSelect).toHaveBeenCalledWith(2)
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('falls back to a localized "Track {id}" label when no title/lang', () => {
    renderMenu({ tracks: [{ id: 7, type: 'audio', selected: false }] })
    fireEvent.click(screen.getByRole('button', { name: 'Sous-titres' }))
    expect(screen.getByRole('menuitemradio', { name: /Piste 7|Track 7/ })).toBeTruthy()
  })

  it('offers the disable entry and calls onDisable', () => {
    const { onDisable } = renderMenu({ disabledSelected: true })
    fireEvent.click(screen.getByRole('button', { name: 'Sous-titres' }))
    fireEvent.click(screen.getByRole('menuitemcheckbox'))
    expect(onDisable).toHaveBeenCalledTimes(1)
  })

  it('closes itself when the track list empties', () => {
    const { rerender } = render(
      <TrackMenu label="Pistes" tracks={tracks} onSelect={vi.fn()} disabledSelected={false} />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Pistes' }))
    expect(screen.getByRole('menu')).toBeTruthy()
    rerender(<TrackMenu label="Pistes" tracks={[]} onSelect={vi.fn()} disabledSelected={false} />)
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('renders nothing when there are no tracks at all', () => {
    const { container } = render(
      <TrackMenu label="Pistes" tracks={[]} onSelect={vi.fn()} disabledSelected={false} />,
    )
    expect(container.firstChild).toBeNull()
  })
})

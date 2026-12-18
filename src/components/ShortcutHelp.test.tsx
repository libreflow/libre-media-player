import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'

import { ShortcutHelp } from './ShortcutHelp'

describe('ShortcutHelp', () => {
  it('renders nothing when closed', () => {
    const { container } = render(<ShortcutHelp open={false} onClose={vi.fn()} />)
    expect(container.firstChild).toBeNull()
  })

  it('shows the dialog with the shortcut rows when open', () => {
    render(<ShortcutHelp open onClose={vi.fn()} />)
    expect(screen.getByRole('dialog')).toBeTruthy()
    // Ctrl+Q row added for the quit shortcut
    expect(screen.getByText('Q')).toBeTruthy()
  })

  it('close button calls onClose', () => {
    const onClose = vi.fn()
    render(<ShortcutHelp open onClose={onClose} />)
    fireEvent.click(screen.getByRole('button', { name: /Fermer|Close/ }))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('clicking the backdrop closes, clicking the panel does not', () => {
    const onClose = vi.fn()
    const { container } = render(<ShortcutHelp open onClose={onClose} />)
    const backdrop = container.querySelector('.shortcuts-help')!
    const panel = container.querySelector('.shortcuts-help__panel')!
    fireEvent.click(panel)
    expect(onClose).not.toHaveBeenCalled()
    fireEvent.click(backdrop)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('restores focus to the previously focused element on close', () => {
    const before = document.createElement('button')
    document.body.appendChild(before)
    before.focus()
    const { rerender } = render(<ShortcutHelp open onClose={vi.fn()} />)
    rerender(<ShortcutHelp open={false} onClose={vi.fn()} />)
    expect(document.activeElement).toBe(before)
    before.remove()
  })
})

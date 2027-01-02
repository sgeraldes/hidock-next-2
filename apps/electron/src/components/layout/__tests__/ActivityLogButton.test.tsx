/**
 * Tests for the titlebar Activity Log button — it is the SINGLE host of the
 * activity-log overlay, driven by the shared `activityLogExpanded` UI-store flag
 * (the same flag the sidebar ActivityLogPanel now toggles), so opening from
 * either place is consistent.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, act } from '@testing-library/react'
import { ActivityLogButton } from '../ActivityLogButton'
import { useAppStore, useActivityLog } from '@/store/useAppStore'
import type { ActivityLogEntry } from '@/services/hidock-device'

// Real useUIStore is used (so the open-state wiring is exercised end-to-end); we
// only mock the activity-log data source.
vi.mock('@/store/useAppStore', () => ({
  useAppStore: vi.fn(),
  useActivityLog: vi.fn()
}))

const mockClear = vi.fn()

function entry(partial: Partial<ActivityLogEntry> = {}): ActivityLogEntry {
  return {
    timestamp: new Date('2026-07-10T12:34:56Z'),
    type: 'info',
    message: 'Something happened',
    ...partial
  }
}

function setupLog(entries: ActivityLogEntry[]) {
  vi.mocked(useActivityLog).mockReturnValue(entries)
  vi.mocked(useAppStore).mockImplementation((selector: any) => {
    const state = { clearActivityLog: mockClear }
    return typeof selector === 'function' ? selector(state) : state
  })
}

describe('ActivityLogButton', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('shows the count badge and starts with the overlay closed', () => {
    setupLog([entry(), entry()])
    render(<ActivityLogButton />)

    expect(screen.getByRole('button', { name: /activity log: 2 entries/i })).toHaveTextContent('2')
    // Overlay closed on mount (the flag is persisted but reset on mount).
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('opens the overlay with the log entries when clicked', () => {
    setupLog([entry({ message: 'Device connected', type: 'success' })])
    render(<ActivityLogButton />)

    fireEvent.click(screen.getByRole('button', { name: /activity log/i }))
    expect(screen.getByRole('dialog', { name: 'Activity log' })).toBeInTheDocument()
    expect(screen.getByText('Device connected')).toBeInTheDocument()
  })

  it('renders the overlay outside the titlebar drag region, so clicks reach it', () => {
    // The titlebar is `-webkit-app-region: drag`. An overlay mounted inside it
    // inherited that, turning the whole window into a drag handle that Windows
    // does not deliver clicks through: nothing in the log could be clicked.
    setupLog([entry()])
    const { container } = render(
      <div className="titlebar-drag-region">
        <ActivityLogButton />
      </div>
    )

    fireEvent.click(screen.getByRole('button', { name: /activity log/i }))
    const dialog = screen.getByRole('dialog', { name: 'Activity log' })
    expect(container.contains(dialog)).toBe(false)
    expect(dialog.closest('.titlebar-drag-region')).toBeNull()
    expect(dialog).toHaveClass('titlebar-no-drag')

    fireEvent.click(screen.getAllByRole('button', { name: 'Close' })[0])
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('takes focus on open, keeps Tab inside, and gives focus back on close', () => {
    setupLog([entry()])
    render(<ActivityLogButton />)
    const opener = screen.getByRole('button', { name: /activity log/i })
    opener.focus()

    fireEvent.click(opener)
    const dialog = screen.getByRole('dialog', { name: 'Activity log' })
    expect(dialog.contains(document.activeElement)).toBe(true)

    // Tab from the last control wraps to the first, never out to the page.
    const panel = dialog.querySelector<HTMLElement>('[tabindex="-1"]')!
    const inPanel = [...panel.querySelectorAll<HTMLElement>('button')]
    inPanel[inPanel.length - 1].focus()
    fireEvent.keyDown(window, { key: 'Tab' })
    expect(dialog.contains(document.activeElement)).toBe(true)

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(document.activeElement).toBe(opener)
  })

  it('preserves focus on a control when a new entry arrives and restores the opener on close', () => {
    const first = entry({ message: 'First' })
    setupLog([first])
    const { rerender } = render(<ActivityLogButton />)
    const opener = screen.getByRole('button', { name: /activity log/i })
    opener.focus()
    fireEvent.click(opener)
    const clear = screen.getByRole('button', { name: 'Clear activity log' })
    clear.focus()

    setupLog([first, entry({ message: 'Second' })])
    rerender(<ActivityLogButton />)

    expect(screen.getByText('Second')).toBeInTheDocument()
    expect(clear).toHaveFocus()

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(opener).toHaveFocus()
  })

  it('clears the log from the overlay', () => {
    setupLog([entry({ message: 'Boom', type: 'error' })])
    render(<ActivityLogButton />)

    fireEvent.click(screen.getByRole('button', { name: /activity log/i }))
    fireEvent.click(screen.getByRole('button', { name: 'Clear activity log' }))
    expect(mockClear).toHaveBeenCalled()
  })

  it('a NEW log entry updates the count but does NOT force the overlay open', () => {
    // Regression: during e.g. a calendar sync, an added "Syncing calendar…" entry
    // must only bump the badge — it must never auto-open the overlay. Only an
    // explicit click opens it.
    setupLog([entry({ message: 'First' })])
    const { rerender } = render(<ActivityLogButton />)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()

    // A new entry arrives (log grows) → re-render with more entries.
    act(() => {
      setupLog([entry({ message: 'First' }), entry({ message: 'Syncing calendar…' })])
    })
    rerender(<ActivityLogButton />)

    // Count reflects the new entry, but the overlay stays closed.
    expect(screen.getByRole('button', { name: /activity log: 2 entries/i })).toHaveTextContent('2')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('still opens (with an empty state) when there are no entries', () => {
    setupLog([])
    render(<ActivityLogButton />)

    // No numeric badge, but the trigger is present and opens the overlay.
    fireEvent.click(screen.getByRole('button', { name: 'Activity log' }))
    expect(screen.getByRole('dialog', { name: 'Activity log' })).toBeInTheDocument()
    expect(screen.getByText('No activity.')).toBeInTheDocument()
  })
})

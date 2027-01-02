import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { RecordingRecovery, RecoveryStatus } from '../RecordingRecovery'

const check = vi.fn()
const retry = vi.fn()
const recoverCompleted = vi.fn()
const attempts = vi.fn()
const decision = { action: 'remote', reason: 'Host ready', ruleId: null, ruleName: null, model: null, preserveStereo: true }
function mount(id = 'rec-1') {
  return render(<MemoryRouter><RecordingRecovery recordingId={id} open onOpenChange={vi.fn()} /></MemoryRouter>)
}
beforeEach(() => {
  check.mockReset(); retry.mockReset(); attempts.mockReset(); recoverCompleted.mockReset()
  attempts.mockResolvedValue([])
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { recordings: {
    getTranscriptionAttempts: attempts, checkRecordingRouting: check, recoverCompletedRemoteJob: recoverCompleted, retryRecordingWithRouting: retry
  } } })
})
describe('recording recovery', () => {
  it('requires an eligible check and queues only this recording once', async () => {
    check.mockResolvedValue({ success: true, data: { recordingId: 'rec-1', canRetry: true, decision } })
    retry.mockResolvedValue({ success: true, data: { recordingId: 'rec-1', status: 'queued' } })
    mount()
    expect(screen.queryByText('Retry this recording')).toBeNull()
    fireEvent.click(screen.getByText('Check current route'))
    fireEvent.click(await screen.findByText('Retry this recording'))
    await screen.findByText('Retry queued')
    expect(retry).toHaveBeenCalledTimes(1)
    expect(retry.mock.calls[0][0]).toMatchObject({ recordingId: 'rec-1', requestId: expect.any(String) })
  })
  it('reuses an uncertain request ID after closing and reopening and displays replay', async () => {
    check.mockResolvedValue({ success: true, data: { recordingId: 'rec-replay', canRetry: true, decision } })
    retry.mockRejectedValueOnce(new Error('connection lost')).mockResolvedValueOnce({ success: true, data: { recordingId: 'rec-replay', status: 'pending', replayed: true, queueItemId: 'queue-1' } })
    const view = mount('rec-replay')
    fireEvent.click(screen.getByText('Check current route'))
    fireEvent.click(await screen.findByText('Retry this recording'))
    await screen.findByText(/Retry result is unknown/)
    const first = retry.mock.calls[0][0]
    view.unmount()
    mount('rec-replay')
    fireEvent.click(screen.getByText('Check current route'))
    fireEvent.click(await screen.findByText('Retry this recording'))
    await screen.findByText('Retry pending')
    expect(screen.getByText('Queue item queue-1')).toBeInTheDocument()
    expect(retry.mock.calls[1][0]).toEqual(first)
    expect(retry).toHaveBeenCalledTimes(2)
  })
  it('discards an earlier recording check when the recording changes', async () => {
    let resolveFirst!: (value: unknown) => void
    check.mockImplementationOnce(() => new Promise(resolve => { resolveFirst = resolve }))
    const view = render(<MemoryRouter><RecordingRecovery recordingId="old" open onOpenChange={vi.fn()} /></MemoryRouter>)
    fireEvent.click(screen.getByText('Check current route'))
    view.rerender(<MemoryRouter><RecordingRecovery recordingId="new" open onOpenChange={vi.fn()} /></MemoryRouter>)
    resolveFirst({ success: true, data: { recordingId: 'old', canRetry: true, decision } })
    await waitFor(() => expect(screen.queryByText('Retry this recording')).toBeNull())
    expect(retry).not.toHaveBeenCalled()
  })
  it('does not retry unconfirmed delivery', async () => {
    check.mockResolvedValue({ success: true, data: { recordingId: 'rec-1', canRetry: false, decision: { ...decision, action: 'reconcile-remote' } } })
    mount(); fireEvent.click(screen.getByText('Check current route'))
    await screen.findByText(/Audio receipt is unconfirmed/)
    expect(screen.queryByText('Retry this recording')).toBeNull()
    expect(retry).not.toHaveBeenCalled()
  })
  it('distinguishes billing exhaustion from a 429', async () => {
    attempts.mockResolvedValue([{ engine: 'gemini', outcome: 'failed', message: 'HTTP 429', startedAt: new Date().toISOString(), attempt: 1, waitedSeconds: 0 }])
    mount(); await waitFor(() => expect(attempts).toHaveBeenCalled())
    expect(screen.queryByText('View billing details')).toBeNull()
  })
  it('shows a separate rate limit explanation', async () => {
    attempts.mockResolvedValue([{ engine: 'gemini', outcome: 'failed', message: 'HTTP 429', startedAt: new Date().toISOString(), attempt: 1, waitedSeconds: 0 }])
    mount(); expect(await screen.findByText('Provider rate limit')).toBeTruthy()
  })
  it('offers the recorded attempts from the compact status', async () => {
    attempts.mockResolvedValue([{ engine: 'gemini' }, { engine: 'remote:model' }])
    const open = vi.fn()
    render(<RecoveryStatus recordingId="rec-count" onOpen={open} />)
    fireEvent.click(await screen.findByText('View 2 attempts'))
    expect(open).toHaveBeenCalledOnce()
  })
  it('shows both evidenced causes in the status and dialog', async () => {
    attempts.mockResolvedValue([
      { engine: 'gemini', outcome: 'failed', reason: 'billing-depleted', startedAt: new Date().toISOString(), attempt: 1, waitedSeconds: 0 },
      { engine: 'remote:model', outcome: 'failed', message: 'Remote worker awaiting-upload; automatic retry disabled', startedAt: new Date().toISOString(), attempt: 1, waitedSeconds: 0 },
    ])
    render(<RecoveryStatus recordingId="rec-both" onOpen={vi.fn()} />)
    expect(await screen.findByText(/depleted credit.*did not confirm receipt/)).toBeTruthy()
    mount('rec-both')
    expect(await screen.findByText('Gemini billing needs attention')).toBeTruthy()
    expect(await screen.findByText('Audio receipt unconfirmed')).toBeTruthy()
  })
  it('shows billing action on 402 evidence', async () => {
    attempts.mockResolvedValue([{ engine: 'gemini', outcome: 'failed', message: 'HTTP 402', startedAt: new Date().toISOString(), attempt: 1, waitedSeconds: 0 }])
    mount(); expect(await screen.findByText('View billing details')).toBeTruthy()
  })
})

it('recovers the verified saved transcript through its exact job and revision without retrying ASR', async () => {
  const completedRemote = { jobId: 'abeaab10-d552-419a-8ca2-e102306fb8ae', expectedRevision: 9, model: 'fixture' }
  check.mockResolvedValue({ success: true, data: { recordingId: 'rec-1',
    decision: { ...decision, action: 'reconcile-remote' }, canRetry: false, completedRemote } })
  recoverCompleted.mockResolvedValue({ success: true, data: { recordingId: 'rec-1',
    jobId: completedRemote.jobId, status: 'recovered' } })
  mount()
  fireEvent.click(screen.getByRole('button', { name: 'Check current route' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Recover saved transcript' }))
  expect(await screen.findByText(/Transcript recovered/)).toBeInTheDocument()
  expect(recoverCompleted).toHaveBeenCalledExactlyOnceWith({ recordingId: 'rec-1',
    jobId: completedRemote.jobId, expectedRevision: 9 })
  expect(retry).not.toHaveBeenCalled()
})

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { InterruptedRemoteJobs } from '../InterruptedRemoteJobs'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

it('asks for the exact retained job, then reports uncertain responses without requesting it again', async () => {
  const job = { recordingId: 'rec', jobId: 'job', recordingName: 'Fixture.wav', model: 'test-asr',
    revision: 4, recoveryExpiresAt: Date.now() + 60_000 }
  const list = vi.fn().mockResolvedValueOnce({ success: true, data: [job] })
    .mockResolvedValue({ success: true, data: [{ ...job, revision: null, unavailableReason: 'Checking the existing job' }] })
  const recover = vi.fn().mockResolvedValue({ success: true, data: { jobId: 'job', status: 'reconciling' } })
  vi.stubGlobal('electronAPI', { recordings: { listInterruptedRemoteJobs: list, recoverInterruptedRemoteJob: recover } })
  render(<InterruptedRemoteJobs />)

  fireEvent.click(await screen.findByRole('button', { name: 'Review recovery' }))
  expect(recover).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Resume retained job' }))
  expect(await screen.findByText(/host response was inconclusive/)).toBeInTheDocument()
  expect(await screen.findByText(/Checking the existing job/)).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: /recovery/ })).toBeNull()
  expect(recover).toHaveBeenCalledExactlyOnceWith({ recordingId: 'rec', jobId: 'job', expectedRevision: 4 })
})

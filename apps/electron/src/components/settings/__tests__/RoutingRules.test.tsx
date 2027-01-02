import { expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import {
  evaluateTranscriptionRouting,
  LIVE_ROUTING_MODEL,
  ROUTING_MODELS,
  type RoutingRule,
  type RoutingSample
} from '@/shared/transcription-routing'
import { RoutingRules } from '../RoutingRules'

const firstRule: RoutingRule = {
  id: 'first', name: 'Recordings', input: 'recorded', audio: 'any', language: 'any',
  minDurationSeconds: 0, model: ROUTING_MODELS[0], busy: 'wait',
  allowCloudFallback: false, preserveStereo: true
}

function setup(rules: RoutingRule[] = []) {
  const recordings = {
    getRoutingPolicy: vi.fn().mockResolvedValue({ success: true, data: { version: 1, rules } }),
    saveRoutingPolicy: vi.fn(async (saved: RoutingRule[]) => ({
      success: true, data: { version: 1, rules: saved }
    })),
    simulateRouting: vi.fn(async (request: { rules: RoutingRule[]; sample: RoutingSample }) => ({
      success: true, data: evaluateTranscriptionRouting(request.rules, request.sample)
    }))
  }
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { recordings } })
  render(<RoutingRules level="Essential" onLevelChange={() => {}} />)
  return recordings
}

it('discards a late simulation result when the sample changes while it is pending', async () => {
  let resolve!: (value: unknown) => void
  const pending = new Promise(r => { resolve = r })
  const recordings = setup()
  recordings.simulateRouting.mockReturnValueOnce(pending as ReturnType<typeof recordings.simulateRouting>)
  await screen.findByText('Published policy loaded.')

  fireEvent.click(screen.getByRole('button', { name: 'Run simulation' }))
  expect(screen.getByRole('button', { name: 'Running simulation…' })).toBeDisabled()
  fireEvent.change(screen.getByLabelText('Duration (seconds)'), { target: { value: '120' } })
  await act(async () => {
    resolve({ success: true, data: { action: 'remote', reason: 'Old result', ruleName: null, model: null } })
    await pending
  })
  expect(screen.queryByText('Old result')).toBeNull()
  expect(screen.getByRole('button', { name: 'Run simulation' })).toBeEnabled()
})

it('shows simulation errors alongside the sample', async () => {
  const recordings = setup()
  recordings.simulateRouting.mockRejectedValueOnce(new Error('Invalid scenario'))
  await screen.findByText('Published policy loaded.')

  fireEvent.click(screen.getByRole('button', { name: 'Run simulation' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('Simulation failed.')
})

it('uses draft priority in the simulation and publishes only on request', async () => {
  const secondRule: RoutingRule = { ...firstRule, id: 'second', name: 'Spanish first', language: 'es' }
  const recordings = setup([firstRule, secondRule])
  await screen.findByText('Published policy loaded.')

  fireEvent.click(screen.getByRole('button', { name: 'Edit Spanish first' }))
  const edit = screen.getByRole('form', { name: 'Edit rule' })
  expect(screen.getByRole('button', { name: 'Run simulation' })).toBeDisabled()
  expect(within(edit).getByLabelText('Name')).toHaveValue('Spanish first')
  fireEvent.click(screen.getByRole('button', { name: 'Move up' }))
  fireEvent.click(screen.getByRole('button', { name: 'Save draft rule' }))
  fireEvent.change(screen.getByLabelText('Sample language'), { target: { value: 'es' } })
  fireEvent.change(screen.getByLabelText('Sample audio'), { target: { value: 'stereo' } })
  fireEvent.change(screen.getByLabelText('Remote computer state'), { target: { value: 'ready' } })
  fireEvent.click(screen.getByLabelText('Model capability validated'))
  fireEvent.click(screen.getByRole('button', { name: 'Run simulation' }))

  expect(await screen.findByText('Run on the paired computer')).toBeInTheDocument()
  expect(recordings.simulateRouting).toHaveBeenCalledWith({
    rules: [secondRule, firstRule],
    sample: expect.objectContaining({ language: 'es', audio: 'stereo', host: 'ready', capabilityReady: true })
  })
  expect(recordings.saveRoutingPolicy).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Publish rules' }))
  expect(await screen.findByText('Policy published.')).toBeInTheDocument()
  expect(recordings.saveRoutingPolicy).toHaveBeenCalledWith([secondRule, firstRule])
})

it('discards unsaved field and priority changes', async () => {
  const secondRule = { ...firstRule, id: 'second', name: 'Spanish recordings' }
  const recordings = setup([firstRule, secondRule])
  await screen.findByText('Published policy loaded.')

  fireEvent.click(screen.getByRole('button', { name: 'Edit Recordings' }))
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Temporary name' } })
  fireEvent.click(screen.getByRole('button', { name: 'Move down' }))
  fireEvent.click(screen.getByRole('button', { name: 'Discard' }))

  expect(screen.getByRole('button', { name: 'Publish rules' })).toBeDisabled()
  fireEvent.click(screen.getByRole('button', { name: 'Run simulation' }))
  expect(await screen.findByText('Capability unavailable')).toBeInTheDocument()
  expect(recordings.simulateRouting).toHaveBeenCalledWith({
    rules: [firstRule, secondRule],
    sample: expect.objectContaining({ durationSeconds: null })
  })
})

it('shows the live engine and keeps cloud controls scoped to recordings', async () => {
  setup([firstRule])
  await screen.findByText('Published policy loaded.')

  fireEvent.click(screen.getByRole('button', { name: 'Edit Recordings' }))
  const edit = screen.getByRole('form', { name: 'Edit rule' })
  expect(within(edit).getByLabelText('Cloud alternative')).toBeVisible()
  fireEvent.change(within(edit).getByLabelText('Input'), { target: { value: 'live' } })
  expect(within(edit).getByLabelText('Engine')).toHaveValue(LIVE_ROUTING_MODEL)
  expect(within(edit).queryByLabelText('Cloud alternative')).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Save draft rule' }))
  fireEvent.change(screen.getByLabelText('Sample input'), { target: { value: 'live' } })
  expect(screen.queryByLabelText('Sample cloud state')).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Run simulation' }))
  expect(await screen.findByText('Capability unavailable')).toBeInTheDocument()
})

it('stages new and removed rules and publishes the resulting policy', async () => {
  const recordings = setup([firstRule])
  await screen.findByText('Published policy loaded.')

  fireEvent.click(screen.getByRole('button', { name: 'New rule' }))
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'New meeting rule' } })
  fireEvent.change(screen.getByLabelText('Minimum duration (seconds)'), { target: { value: '120' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save draft rule' }))
  fireEvent.click(screen.getByRole('button', { name: 'Edit Recordings' }))
  fireEvent.click(screen.getByRole('button', { name: 'Remove' }))

  expect(screen.queryByRole('button', { name: 'Edit Recordings' })).not.toBeInTheDocument()
  expect(recordings.saveRoutingPolicy).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Publish rules' }))
  expect(await screen.findByText('Policy published.')).toBeInTheDocument()
  expect(recordings.saveRoutingPolicy).toHaveBeenCalledWith([
    expect.objectContaining({ name: 'New meeting rule', minDurationSeconds: 120 })
  ])
})

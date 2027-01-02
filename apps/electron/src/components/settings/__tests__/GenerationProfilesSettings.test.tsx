import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { describe, it, expect, vi } from 'vitest'
import { GenerationProfilesSettings } from '../GenerationProfilesSettings'
import { GENERATION_PROFILE_MODELS, type GenerationProfilesState } from '@/shared/generation-profiles'

const speed = { profile: 'speed' as const, model: GENERATION_PROFILE_MODELS.speed, modelVersion: 'fixture-speed' }
const precision = {
  profile: 'precision' as const, model: GENERATION_PROFILE_MODELS.precision, modelVersion: 'fixture-precision'
}

function setup(state: GenerationProfilesState) {
  const setGenerationProfile = vi.fn().mockResolvedValue({ success: true })
  window.electronAPI = {
    modelHost: { generationProfiles: vi.fn().mockResolvedValue(state), setGenerationProfile },
  } as unknown as typeof window.electronAPI
  render(<GenerationProfilesSettings />)
  return setGenerationProfile
}

describe('GenerationProfilesSettings', () => {
  it('shows an authorized automatic choice and tests it without creating a pin', async () => {
    const save = setup({ selections: {}, available: { speed, precision },
      preferred: { summary: { preference: 'accuracy', binding: precision },
        timeline: { preference: 'memory' } } })
    const testGeneration = vi.fn().mockResolvedValue({ model: precision.model, durationMs: 430 })
    window.electronAPI.modelHost.testGeneration = testGeneration
    expect(await screen.findByText('Automatic choice · Precision · Muse-Glimmer')).toBeVisible()
    expect(screen.getByText('Waiting for a compatible verified model on the paired computer.')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Test preferred model' }))
    expect(await screen.findByText(/Verified mrfakename/)).toBeVisible()
    expect(testGeneration).toHaveBeenCalledWith('summary')
    expect(save).not.toHaveBeenCalled()
  })

  it('changes one task while retaining another task’s selected profile', async () => {
    const save = setup({ selections: { graphExtract: precision }, available: { speed, precision } })
    const summaries = await screen.findByRole('combobox', { name: 'Recording summaries' })
    expect(summaries).toHaveValue('')

    fireEvent.change(summaries, { target: { value: 'speed' } })

    await waitFor(() => expect(summaries).toHaveValue('speed'))
    expect(save).toHaveBeenCalledExactlyOnceWith({ task: 'summary', binding: speed })
    expect(screen.getByRole('combobox', { name: 'Knowledge graph extraction' })).toHaveValue('precision')
  })

  it('shows benchmark results only for the measured revision of each selected model', async () => {
    const measuredSpeed = {
      ...speed,
      modelVersion: 'f0341d188c5a9b7b1189705216afc071a94646c7:UD-IQ2_XS:llama-b4db4ebf8'
    }
    const measuredPrecision = {
      ...precision,
      modelVersion: '765cb7ae2727d12af19b7b1ab97ff3bab1cf8e64:INT4-Q4_K:llama-b4db4ebf8'
    }
    const save = setup({ selections: {}, available: { speed: measuredSpeed, precision: measuredPrecision } })
    const summaries = await screen.findByRole('combobox', { name: 'Recording summaries' })
    expect(screen.queryByText(/measured on this model version/)).not.toBeInTheDocument()
    expect(screen.queryByText(/Code generation ·/)).not.toBeInTheDocument()

    fireEvent.change(summaries, { target: { value: 'speed' } })
    expect(await screen.findByText(/125 tokens\/s/)).toBeVisible()
    expect(screen.getByText(/25\/30 Python execution predictions/)).toBeVisible()
    expect(screen.getByText('Code generation · 12/30 problems solved · 33/81 public examples passed')).toBeVisible()
    expect(screen.getByText(/23\/24 correct simulated calls/)).toBeVisible()
    expect(save).toHaveBeenLastCalledWith({ task: 'summary', binding: measuredSpeed })

    fireEvent.change(summaries, { target: { value: 'precision' } })
    expect(await screen.findByText(/47 tokens\/s/)).toBeVisible()
    expect(screen.getByText(/30\/30 Python execution predictions/)).toBeVisible()
    expect(screen.getByText('Code generation · 19/30 problems solved · 53/81 public examples passed')).toBeVisible()
    expect(screen.getByText(/22\/24 correct simulated calls/)).toBeVisible()
    expect(screen.queryByText(/125 tokens\/s/)).not.toBeInTheDocument()
    expect(screen.queryByText('Code generation · 12/30 problems solved · 33/81 public examples passed')).not.toBeInTheDocument()
    expect(save).toHaveBeenLastCalledWith({ task: 'summary', binding: measuredPrecision })
  })

  it('omits results when the selected model has a different revision', async () => {
    setup({ selections: { summary: speed }, available: { speed } })
    expect(await screen.findByRole('combobox', { name: 'Recording summaries' })).toHaveValue('speed')
    expect(screen.queryByText(/measured on this model version/)).not.toBeInTheDocument()
    expect(screen.queryByText(/Code generation ·/)).not.toBeInTheDocument()
  })

  it('can clear a saved profile when no paired models are available', async () => {
    const save = setup({ selections: { summary: speed }, available: {} })
    const summaries = await screen.findByRole('combobox', { name: 'Recording summaries' })
    expect(summaries).toHaveValue('stale')

    fireEvent.change(summaries, { target: { value: '' } })

    await waitFor(() => expect(summaries).toHaveValue(''))
    expect(save).toHaveBeenCalledExactlyOnceWith({ task: 'summary', binding: null })
  })
})

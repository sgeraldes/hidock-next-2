import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { COHERE_V2_ASR } from '../src/asr-catalog.mjs'
import { runAsr } from '../src/asr.mjs'

vi.mock('../src/diarize.mjs', async importOriginal => ({
  ...await importOriginal(), runDiarization: vi.fn((_audio, options) => ({ ...options, segments: [] })),
}))

describe('Cohere Transcribe 2 dispatch', () => {
  it.each(Object.entries(COHERE_V2_ASR))('uses the isolated local checkpoint for %s', async (model, entry) => {
    const result = await runAsr('sample.wav', { model, hostRoot: 'fixture', workerPath: 'worker.py' })
    const args = result.workerArgs('normalized.wav')
    expect(args[0]).toMatch(/cohere_v2_asr_worker\.py$/)
    expect(args.slice(1)).toEqual(['--audio', 'normalized.wav', '--model', model,
      '--language', 'auto', '--worker-dir', '.', '--model-dir', join('fixture', 'models', entry.directory),
      '--site-dir', join('fixture', 'runtime', 'asr-cohere-v2', 'site')])
  })

  it('keeps the old Cohere model on the original runtime and default language', () => {
    const result = runAsr('sample.wav', { model: 'CohereLabs/cohere-transcribe-03-2026', workerPath: 'worker.py' })
    const args = result.workerArgs('normalized.wav')
    expect(args[0]).toMatch(/[\\/]asr_worker\.py$/)
    expect(args).toContain('es')
    expect(args).not.toContain('--site-dir')
  })
})

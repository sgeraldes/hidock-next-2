import { describe, expect, it, vi } from 'vitest'
import { composeAsrDiarization, enrichAsrDiarization } from '../src/asr-diarization.mjs'
import { mergeChannelResults } from '../src/asr-channels.mjs'
import { NATIVE_DIARIZATION_MODEL } from '../src/native-diarization.mjs'

const native = NATIVE_DIARIZATION_MODEL
const pyannote = 'pyannote/speaker-diarization-3.1'
const word = (start, end, value) => ({ start, end, word: value })
const turn = (start, end, speaker) => ({ start, end, speaker })
const a = 'SPEAKER_00'
const b = 'SPEAKER_01'
const row = { start: 0, end: 4, speaker: 'Speaker unresolved',
  text: 'Hola mundo', timestampSource: 'model-word-timestamps',
  words: [word(0, 1, 'Hola'), word(3, 4, 'mundo')] }
const transcript = { model: 'CohereLabs/cohere-transcribe-2.0-nano',
  text: row.text, segments: [row], modelVersion: 'fixture' }
const evidence = (model = native) => ({ model, modelVersion: 'fixture', device: 'cuda',
  segments: [turn(0, 1.5, a), turn(2.5, 4, b)] })
const options = { asrDiarizationModels: [native, pyannote], timeoutMs: 10000 }

describe('Cohere acoustic diarization', () => {
  it('splits strictly aligned text at acoustic speaker changes and preserves the model word clock', () => {
    const result = composeAsrDiarization(transcript, evidence())
    expect(result.text).toBe(transcript.text)
    expect(result.diarizationSegments).toEqual(evidence().segments)
    expect(result.segments).toMatchObject([
      { speaker: a, speakerAttribution: 'acoustic', speakerScope: 'recording',
        text: 'Hola', start: 0, end: 1, words: [row.words[0]], timestampSource: row.timestampSource },
      { speaker: b, text: 'mundo', start: 3, end: 4, words: [row.words[1]] },
    ])
    expect(result.speakerEmbeddingsAvailable).toBe(false)
  })

  it.each(['overlap', 'unaligned'])('keeps the exact original text and timing for %s', mode => {
    const input = mode === 'unaligned'
      ? { ...transcript, segments: [{ ...row, words: [word(0, 1, 'different'), row.words[1]] }] } : transcript
    const acoustic = mode === 'overlap'
      ? { ...evidence(), segments: [turn(0, 4, a), turn(0.5, 4, b)] } : evidence()
    const result = composeAsrDiarization(input, acoustic)
    expect(result.segments).toMatchObject([{ ...input.segments[0], speakerAttribution: 'unresolved',
      speakerAssignment: 'unresolved-mixed-acoustic-clusters', acousticTurns: acoustic.segments }])
    expect(result.diarizationUnavailableSegments).toBe(0)
  })

  it('counts uncovered segments without assigning them a speaker', () => {
    const result = composeAsrDiarization(transcript, { ...evidence(), segments: [turn(5, 7, b)] })
    expect(result).toMatchObject({ diarizationStatus: 'degraded', diarizationUnavailableSegments: 1,
      segments: [{ ...row, speakerAttribution: 'unresolved', speakerConfidence: 0, diarizationStatus: 'unavailable' }] })
  })

  it('assigns confident words and retains ambiguous neighbors and punctuation', () => {
    const segment = { ...row, text: 'Hola, mundo.' }
    const result = composeAsrDiarization({ ...transcript, segments: [segment] },
      { ...evidence(), segments: [turn(0, 4, a), turn(2.5, 4, b)] })
    expect(result.segments).toMatchObject([
      { text: 'Hola,', speaker: a },
      { text: 'mundo.', speaker: 'Speaker unresolved' },
    ])
  })

  it('uses the validated native model first and falls back after a failure', async () => {
    const runNative = vi.fn().mockRejectedValue(new Error('backend failed'))
    const runPyannote = vi.fn().mockResolvedValue(evidence(pyannote))
    const result = await enrichAsrDiarization('channel-1.wav', transcript, options, runNative, runPyannote)
    expect(runNative).toHaveBeenCalledWith('channel-1.wav', expect.objectContaining({ model: native }))
    expect(runPyannote).toHaveBeenCalledWith('channel-1.wav', expect.objectContaining({ model: pyannote, fallbackModel: pyannote }))
    expect(result.diarizationModel).toBe(pyannote)
  })

  it('rejects cancellation and keeps transcript timing when the optional model fails', async () => {
    const abort = new AbortController()
    const fallback = vi.fn()
    const runNative = vi.fn(async () => { abort.abort(); return evidence() })
    await expect(enrichAsrDiarization('input.wav', transcript, { ...options, signal: abort.signal },
      runNative, fallback)).rejects.toThrow('cancelled')
    expect(fallback).not.toHaveBeenCalled()
    const bad = vi.fn().mockResolvedValue({ ...evidence(), segments: [turn(0, 4, 'Alice')] })
    const result = await enrichAsrDiarization('input.wav', transcript, { ...options, asrDiarizationModels: [native] }, bad)
    expect(result).toMatchObject({ diarizationStatus: 'degraded', diarizationUnavailableReason: 'diarizer-failed',
      segments: [{ ...row, speakerAttribution: 'unresolved', speakerConfidence: 0 }] })
  })

  it('keeps overlapping stereo timestamps and recording-local clusters of both channels', () => {
    const result = composeAsrDiarization(transcript, evidence())
    const merged = mergeChannelResults([{ sourceChannel: 0, result }, { sourceChannel: 1, result }],
      { durationSeconds: 4, channels: 2, sourceSha256: 'a'.repeat(64) }, [])
    expect(merged.diarizationStatus).toBe('recording-channel-scoped-clusters')
    expect(merged.segments.map(row => [row.start, row.end, row.speaker, row.speakerScope])).toEqual([
      [0, 1, `ch0:${a}`, 'recording-channel'], [0, 1, `ch1:${a}`, 'recording-channel'],
      [3, 4, `ch0:${b}`, 'recording-channel'], [3, 4, `ch1:${b}`, 'recording-channel'],
    ])
    expect(merged.channelResults[1].diarizationSegments).toEqual([
      turn(0, 1.5, `ch1:${a}`), turn(2.5, 4, `ch1:${b}`),
    ])
  })
})

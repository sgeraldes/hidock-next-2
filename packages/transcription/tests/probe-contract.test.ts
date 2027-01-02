import { describe, expect, it } from 'vitest'
import { NoSpeechDetectedError } from '../src/engines/engine-interface.js'
import {
  ProbeInconclusiveError,
  classifyProbeProviderResult,
  createValidatedNoWordsProof,
  isExplicitNoWordsTranscriptJson,
  probeContextIdentity,
  type ProbeNoWordsSchema,
  type TranscriptionProbeContext,
} from '../src/probe-contract.js'

const baseContext: TranscriptionProbeContext = {
  sourceSha256: 'a'.repeat(64),
  channelIndex: 0,
  sampleRate: 16000,
  sampleStart: 0,
  sampleEnd: 240000,
  windowStart: 12.5,
  windowEnd: 27.5,
  provider: 'gemini',
  model: 'gemini-3.8-flash',
  execution: 'cloud',
  language: 'es',
  version: 1,
}

function validNoWordsError(
  context = baseContext,
  schema: ProbeNoWordsSchema = 'gemini-generate-content-transcript-v1'
): NoSpeechDetectedError {
  return new NoSpeechDetectedError(
    'Provider explicitly returned no words',
    createValidatedNoWordsProof(context, schema)
  )
}

describe('probe provider contract', () => {
  it('keeps identical clip bytes distinct across every source, channel, window, and route field', () => {
    const identity = probeContextIdentity(baseContext)
    const variants: TranscriptionProbeContext[] = [
      { ...baseContext, sourceSha256: 'b'.repeat(64) },
      { ...baseContext, channelIndex: 1 },
      { ...baseContext, sampleRate: 8000 },
      { ...baseContext, sampleStart: 16000, sampleEnd: 256000 },
      { ...baseContext, sampleEnd: 256000 },
      { ...baseContext, windowStart: 13.5, windowEnd: 28.5 },
      { ...baseContext, windowEnd: 28.5 },
      { ...baseContext, provider: 'remote-worker' },
      { ...baseContext, model: 'gemini-3.5-transcribe' },
      { ...baseContext, execution: 'remote-worker' },
      { ...baseContext, language: 'en' },
      { ...baseContext, version: 2 },
    ]
    expect(new Set(variants.map(probeContextIdentity)).size).toBe(variants.length)
    expect(variants.map(probeContextIdentity)).not.toContain(identity)
  })

  it('returns a words outcome from canonical text without fabricating timing or source metadata', () => {
    expect(classifyProbeProviderResult('palabra', undefined, baseContext)).toEqual({ kind: 'words' })
    expect(classifyProbeProviderResult([{ text: 'palabra' }], undefined, baseContext)).toEqual({ kind: 'words' })
    expect(classifyProbeProviderResult(
      [{ text: 'palabra', startTime: 0.25, endTime: 0.75 }], undefined, baseContext
    )).toEqual({ kind: 'words' })
  })

  it('requires valid supplied timing and rejects malformed or non-word segments', () => {
    for (const result of [
      '',
      '   ',
      '...',
      [],
      [{ text: '...', startTime: 0, endTime: 1 }],
      [{ text: 'palabra', startTime: 2, endTime: 1 }],
      [{ text: 'palabra', startTime: 0, endTime: Number.NaN }],
      [{ text: 'palabra', startTime: null, endTime: 1 }],
      [{ text: 3 }],
    ]) {
      expect(() => classifyProbeProviderResult(result, undefined, baseContext)).toThrow(ProbeInconclusiveError)
    }
  })

  it('accepts only a context-bound explicit provider proof as valid no-words', () => {
    const error = validNoWordsError()
    expect(classifyProbeProviderResult([], error, baseContext)).toMatchObject({
      kind: 'valid-no-words',
      proof: { provider: 'gemini', model: baseContext.model, schema: 'gemini-generate-content-transcript-v1' },
    })
    expect((classifyProbeProviderResult([], error, baseContext) as { kind: string }).kind).toBe('valid-no-words')
  })

  it('supports a different configured provider only with its explicit schema proof', () => {
    const remoteContext: TranscriptionProbeContext = {
      ...baseContext,
      provider: 'local-asr',
      model: 'voice',
      execution: 'remote',
    }
    const error = validNoWordsError(remoteContext, 'remote-worker-transcription-result-v1')
    expect(classifyProbeProviderResult('', error, remoteContext)).toMatchObject({
      kind: 'valid-no-words',
      proof: { provider: 'local-asr', model: 'voice', schema: 'remote-worker-transcription-result-v1' },
    })
  })

  it('accepts only the exact completed-schema empty transcript shape', () => {
    expect(isExplicitNoWordsTranscriptJson('{"hasSpeech":false,"segments":[]}')).toBe(true)
    for (const payload of [
      '',
      '[NO_SPEECH]',
      '{"hasSpeech":false}',
      '{"segments":[]}',
      '{"hasSpeech":"false","segments":[]}',
      '{"hasSpeech":true,"segments":[]}',
      '{"hasSpeech":false,"segments":[{"content":"word"}]}',
      '{"hasSpeech":false,"segments":[],"extra":true}',
      '{bad json}',
    ]) {
      expect(isExplicitNoWordsTranscriptJson(payload)).toBe(false)
    }
  })

  it('rejects proof reuse across source, channel, selected frames, windows, and provider route', () => {
    const error = validNoWordsError()
    const variants: TranscriptionProbeContext[] = [
      { ...baseContext, sourceSha256: 'b'.repeat(64) },
      { ...baseContext, channelIndex: 1 },
      { ...baseContext, sampleStart: 16000, sampleEnd: 256000 },
      { ...baseContext, windowStart: 13.5, windowEnd: 28.5 },
      { ...baseContext, provider: 'remote-worker' },
      { ...baseContext, model: 'gemini-3.5-transcribe' },
      { ...baseContext, execution: 'remote-worker' },
      { ...baseContext, language: 'en' },
      { ...baseContext, version: 2 },
    ]
    for (const context of variants) {
      expect(() => classifyProbeProviderResult([], error, context)).toThrow(ProbeInconclusiveError)
    }
  })

  it('treats generic no-speech errors, timeouts, malformed responses, and empty results as inconclusive', () => {
    const failures = [
      new NoSpeechDetectedError(),
      new Error('Request timed out'),
      new Error('Malformed JSON provider response'),
      new Error('Unsupported provider route'),
    ]
    for (const error of failures) {
      expect(() => classifyProbeProviderResult([], error, baseContext)).toThrow(ProbeInconclusiveError)
    }
    expect(() => classifyProbeProviderResult([], undefined, baseContext)).toThrow(ProbeInconclusiveError)
    expect(() => classifyProbeProviderResult('', undefined, baseContext)).toThrow(ProbeInconclusiveError)
    expect(() => createValidatedNoWordsProof(baseContext, 'local-asr-cli-transcript-v1')).toThrow(TypeError)
    expect(() => createValidatedNoWordsProof(
      baseContext,
      'unknown-transcript-schema-v1' as ProbeNoWordsSchema
    )).toThrow(TypeError)
  })

  it('disables automatic retries for inconclusive probe outcomes and retains the cause', () => {
    let thrown: unknown
    try {
      classifyProbeProviderResult([], new Error('connection lost'), baseContext)
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(ProbeInconclusiveError)
    expect((thrown as ProbeInconclusiveError).automaticRetryAllowed).toBe(false)
    expect((thrown as ProbeInconclusiveError).cause).toBeInstanceOf(Error)
  })
})

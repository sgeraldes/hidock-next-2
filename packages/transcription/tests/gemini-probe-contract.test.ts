import { beforeEach, describe, expect, it, vi } from 'vitest'

const mockGenerateContentStream = vi.fn()

vi.mock('@google/genai', () => {
  class GoogleGenAI {
    models = { generateContentStream: mockGenerateContentStream }
    interactions = { create: vi.fn() }
    files = { upload: vi.fn(), get: vi.fn(), delete: vi.fn() }
  }
  return {
    GoogleGenAI,
    FileState: { PROCESSING: 'PROCESSING', ACTIVE: 'ACTIVE', FAILED: 'FAILED' },
    ThinkingLevel: { MINIMAL: 'MINIMAL' },
    Type: { OBJECT: 'OBJECT', ARRAY: 'ARRAY', STRING: 'STRING', BOOLEAN: 'BOOLEAN' },
  }
})

import { GeminiEngine } from '../src/engines/gemini-engine.js'
import { NoSpeechDetectedError } from '../src/engines/engine-interface.js'
import { probeContextIdentity, type TranscriptionProbeContext } from '../src/probe-contract.js'

const clip = Buffer.alloc(16000 * 2)
const context: TranscriptionProbeContext = {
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

function stream(text: string, finishReason = 'STOP') {
  return (async function* () {
    yield { text, candidates: [{ finishReason }] }
  })()
}

async function collect<T>(iter: AsyncIterable<T>): Promise<T[]> {
  const result: T[] = []
  for await (const item of iter) result.push(item)
  return result
}

describe('Gemini probe response and checkpoint identity', () => {
  beforeEach(() => vi.resetAllMocks())

  it('attaches context-bound no-words proof only to the exact complete schema response', async () => {
    mockGenerateContentStream.mockResolvedValue(stream('{"hasSpeech":false,"segments":[]}'))
    const engine = new GeminiEngine({ apiKey: 'x', model: context.model })
    const error = await collect(engine.transcribe(clip, { source: 'mic', probeContext: context }))
      .then(() => undefined, reason => reason)

    expect(error).toBeInstanceOf(NoSpeechDetectedError)
    expect(error.probeNoWordsProof).toEqual({
      kind: 'validated-provider-no-words',
      provider: 'gemini',
      model: context.model,
      schema: 'gemini-generate-content-transcript-v1',
      contextIdentity: probeContextIdentity(context),
    })
  })

  it('leaves sentinel, malformed, contradictory, and incomplete empty responses without proof', async () => {
    for (const rawText of [
      '[NO_SPEECH]',
      '{"hasSpeech":false}',
      '{"hasSpeech":false,"segments":[{"content":"palabra"}]}',
      '{"hasSpeech":false,"segments":[],"extra":true}',
    ]) {
      mockGenerateContentStream.mockResolvedValue(stream(rawText))
      const engine = new GeminiEngine({ apiKey: 'x', model: context.model })
      const error = await collect(engine.transcribe(clip, { source: 'mic', probeContext: context }))
        .then(() => undefined, reason => reason)
      expect(error).toBeInstanceOf(NoSpeechDetectedError)
      expect(error.probeNoWordsProof).toBeUndefined()
    }
  })

  it('namespaces checkpoints by source and exact window for identical clip bytes', async () => {
    const keys: string[] = []
    const checkpoints = {
      async execute<T>(key: string, request: () => Promise<T>): Promise<T> {
        keys.push(key)
        return request()
      },
    }
    mockGenerateContentStream.mockImplementation(async () => stream('[00:00] Speaker 1: Hola'))
    const contexts: TranscriptionProbeContext[] = [
      context,
      { ...context, windowStart: 27.5, windowEnd: 42.5, sampleStart: 240000, sampleEnd: 480000 },
      { ...context, channelIndex: 1 },
      { ...context, sourceSha256: 'b'.repeat(64) },
      { ...context, model: 'gemini-3.8-flash-preview' },
      { ...context, execution: 'remote-worker' },
      { ...context, language: 'en' },
      { ...context, version: 2 },
    ]
    for (const probeContext of contexts) {
      const engine = new GeminiEngine({ apiKey: 'x', model: probeContext.model, checkpoints })
      await collect(engine.transcribe(clip, { source: 'mic', probeContext }))
    }
    expect(keys).toHaveLength(contexts.length)
    expect(new Set(keys).size).toBe(keys.length)
  })
})

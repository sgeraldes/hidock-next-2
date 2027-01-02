// @vitest-environment node
import { expect, it } from 'vitest'
import { join } from 'node:path'
import { needsFileAsrReview, rankAdvertisedFileAsr, resolveLocalFileDictionary, verifyRequiredWordTimes } from '../file-asr-options'
import { resolveAudioRoute } from '../audio-execution-route'

const parakeet = 'nvidia/parakeet-tdt-0.6b-v3'
const nemotron = 'nvidia/nemotron-3.5-asr-streaming-0.6b'
const cohere = 'CohereLabs/cohere-transcribe-2.0'
const audio8 = 'Edge0/Audio8-ASR-Infinite'

it('keeps qualified compatible host order and omits known incompatible language and timing routes', () => {
  expect(rankAdvertisedFileAsr({ models: [audio8, parakeet, nemotron, 'fake'], language: 'es' })).toEqual([parakeet, nemotron])
  expect(rankAdvertisedFileAsr({ models: [parakeet, nemotron, cohere], requireWordTimes: true })).toEqual([nemotron, cohere])
})

it('uses measured comparable speed only when every competing engine has evidence', () => {
  const models = [parakeet, nemotron]
  const measurements = [
    { model: parakeet, wallSeconds: 4, audioSeconds: 20 }, { model: parakeet, wallSeconds: 6, audioSeconds: 30 },
    { model: nemotron, wallSeconds: 2, audioSeconds: 20 }, { model: nemotron, wallSeconds: 2, audioSeconds: 30 },
  ]
  expect(rankAdvertisedFileAsr({ models, ranking: 'latency', measurements })).toEqual([nemotron, parakeet])
  expect(rankAdvertisedFileAsr({ models, ranking: 'latency', measurements: measurements.slice(0, 3) })).toEqual(models)
})

it('selects the compatible qualified published engine without replacing a pin', async () => {
  const fetchFn = (async () => Response.json({ protocolVersion: 1, stages: ['transcription'],
    asrModels: [parakeet, cohere], models: [parakeet, cohere], defaultAsrModel: parakeet })) as typeof fetch
  const input = { provider: 'remote-worker', language: 'es', requireWordTimes: true, geminiModel: 'fixture',
    base: 'http://127.0.0.1:5678', token: 'fixture pair' }
  expect(await resolveAudioRoute(input, fetchFn)).toMatchObject({ execution: 'remote', model: cohere })
  await expect(resolveAudioRoute({ ...input, remoteAsrModel: parakeet }, fetchFn))
    .rejects.toThrow('Required word timestamps')
})

it('validates native word time evidence for all nonempty segments without estimating timings', () => {
  const segment = { text: 'Hello there', start: 1, end: 2, timestampSource: 'model-word-timestamps',
    words: [{ start: 1, end: 1.4, word: 'Hello' }, { start: 1.45, end: 2, word: 'there' }] }
  expect(() => verifyRequiredWordTimes(JSON.stringify([segment]))).not.toThrow()
  expect(() => verifyRequiredWordTimes(JSON.stringify([segment, { ...segment, words: [] }]))).toThrow('native word timestamps')
  expect(() => verifyRequiredWordTimes(JSON.stringify([{ ...segment, words: segment.words.slice(0, 1) }]))).toThrow()
  expect(() => verifyRequiredWordTimes(JSON.stringify([{ ...segment, timestampSource: 'audio-window' }]))).toThrow()
  expect(() => verifyRequiredWordTimes(JSON.stringify([{ ...segment, words: [{ start: 1.2, end: 3, word: 'Hello' }] }]))).toThrow()
})

it('uses local dictionary paths and clears inherited vocabulary when the user requests none', () => {
  const base = { directory: 'model-root', inherited: 'legacy.txt' }
  expect(resolveLocalFileDictionary(base)).toBe(join('model-root', 'legacy.txt'))
  expect(resolveLocalFileDictionary({ ...base, mode: 'none' })).toBe('')
  expect(resolveLocalFileDictionary({ ...base, mode: 'meeting-project' })).toBe('')
  expect(resolveLocalFileDictionary({ ...base, configured: 'explicit.txt', mode: 'dictionary' }, () => true))
    .toBe(join('model-root', 'explicit.txt'))
  expect(() => resolveLocalFileDictionary({ ...base, mode: 'dictionary' }, () => false)).toThrow('readable custom dictionary')
})

it('flags structural transcript risks for review without treating an absent verdict as low confidence', () => {
  expect(needsFileAsrReview({ timestampsFailed: false })).toBe(false)
  expect(needsFileAsrReview({ timestampsFailed: false, validity: 'doubtful' })).toBe(true)
  expect(needsFileAsrReview({ timestampsFailed: true, validity: 'valid' })).toBe(true)
})

// @vitest-environment node
import { createHash } from 'crypto'
import { expect, it, vi } from 'vitest'

vi.mock('../config', () => ({ getConfig: vi.fn() }))
vi.mock('../database', () => ({
  createProcessingRun: vi.fn(), completeProcessingRun: vi.fn(), failProcessingRun: vi.fn(),
  getTranscriptByRecordingId: vi.fn(), getDatabase: vi.fn(), queryOne: vi.fn(), queryAll: vi.fn(), run: vi.fn()
}))

import { getCompletedRemoteJob, validateCompletedRemoteJob, validateOriginalStereoJob, type CompletedRemoteJob, type CompletedOriginalStereoReceipt } from '../remote-job-recovery'

const result = {
  model: 'Qwen/Qwen3-ASR-1.7B', modelVersion: 'fixture-version', language: 'en', text: 'fixture only',
  segments: [{ start: 0, end: 1, text: 'fixture only', speaker: 'Speaker 1' }]
}
const expected = {
  jobId: '87af7ec9-5f5f-4308-8ded-39481f442611', remoteRecordingId: 'remote-recording-receipt',
  audioHash: 'a'.repeat(64), bytes: 2048, model: 'Qwen/Qwen3-ASR-1.7B', language: 'en'
}
const job: CompletedRemoteJob = {
  ...expected, id: expected.jobId, recordingId: expected.remoteRecordingId, status: 'completed',
  stage: 'transcription', channelMode: 'mixed', channelMap: [], result,
  resultHash: createHash('sha256').update(JSON.stringify(result)).digest('hex')
}

it('observes one exact existing job using authenticated GET only', async () => {
  const fetchFn = vi.fn(async () => new Response(JSON.stringify(job), {
    status: 200, headers: { 'content-type': 'application/json' }
  })) as unknown as typeof fetch
  await getCompletedRemoteJob('https://model-host.example', 'fixture-token', expected.jobId, fetchFn)
  expect(fetchFn).toHaveBeenCalledTimes(1)
  const [url, init] = vi.mocked(fetchFn).mock.calls[0]
  expect(url).toBe(`https://model-host.example/v1/jobs/${expected.jobId}`)
  expect(init?.method).toBe('GET')
  expect(init?.redirect).toBe('error')
  expect((init?.headers as Record<string, string>).authorization).toBe('Bearer fixture-token')
})

it('rejects a completed receipt whose job or audio request differs', () => {
  expect(validateCompletedRemoteJob(job, expected)).toEqual(result)
  const mismatches: CompletedRemoteJob[] = [
    { ...job, id: 'different-job' },
    { ...job, recordingId: 'different-remote-recording' },
    { ...job, audioHash: 'b'.repeat(64) },
    { ...job, bytes: job.bytes + 1 },
    { ...job, model: 'different-model' },
    { ...job, stage: 'vad' },
    { ...job, language: 'es' },
    { ...job, channelMode: 'separate', activeChannels: [1] }
  ]
  for (const changed of mismatches) {
    expect(() => validateCompletedRemoteJob(changed, expected)).toThrow()
  }
})

it('accepts only a hash-matched completed original stereo result with both neutral channels', () => {
  const receipt: CompletedOriginalStereoReceipt = { kind: 'original-stereo-v1', localRecordingId: expected.remoteRecordingId,
    expectedRemoteRecordingId: expected.remoteRecordingId, base: 'https://model-host.example', jobId: expected.jobId,
    sourceAudioHash: expected.audioHash, sourceBytes: expected.bytes, model: expected.model, language: 'auto' }
  const stereoResult = { ...result, channelMode: 'separate', sourceChannels: 2, sourceAudioSha256: expected.audioHash,
    audioSeconds: 2, decodedSampleRate: 16000, decodedFrames: 32000, activeChannels: [0, 1],
    channelResults: [{ sourceChannel: 0, segmentCount: 1, status: 'completed' }, { sourceChannel: 1, segmentCount: 1, status: 'completed' }],
    segments: [0, 1].map(sourceChannel => ({ start: 0, end: 1, text: 'fixture', speaker: 'Speaker unresolved', sourceChannel,
      channelRole: 'unknown', channelProvenance: 'unverified' })) }
  const stereoJob: CompletedRemoteJob = { ...job, language: 'auto', channelMode: 'separate', result: stereoResult,
    resultHash: createHash('sha256').update(JSON.stringify(stereoResult)).digest('hex') }
  expect(validateOriginalStereoJob(stereoJob, receipt)).toEqual(stereoResult)
  for (const altered of [{ ...stereoJob, bytes: stereoJob.bytes + 1 }, { ...stereoJob, recordingId: 'other' },
    { ...stereoJob, channelMode: 'mixed' as const }, { ...stereoJob, resultHash: 'b'.repeat(64) },
    { ...stereoJob, activeChannels: [1] }]) expect(() => validateOriginalStereoJob(altered, receipt)).toThrow()
  const incomplete = { ...stereoResult, channelResults: [stereoResult.channelResults[0]] }
  expect(() => validateOriginalStereoJob({ ...stereoJob, result: incomplete,
    resultHash: createHash('sha256').update(JSON.stringify(incomplete)).digest('hex') }, receipt)).toThrow()
})

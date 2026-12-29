/** @vitest-environment node */
import { linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createAgentTranscriptionTools } from '../agent-transcription'
import { privateAgentEngineSteps } from '../agent-transcription-privacy'
import { getConfig } from '../config'
import { getRecordingById, getTranscriptByRecordingId, queryAll } from '../database'
import { importExternalRecording } from '../external-recording-import'
import { filterEligibleRecordingIds, isRecordingEligible, isRecordingTranscribable } from '../recording-eligibility'
import { submitTargetedTranscriptions } from '../transcription'

vi.mock('../database', () => ({ getRecordingById: vi.fn(), getTranscriptByRecordingId: vi.fn(), queryAll: vi.fn(), queryOne: vi.fn() }))
vi.mock('../config', () => ({ getConfig: vi.fn() }))
vi.mock('../external-recording-import', () => ({ importExternalRecording: vi.fn() }))
vi.mock('../feature-gate', () => ({ isFeatureEnabled: () => true }))
vi.mock('../recording-eligibility', () => ({ filterEligibleRecordingIds: vi.fn(), isRecordingEligible: vi.fn(), isRecordingTranscribable: vi.fn() }))
vi.mock('../transcription', () => ({ submitTargetedTranscriptions: vi.fn() }))

let profile: string
const recording = { id: 'existing', location: 'local-only', on_local: 1, file_path: 'fixture.wav', transcription_status: 'none' } as const

beforeEach(() => {
  vi.resetAllMocks()
  profile = mkdtempSync(join(tmpdir(), 'hidock-agent-transcription-'))
  vi.mocked(getConfig).mockReturnValue({ transcription: { provider: 'remote-worker', modelHostUrl: 'http://127.0.0.1:1234', modelHostToken: 'fixture' } } as never)
  vi.mocked(isRecordingEligible).mockReturnValue(true)
  vi.mocked(isRecordingTranscribable).mockReturnValue(true)
})

afterEach(() => rmSync(profile, { recursive: true }))

describe('HiDock agent transcription tools', () => {
  it('uses literal search and filters ineligible rows before projecting results', () => {
    vi.mocked(queryAll).mockReturnValue([{ recordingId: 'eligible', hasTranscript: 1 }, { recordingId: 'personal', hasTranscript: 1 }])
    vi.mocked(filterEligibleRecordingIds).mockReturnValue({ eligible: new Set(['eligible']), failClosed: false })
    const tools = createAgentTranscriptionTools(profile)
    expect(tools.search_recordings({ query: 'sample_%' })).toEqual({ recordings: [{ recordingId: 'eligible', hasTranscript: true }], truncated: false })
    expect(queryAll).toHaveBeenCalledWith(expect.any(String), ['%sample\\_\\%%', '%sample\\_\\%%', '%sample\\_\\%%', 1001])
    vi.mocked(filterEligibleRecordingIds).mockReturnValue({ eligible: new Set(), failClosed: true })
    expect(() => tools.search_recordings({})).toThrow('could not verify recording eligibility')
  })

  it('reads stored speaker times, adapts legacy timestamps and respects ineligibility', () => {
    const transcript = { id: 't1', full_text: 'Synthetic line', language: 'en', transcription_provider: 'local-asr', transcription_model: 'historical',
      speakers: JSON.stringify([{ speaker: 'Speaker 1', start: 1.25, end: 2.5, text: 'Synthetic line' }]) }
    vi.mocked(getTranscriptByRecordingId).mockReturnValue(transcript as never)
    const tools = createAgentTranscriptionTools(profile)
    expect(tools.read_transcript({ recordingId: 'existing' })).toMatchObject({
      text: 'Synthetic line', provider: 'local-asr', segments: [{ speaker: 'Speaker 1', start: 1.25, end: 2.5, text: 'Synthetic line' }],
    })
    vi.mocked(getTranscriptByRecordingId).mockReturnValue({ ...transcript, speakers: '[]', full_text: '[00:07] Speaker 2: Untimed old reader fixture.' } as never)
    expect(tools.read_transcript({ recordingId: 'existing' }).segments).toEqual([{ speaker: 'Speaker 2', start: 7, end: null, text: 'Untimed old reader fixture.' }])
    vi.mocked(getTranscriptByRecordingId).mockReturnValue({ ...transcript, speakers: undefined, full_text: 'Introduction\n[00:00] Speaker 1: Opening.\n[00:09] Speaker 2: Closing.' } as never)
    expect(tools.read_transcript({ recordingId: 'existing' }).segments).toEqual([
      { speaker: null, start: null, end: null, text: 'Introduction' },
      { speaker: 'Speaker 1', start: 0, end: null, text: 'Opening.' },
      { speaker: 'Speaker 2', start: 9, end: null, text: 'Closing.' },
    ])
    vi.mocked(getTranscriptByRecordingId).mockReturnValue({ ...transcript, speakers: undefined, full_text: 'Untimed prose.' } as never)
    expect(tools.read_transcript({ recordingId: 'existing' }).segments).toEqual([{ speaker: null, start: null, end: null, text: 'Untimed prose.' }])
    vi.mocked(isRecordingEligible).mockReturnValue(false)
    vi.mocked(getTranscriptByRecordingId).mockClear()
    expect(() => tools.read_transcript({ recordingId: 'existing' })).toThrow('unavailable or ineligible')
    expect(getTranscriptByRecordingId).not.toHaveBeenCalled()
  })

  it('admits a staged audio once with a durable ID and delegates to the configured queue', () => {
    const staging = join(profile, 'agent-audio')
    mkdirSync(staging)
    const staged = join(staging, 'Speech fixture.wav')
    writeFileSync(staged, 'fixture')
    vi.mocked(importExternalRecording).mockImplementation((_filename, options) => {
      const imported = { ...recording, id: options!.agentRecordingId!, source: 'external', original_filename: 'Speech fixture.wav' } as const
      vi.mocked(getRecordingById).mockReturnValue(imported as never)
      return { success: true, recording: imported as never }
    })
    vi.mocked(submitTargetedTranscriptions).mockImplementation(ids => ({ jobs: [{ recordingId: ids[0], queueItemId: 'fixture-queue', status: 'pending' }] }))
    const args = { filename: 'Speech fixture.wav', requestId: 'fixture-1' }
    const submitted = createAgentTranscriptionTools(profile).request_transcription(args)
    expect(submitted).toMatchObject({ queueItemId: 'fixture-queue', requestId: 'fixture-1', status: 'pending' })
    expect(importExternalRecording).toHaveBeenCalledWith(staged, { agentRecordingId: submitted.recordingId })
    expect(submitTargetedTranscriptions).toHaveBeenCalledWith([submitted.recordingId], undefined, expect.stringMatching(/^mcp_[\da-f]{64}$/), { privateAgent: true })
    expect(createAgentTranscriptionTools(profile).request_transcription(args)).toEqual(submitted)
    expect(importExternalRecording).toHaveBeenCalledOnce()
  })

  it('rejects traversal and linked audio, and blocks ineligible queue requests and status reads', () => {
    const staging = join(profile, 'agent-audio')
    mkdirSync(staging)
    const outside = join(profile, 'outside.wav')
    writeFileSync(outside, 'fixture')
    linkSync(outside, join(staging, 'linked.wav'))
    const tools = createAgentTranscriptionTools(profile)
    expect(() => tools.request_transcription({ filename: '../outside.wav' })).toThrow('audio basename')
    expect(() => tools.request_transcription({ filename: 'linked.wav' })).toThrow('regular audio file')
    expect(importExternalRecording).not.toHaveBeenCalled()
    vi.mocked(getRecordingById).mockReturnValue(recording as never)
    vi.mocked(isRecordingTranscribable).mockReturnValue(false)
    expect(() => tools.request_transcription({ recordingId: 'existing' })).toThrow('unavailable or ineligible')
    expect(() => tools.get_transcription_status({ recordingId: 'existing' })).toThrow('unavailable or ineligible')
    expect(submitTargetedTranscriptions).not.toHaveBeenCalled()
    expect(queryAll).not.toHaveBeenCalled()
  })

  it('refuses cloud ASR and a non-paired Model Host before creating a recording or queue item', () => {
    const tools = createAgentTranscriptionTools(profile)
    const stage = { filename: 'valid.wav' }
    vi.mocked(getConfig).mockReturnValue({ transcription: { provider: 'gemini' } } as never)
    expect(() => tools.request_transcription(stage)).toThrow('Select Remote Worker and pair')
    vi.mocked(getConfig).mockReturnValue({ transcription: { provider: 'remote-worker', modelHostUrl: 'http://host.example', modelHostToken: 'fixture' } } as never)
    expect(() => tools.request_transcription(stage)).toThrow('Configure HTTPS')
    vi.mocked(getConfig).mockReturnValue({ transcription: { provider: 'remote-worker', modelHostUrl: 'https://host.example', modelHostToken: 'fixture', speakerEngine: 'pyannoteai' } } as never)
    expect(() => tools.request_transcription(stage)).toThrow('Select Model Host or a local speaker engine')
    expect(importExternalRecording).not.toHaveBeenCalled()
    expect(submitTargetedTranscriptions).not.toHaveBeenCalled()
  })

  it('keeps eligible configured and fallback steps on the paired host', () => {
    const configured = { provider: 'configured', model: 'remote-worker' } as const
    const otherWorkerModel = { provider: 'remote', model: 'another-worker-model' } as const
    expect(privateAgentEngineSteps([
      configured, { provider: 'gemini' }, otherWorkerModel, { provider: 'requested', model: 'muse-voice' },
    ])).toEqual([configured, otherWorkerModel])
  })
})

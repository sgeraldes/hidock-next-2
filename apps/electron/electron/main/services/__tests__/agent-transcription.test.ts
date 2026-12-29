/** @vitest-environment node */
import { linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runAgentMcp } from '../agent-mcp'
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

  it('pages exact long text and a single untimed segment without splitting Unicode', () => {
    const text = ('Synthetic 🌙 text with \u0001, quotes " and slashes \\\n').repeat(150).trimEnd()
    vi.mocked(getTranscriptByRecordingId).mockReturnValue({ id: 'long', full_text: text, speakers: null } as never)
    const tools = createAgentTranscriptionTools(profile)
    expect(tools.read_transcript({ recordingId: 'existing' })).toEqual({
      recordingId: 'existing', transcriptId: 'long', paged: true, message: expect.stringContaining('nextCursor'),
    })
    for (const part of ['text', 'segments']) {
      let restored = ''
      let cursor: string | undefined
      const seen = new Set<string>()
      do {
        const wire = runAgentMcp({
          jsonrpc: '2.0', id: 1, method: 'tools/call',
          params: { name: 'read_transcript', arguments: { recordingId: 'existing', part, cursor } },
        }, tools)
        expect(Buffer.byteLength(JSON.stringify(wire))).toBeLessThan(4300)
        const result = wire?.result as { structuredContent: Record<string, unknown> }
        const page = result.structuredContent
        if (part === 'text') {
          expect(page.textOffset).toBe(restored.length)
          restored += page.text as string
        } else {
          for (const entry of page.segments as Array<{ text: string }>) {
            expect(entry).toMatchObject({ index: 0, start: null, end: null, speaker: null, textOffset: restored.length })
            restored += entry.text
          }
        }
        cursor = (page.nextCursor as string | null) ?? undefined
        if (cursor) {
          expect(seen.has(cursor)).toBe(false)
          seen.add(cursor)
        }
      } while (cursor)
      expect(seen.size).toBeGreaterThan(1)
      expect(restored).toBe(text)
    }
  })

  it('preserves all speaker labels and times and advances through oversized turns', () => {
    const turns = [
      { speaker: 'Alice', start: 1, end: 2.5, text: 'A short turn.' },
      { speaker: 'Speaker 🧪 '.repeat(180).trimEnd(), start: 2.5, end: 13, text: 'Testing ✨ '.repeat(300).trimEnd() },
      { speaker: 'Bob', start: 13, end: 14.5, text: 'The last turn.' },
    ]
    vi.mocked(getTranscriptByRecordingId).mockReturnValue({
      id: 'turns', full_text: 'Transcript text', speakers: JSON.stringify(turns),
    } as never)
    const tools = createAgentTranscriptionTools(profile)
    const restored: typeof turns = []
    let cursor: string | undefined
    let index = 0
    do {
      const page = tools.read_transcript({ recordingId: 'existing', part: 'segments', cursor })
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(1900)
      const entries = page.segments as Array<typeof turns[number] & {
        index: number; speakerOffset: number; textOffset: number; segmentComplete: boolean
      }>
      expect(entries.length).toBeGreaterThan(0)
      for (const entry of entries) {
        expect(entry.index).toBe(index)
        const current = restored[index] ?? { speaker: '', text: '', start: entry.start, end: entry.end }
        expect(entry.speakerOffset).toBe(current.speaker.length)
        expect(entry.textOffset).toBe(current.text.length)
        expect([entry.start, entry.end]).toEqual([current.start, current.end])
        current.speaker += entry.speaker
        current.text += entry.text
        restored[index] = current
        if (entry.segmentComplete) index += 1
      }
      cursor = (page.nextCursor as string | null) ?? undefined
    } while (cursor)
    expect(index).toBe(turns.length)
    expect(restored).toEqual(turns)
  })

  it('rejects malformed, stale, wrong-part and out-of-range cursors', () => {
    const original = { id: 'changing', full_text: '🌟 content '.repeat(300), speakers: null }
    vi.mocked(getTranscriptByRecordingId).mockReturnValue(original as never)
    const tools = createAgentTranscriptionTools(profile)
    const args = { recordingId: 'existing', part: 'text' }
    const first = tools.read_transcript(args)
    expect(tools.read_transcript(args)).toEqual(first)
    const cursor = first.nextCursor as string
    expect(() => tools.read_transcript({ recordingId: 'existing', cursor })).toThrow('Specify part')
    expect(() => tools.read_transcript({ ...args, cursor: 'garbage' })).toThrow('Invalid transcript cursor')
    expect(() => tools.read_transcript({ ...args, part: 'segments', cursor })).toThrow('part changed')
    expect(() => tools.read_transcript({ ...args, cursor: cursor.replace(/\.\d+$/, '.999999') })).toThrow('Invalid transcript cursor')
    expect(() => tools.read_transcript({ ...args, cursor: cursor.replace(/\.\d+$/, '.1') })).toThrow('Invalid transcript cursor')
    vi.mocked(getTranscriptByRecordingId).mockReturnValue({ ...original, full_text: original.full_text + 'changed' } as never)
    expect(() => tools.read_transcript({ ...args, cursor })).toThrow('Transcript or part changed')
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

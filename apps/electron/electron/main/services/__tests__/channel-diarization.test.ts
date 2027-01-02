// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'

vi.mock('../model-host-client', () => ({ diarizeOnModelHost: vi.fn() }))
vi.mock('../stage-checkpoints', () => ({
  readStageCheckpoint: vi.fn(), saveStageCheckpoint: vi.fn(), stageFingerprint: (...parts: unknown[]) => JSON.stringify(parts)
}))
vi.mock('../stored-audio-channels', () => ({
  prepareStoredAudioChannels: vi.fn(), STORED_AUDIO_TRANSFORM_VERSION: 'channel-pcm16-16k-v1'
}))
vi.mock('../speaker-linking', () => ({ speakerLinkingTimeoutMs: (seconds: number) => seconds * 1000 }))

import { TranscriptionCancelledError } from '@hidock/transcription'
import {
  channelDiarizationFingerprint, composeChannelSpeakers, planChannelDiarization, runChannelDiarization,
  type ChannelDiarizationStore, type ChannelEvidence
} from '../channel-diarization'

const MODEL = 'pyannote/speaker-diarization-3.1'
const HASH = 'a'.repeat(64)
const settings = {
  localAsrDiarize: true, speakerLinkingEnabled: true, speakerEngine: 'model-host',
  modelHostUrl: 'https://host.example', modelHostToken: 'token', remoteDiarizationModel: MODEL
}
const enabled = () => {
  const plan = planChannelDiarization(settings)
  if (!plan.enabled) throw new Error('plan should be enabled')
  return plan
}

const asrTurn = (sourceChannel: number, start: number, end: number, extra: Record<string, unknown> = {}) => ({
  start, end, text: `turn ${sourceChannel} ${start}`, speaker: 'Speaker unresolved', speakerAttribution: 'unresolved',
  speakerConfidence: 0, speakerAssignment: 'unresolved-no-diarization', sourceChannel,
  channelRole: 'unknown', channelProvenance: 'unverified', ...extra
})
const evidence = (map: Record<number, Array<[number, number, string]>>): Map<number, ChannelEvidence> =>
  new Map(Object.entries(map).map(([channel, rows]) => [Number(channel), {
    sourceChannel: Number(channel) as 0 | 1, model: MODEL, segments: rows.map(([start, end, speaker]) => ({ start, end, speaker }))
  }]))
const compose = (turns: unknown[], map: Parameters<typeof evidence>[0]) => {
  const result = composeChannelSpeakers(JSON.stringify(turns), evidence(map), 'scope')
  return { ...result, turns: JSON.parse(result.speakers) as Array<Record<string, any>> }
}

describe('planChannelDiarization', () => {
  it('honors an explicit remote destination and waits only when requested', () => {
    const config = { ...settings, speakerEngine: 'pyannote-local' }
    expect(planChannelDiarization(config, { execution: 'remote', whenBusy: 'wait' }))
      .toMatchObject({ enabled: true, waitWhileHostBusy: true })
    expect(planChannelDiarization(config, { execution: 'remote', whenBusy: 'stop' }))
      .toMatchObject({ enabled: true, waitWhileHostBusy: false })
    for (const disabled of [{ localAsrDiarize: false }, { speakerLinkingEnabled: false }, { speakerEngine: 'off' }]) {
      expect(planChannelDiarization({ ...config, ...disabled }, { execution: 'remote' })).toMatchObject({ enabled: false })
    }
  })

  it('enables only for the Model Host engine with a paired host', () => {
    expect(planChannelDiarization(settings)).toMatchObject({ enabled: true, model: MODEL, timeoutMs: 600000 })
  })
  it.each([
    ['localAsrDiarize off', { localAsrDiarize: false }],
    ['speaker engine off', { speakerEngine: 'off' }],
    ['linking disabled', { speakerLinkingEnabled: false }],
    ['local engine', { speakerEngine: 'pyannote-local' }],
    ['no host', { modelHostUrl: '' }],
    ['not paired', { modelHostToken: '' }]
  ])('stays disabled with a reason: %s', (_name, override) => {
    const plan = planChannelDiarization({ ...settings, ...override })
    expect(plan.enabled).toBe(false)
    expect((plan as { reason: string }).reason.length).toBeGreaterThan(5)
  })
})

describe('composeChannelSpeakers', () => {
  it('labels a turn from same-channel evidence and keeps text, times and provenance', () => {
    const { turns, changed } = compose([asrTurn(0, 1, 3)], { 0: [[0.5, 3.5, 'SPEAKER_00']] })
    expect(changed).toBe(true)
    expect(turns[0]).toMatchObject({
      start: 1, end: 3, text: 'turn 0 1', sourceChannel: 0, channelRole: 'unknown', channelProvenance: 'unverified',
      speaker: 'ch0:SPEAKER_00', speakerAttribution: 'acoustic', speakerConfidence: 1,
      speakerScope: 'recording-channel', speakerScopeId: 'scope:ch0', modelSpeakerLabel: 'SPEAKER_00', diarizationModel: MODEL
    })
    expect(turns[0].providerSpeakerAssignment).toBe('unresolved-no-diarization')
    expect(turns[0].contactId).toBeUndefined()
  })

  it('keeps identical model labels on different channels distinct and never uses the other channel', () => {
    const { turns } = compose([asrTurn(0, 0, 2), asrTurn(1, 0, 2)], {
      0: [[0, 2, 'SPEAKER_00']], 1: [[0, 2, 'SPEAKER_00']]
    })
    expect(turns.map(row => row.speaker)).toEqual(['ch0:SPEAKER_00', 'ch1:SPEAKER_00'])
    expect(turns[0].speakerScopeId).not.toBe(turns[1].speakerScopeId)
  })

  it('does not label a channel from evidence that exists only on the other channel', () => {
    const { turns, summary, changed } = compose([asrTurn(1, 0, 2)], { 0: [[0, 2, 'SPEAKER_00']] })
    expect(changed).toBe(false)
    expect(turns[0].speaker).toBe('Speaker unresolved')
    expect(summary.unresolved['no-evidence']).toBe(1)
  })

  it('keeps simultaneous equal-time turns across channels as two turns', () => {
    const { turns } = compose([asrTurn(0, 5, 8), asrTurn(1, 5, 8)], { 0: [[5, 8, 'A']], 1: [[5, 8, 'B']] })
    expect(turns).toHaveLength(2)
    expect(turns.map(row => [row.start, row.end, row.sourceChannel])).toEqual([[5, 8, 0], [5, 8, 1]])
  })

  it('handles disjoint channels independently', () => {
    const { turns } = compose([asrTurn(0, 0, 2), asrTurn(1, 10, 12)], { 0: [[0, 2, 'A']], 1: [[10, 12, 'A']] })
    expect(turns.map(row => row.speaker)).toEqual(['ch0:A', 'ch1:A'])
  })

  it('leaves a turn mixed between two clusters unresolved instead of choosing the larger', () => {
    const { turns, summary } = compose([asrTurn(0, 0, 10)], { 0: [[0, 7, 'A'], [7, 10, 'B']] })
    expect(turns[0].speaker).toBe('Speaker unresolved')
    expect(summary.unresolved.mixed).toBe(1)
    expect(summary.cases[0]).toMatchObject({ sourceChannel: 0, reason: 'mixed', topShare: 0.7, runnerShare: 0.3 })
  })

  it('leaves an uncovered turn unresolved', () => {
    const { turns, summary } = compose([asrTurn(0, 20, 22)], { 0: [[0, 2, 'A']] })
    expect(turns[0].speaker).toBe('Speaker unresolved')
    expect(summary.unresolved.uncovered).toBe(1)
  })

  it('leaves a barely covered turn unresolved', () => {
    const { summary } = compose([asrTurn(0, 0, 10)], { 0: [[0, 4, 'A']] })
    expect(summary.unresolved.uncovered).toBe(1)
  })

  it('reports an ambiguous turn that one cluster covers too thinly', () => {
    const { summary, changed } = compose([asrTurn(0, 0, 10)], { 0: [[0, 5.5, 'A']] })
    expect(changed).toBe(false)
    expect(summary.unresolved.ambiguous).toBe(1)
  })

  it('does not touch turns that already carry a speaker, or have no source channel', () => {
    const attributed = { ...asrTurn(0, 0, 2), speaker: 'ch0:SPEAKER_03', speakerAttribution: 'acoustic' }
    const mono = { start: 0, end: 2, text: 'mono', speaker: 'Speaker unresolved', speakerAttribution: 'unresolved' }
    const { turns, summary, changed } = compose([attributed, mono], { 0: [[0, 2, 'A']] })
    expect(changed).toBe(false)
    expect(turns[0].speaker).toBe('ch0:SPEAKER_03')
    expect(summary).toMatchObject({ alreadyAttributed: 1, noChannel: 1 })
  })

  it('keeps provider mixed-context turns unresolved', () => {
    const { summary } = compose([asrTurn(0, 0, 2, { speakerAssignment: 'unresolved-mixed-or-context' })], { 0: [[0, 2, 'A']] })
    expect(summary.unresolved['provider-mixed']).toBe(1)
  })

  it('rejects invalid intervals without throwing', () => {
    const { summary } = compose([asrTurn(0, 4, 4)], { 0: [[0, 9, 'A']] })
    expect(summary.unresolved['invalid-interval']).toBe(1)
  })

  describe('word-aligned splitting', () => {
    const words = [
      { word: 'hello', start: 0, end: 1 }, { word: 'there', start: 1, end: 2 },
      { word: 'good', start: 5, end: 6 }, { word: 'morning', start: 6, end: 7 }
    ]
    const wordTurn = (extra: Record<string, unknown> = {}) => asrTurn(0, 0, 7, {
      text: 'hello there good morning', words, timestampSource: 'model-word-timestamps', ...extra
    })

    it('splits a mixed turn only on real word timestamps, reusing the original word text', () => {
      const { turns, summary } = compose([wordTurn()], { 0: [[0, 2.2, 'A'], [4.8, 7, 'B']] })
      expect(turns).toHaveLength(2)
      expect(turns.map(row => [row.text, row.start, row.end, row.speaker])).toEqual([
        ['hello there', 0, 2, 'ch0:A'], ['good morning', 5, 7, 'ch0:B']
      ])
      expect(turns.every(row => row.sourceChannel === 0 && row.speakerSplit.kind === 'word-aligned')).toBe(true)
      expect(summary).toMatchObject({ split: 1, resolved: 2 })
    })

    it('does not split without model word timestamps', () => {
      const { turns, summary } = compose([wordTurn({ timestampSource: 'audio-window' })], { 0: [[0, 2.2, 'A'], [4.8, 7, 'B']] })
      expect(turns).toHaveLength(1)
      expect(summary.unresolved.mixed + summary.unresolved.ambiguous).toBe(1)
    })

    it('does not split when the word tokens do not reproduce the text', () => {
      const { turns } = compose([wordTurn({ text: 'hello there good evening' })], { 0: [[0, 2.2, 'A'], [4.8, 7, 'B']] })
      expect(turns).toHaveLength(1)
      expect(turns[0].speaker).toBe('Speaker unresolved')
    })

    it('does not split when a word falls in overlapping clusters', () => {
      const { turns } = compose([wordTurn()], { 0: [[0, 7, 'A'], [4.8, 7, 'B']] })
      expect(turns).toHaveLength(1)
      expect(turns[0].speaker).toBe('Speaker unresolved')
    })

    it('does not bridge a silent word between two different clusters', () => {
      const split = [{ word: 'one', start: 0, end: 1 }, { word: 'two', start: 3, end: 4 }, { word: 'three', start: 6, end: 7 }]
      const { turns } = compose([asrTurn(0, 0, 7, { text: 'one two three', words: split, timestampSource: 'model-word-timestamps' })],
        { 0: [[0, 1.5, 'A'], [5.5, 7, 'B']] })
      expect(turns).toHaveLength(1)
    })

    it('orders the pieces among the other channel without merging them', () => {
      const { turns } = compose([wordTurn(), asrTurn(1, 3, 4)], { 0: [[0, 2.2, 'A'], [4.8, 7, 'B']], 1: [[3, 4, 'A']] })
      expect(turns.map(row => [row.sourceChannel, row.start])).toEqual([[0, 0], [1, 3], [0, 5]])
    })
  })

  it('returns the input unchanged for invalid JSON', () => {
    const result = composeChannelSpeakers('not json', evidence({}), 'scope')
    expect(result).toMatchObject({ speakers: 'not json', changed: false })
  })
})

describe('runChannelDiarization', () => {
  const turns = () => JSON.stringify([asrTurn(0, 0, 4), asrTurn(1, 0, 4)])
  const track = (channelIndex: number, path = `C:\\tmp\\channel-${channelIndex}.wav`) => ({
    id: `t${channelIndex}`, channelIndex, path, sampleRate: 16000 as const, frames: 160000, durationSeconds: 10,
    timelineOffsetSeconds: 0 as const, sourceRole: 'unknown' as const, mappingEvidence: null
  })
  const memoryStore = (): ChannelDiarizationStore & { saved: Map<string, unknown> } => {
    const saved = new Map<string, unknown>()
    return {
      saved,
      read: (recording, stage, fingerprint) => saved.get(`${recording}|${stage}|${fingerprint}`),
      save: (recording, stage, fingerprint, value) => { saved.set(`${recording}|${stage}|${fingerprint}`, JSON.parse(JSON.stringify(value))) }
    }
  }
  const prepared = (hash = HASH) => {
    const cleanup = vi.fn(async () => {})
    const prepare = vi.fn(async () => ({
      layout: { originalSha256: hash } as never, transformVersion: 'x', tracks: [track(0), track(1)], cleanup
    }))
    return { prepare: prepare as never, cleanup, spy: prepare }
  }
  const remote = (model = MODEL) => vi.fn(async (path: string, _settings?: unknown, _options?: unknown) => ({
    model, modelVersion: 'v1', device: 'cuda', hostJobId: `job-${path.slice(-5, -4)}`,
    speakers: [{ label: 'SPEAKER_00', embedding: [1, 2, 3], speechSeconds: 4 }],
    segments: [{ start: 0, end: 4, speaker: 'SPEAKER_00' }]
  }))
  const run = (overrides: Record<string, unknown> = {}, deps: Record<string, unknown> = {}) => {
    const p = prepared()
    return runChannelDiarization({
      recordingId: 'rec1', filePath: 'C:\\audio\\rec.wav', audioSha256: HASH, speakersJson: turns(), activeChannels: [0, 1],
      plan: enabled(), shouldContinue: () => true, tmpRoot: 'C:\\tmp', ...overrides
    } as never, { prepare: p.prepare, store: memoryStore(), diarize: remote() as never, ...deps } as never)
      .then(outcome => ({ outcome, p }))
  }

  it('runs one authenticated diarizer job per active channel and labels each from its own channel', async () => {
    const diarize = remote()
    const { outcome, p } = await run({}, { diarize })
    expect(diarize).toHaveBeenCalledTimes(2)
    expect(diarize.mock.calls.map(call => call[0])).toEqual(['C:\\tmp\\channel-0.wav', 'C:\\tmp\\channel-1.wav'])
    expect(diarize.mock.calls[0][1]).toEqual({ url: 'https://host.example', token: 'token' })
    expect(diarize.mock.calls[0][2]).toMatchObject({ model: MODEL, recordingId: 'rec1' })
    expect(outcome.status).toBe('completed')
    expect(JSON.parse(outcome.speakers!).map((row: any) => row.speaker)).toEqual(['ch0:SPEAKER_00', 'ch1:SPEAKER_00'])
    expect(p.cleanup).toHaveBeenCalledTimes(1)
  })

  it('never stores embeddings or person identity in the checkpoint', async () => {
    const store = memoryStore()
    await run({}, { store })
    const stored = JSON.stringify([...store.saved.values()])
    expect(stored).not.toContain('embedding')
    expect(stored).not.toMatch(/contact|voice_cluster|voiceCluster/i)
    expect(store.saved.size).toBe(2)
  })

  it('processes only active channels', async () => {
    const diarize = remote()
    const { outcome } = await run({ activeChannels: [1] }, { diarize })
    expect(diarize).toHaveBeenCalledTimes(1)
    expect(outcome.channels.map(row => row.sourceChannel)).toEqual([1])
  })

  it('reuses channel checkpoints on continuation without audio preparation or a second job', async () => {
    const store = memoryStore()
    const first = remote()
    await run({}, { store, diarize: first })
    const second = remote()
    const { outcome, p } = await run({}, { store, diarize: second })
    expect(second).not.toHaveBeenCalled()
    expect(p.spy).not.toHaveBeenCalled()
    expect(outcome.channels.every(row => row.source === 'checkpoint')).toBe(true)
    expect(JSON.parse(outcome.speakers!).map((row: any) => row.speaker)).toEqual(['ch0:SPEAKER_00', 'ch1:SPEAKER_00'])
  })

  it('submits only the missing channel when one is already checkpointed', async () => {
    const store = memoryStore()
    await run({ activeChannels: [0] }, { store })
    const diarize = remote()
    const { outcome } = await run({}, { store, diarize })
    expect(diarize).toHaveBeenCalledTimes(1)
    expect(outcome.channels.map(row => row.source)).toEqual(['checkpoint', 'remote'])
  })

  it('keys the checkpoint by audio hash, channel and model', () => {
    const base = channelDiarizationFingerprint(HASH, 0, MODEL)
    expect(channelDiarizationFingerprint('b'.repeat(64), 0, MODEL)).not.toBe(base)
    expect(channelDiarizationFingerprint(HASH, 1, MODEL)).not.toBe(base)
    expect(channelDiarizationFingerprint(HASH, 0, 'nvidia/Nemotron-3-Diarization')).not.toBe(base)
  })

  it('does not reuse a checkpoint made by another diarizer model', async () => {
    const store = memoryStore()
    await run({}, { store })
    const other = { ...enabled(), model: 'nvidia/Nemotron-3-Diarization' }
    const diarize = remote('nvidia/Nemotron-3-Diarization')
    await run({ plan: other }, { store, diarize })
    expect(diarize).toHaveBeenCalledTimes(2)
  })

  it('keeps the transcript and reports a reason when the host is unavailable', async () => {
    const unavailable = Object.assign(new Error('The model host did not answer.'), { name: 'ModelHostUnavailableError' })
    const diarize = vi.fn(async () => { throw unavailable })
    const { outcome, p } = await run({}, { diarize })
    expect(diarize).toHaveBeenCalledTimes(1)
    expect(outcome.status).toBe('unavailable')
    expect(outcome.reason).toContain('The model host did not answer.')
    expect(outcome.changed).toBe(false)
    expect(outcome.speakers).toBe(turns())
    expect(p.cleanup).toHaveBeenCalledTimes(1)
  })

  it('degrades to partial when only one channel returns, without labeling the other', async () => {
    let call = 0
    const good = remote()
    const diarize = vi.fn(async (...args: Parameters<typeof good>) => {
      if (call++ === 1) throw new Error('worker crashed')
      return good(...args)
    })
    const { outcome } = await run({}, { diarize })
    expect(outcome.status).toBe('partial')
    expect(outcome.reason).toContain('channel 1: worker crashed')
    expect(JSON.parse(outcome.speakers!).map((row: any) => row.speaker)).toEqual(['ch0:SPEAKER_00', 'Speaker unresolved'])
  })

  it('discards labels from a host that answered with a different model', async () => {
    const { outcome } = await run({}, { diarize: remote('pyannote/other') })
    expect(outcome.status).toBe('unavailable')
    expect(outcome.reason).toContain('not pyannote/speaker-diarization-3.1')
    expect(outcome.speakers).toBe(turns())
  })

  it('rejects a segment outside the channel audio', async () => {
    const diarize = vi.fn(async () => ({ model: MODEL, modelVersion: 'v1', speakers: [],
      segments: [{ start: 0, end: 99, speaker: 'SPEAKER_00' }] }))
    const { outcome } = await run({}, { diarize })
    expect(outcome.status).toBe('unavailable')
    expect(outcome.reason).toContain('outside its channel audio')
  })

  it('fails closed without preparing or sending audio for an unknown scope', async () => {
    for (const activeChannels of [[], [2], [0, 1, 0, 1]]) {
      const diarize = remote()
      const { outcome, p } = await run({ activeChannels }, { diarize })
      expect(outcome.status).toBe('unavailable')
      expect(diarize).not.toHaveBeenCalled()
      expect(p.spy).not.toHaveBeenCalled()
    }
  })

  it('fails closed and cleans up when the source changed since the transcript', async () => {
    const p = prepared('c'.repeat(64))
    const diarize = remote()
    const outcome = await runChannelDiarization({
      recordingId: 'rec1', filePath: 'C:\\audio\\rec.wav', audioSha256: HASH, speakersJson: turns(), activeChannels: [0, 1],
      plan: enabled(), shouldContinue: () => true, tmpRoot: 'C:\\tmp'
    }, { prepare: p.prepare, store: memoryStore(), diarize: diarize as never })
    expect(outcome.status).toBe('unavailable')
    expect(outcome.reason).toContain('source changed')
    expect(diarize).not.toHaveBeenCalled()
    expect(p.cleanup).toHaveBeenCalledTimes(1)
  })

  it('skips when the transcript has no speaker turns', async () => {
    const diarize = remote()
    const { outcome, p } = await run({ speakersJson: undefined }, { diarize })
    expect(outcome.status).toBe('skipped')
    expect(diarize).not.toHaveBeenCalled()
    expect(p.spy).not.toHaveBeenCalled()
  })

  it('throws cancellation before preparing or uploading when the recording is no longer wanted', async () => {
    const diarize = remote()
    const p = prepared()
    await expect(runChannelDiarization({
      recordingId: 'rec1', filePath: 'f', audioSha256: HASH, speakersJson: turns(), activeChannels: [0, 1],
      plan: enabled(), shouldContinue: () => false, tmpRoot: 'C:\\tmp'
    }, { prepare: p.prepare, store: memoryStore(), diarize: diarize as never })).rejects.toBeInstanceOf(TranscriptionCancelledError)
    expect(p.spy).not.toHaveBeenCalled()
    expect(diarize).not.toHaveBeenCalled()
  })

  it('stops after the first upload when cancelled mid-run and removes its own temporary tracks', async () => {
    let wanted = true
    const diarize = vi.fn(async () => { wanted = false; throw new Error('aborted upload') })
    const p = prepared()
    await expect(runChannelDiarization({
      recordingId: 'rec1', filePath: 'f', audioSha256: HASH, speakersJson: turns(), activeChannels: [0, 1],
      plan: enabled(), shouldContinue: () => wanted, tmpRoot: 'C:\\tmp'
    }, { prepare: p.prepare, store: memoryStore(), diarize: diarize as never })).rejects.toBeInstanceOf(TranscriptionCancelledError)
    expect(diarize).toHaveBeenCalledTimes(1)
    expect(p.cleanup).toHaveBeenCalledTimes(1)
  })

  it('removes temporary tracks when the cancellation lands during preparation', async () => {
    let wanted = true
    const cleanup = vi.fn(async () => {})
    const prepare = vi.fn(async () => {
      wanted = false
      return { layout: { originalSha256: HASH }, transformVersion: 'x', tracks: [track(0), track(1)], cleanup }
    })
    const diarize = remote()
    await expect(runChannelDiarization({
      recordingId: 'rec1', filePath: 'f', audioSha256: HASH, speakersJson: turns(), activeChannels: [0, 1],
      plan: enabled(), shouldContinue: () => wanted, tmpRoot: 'C:\\tmp'
    }, { prepare: prepare as never, store: memoryStore(), diarize: diarize as never })).rejects.toBeInstanceOf(TranscriptionCancelledError)
    expect(diarize).not.toHaveBeenCalled()
    expect(cleanup).toHaveBeenCalledTimes(1)
  })

  it('uses caller-owned tracks without preparing or cleaning them', async () => {
    const diarize = remote()
    const prepare = vi.fn()
    const { outcome } = await run({ preparedTracks: [track(0), track(1)] }, { diarize, prepare })
    expect(prepare).not.toHaveBeenCalled()
    expect(diarize).toHaveBeenCalledTimes(2)
    expect(outcome.status).toBe('completed')
  })

  it('leaves mixed and uncovered turns unresolved and reports them', async () => {
    const diarize = vi.fn(async () => ({ model: MODEL, modelVersion: 'v1', speakers: [],
      segments: [{ start: 0, end: 2.8, speaker: 'A' }, { start: 2.8, end: 4, speaker: 'B' }] }))
    const { outcome } = await run({ activeChannels: [0] }, { diarize })
    expect(outcome.summary.unresolved.mixed).toBe(1)
    expect(outcome.summary.cases[0]).toMatchObject({ sourceChannel: 0, reason: 'mixed' })
    expect(JSON.parse(outcome.speakers!)[0].speaker).toBe('Speaker unresolved')
  })
})

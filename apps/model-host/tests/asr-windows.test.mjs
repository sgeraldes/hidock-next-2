import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ASR_WINDOW_MODE, asrWindowRequest, runWindowedLane } from '../src/asr-windows.mjs'
import { runSeparateChannels } from '../src/asr-channels.mjs'

const rate = 16000
function pcm(seconds, audible) {
  const data = Buffer.alloc(44 + seconds * rate * 2)
  data.write('RIFF', 0); data.writeUInt32LE(data.length - 8, 4); data.write('WAVEfmt ', 8)
  data.writeUInt32LE(16, 16); data.writeUInt16LE(1, 20); data.writeUInt16LE(1, 22)
  data.writeUInt32LE(rate, 24); data.writeUInt32LE(rate * 2, 28)
  data.writeUInt16LE(2, 32); data.writeUInt16LE(16, 34); data.write('data', 36)
  data.writeUInt32LE(data.length - 44, 40)
  for (const second of audible) data.writeInt16LE(1, 44 + second * rate * 2)
  return data
}
const result = (text = 'speech', start = 0.1) => ({
  model: 'fixture', modelVersion: 'fixture-v1', device: 'cpu', language: 'es', text,
  segments: [{ start, end: start + 0.25, text, speaker: '1', words: [{ word: text, start, end: start + 0.25 }],
    acousticTurns: [{ start, end: start + 0.25, speaker: '1' }] }],
})
const detector = async () => ({ durationSeconds: 40, activityIntervals: [{ start: 1, end: 2 }, { start: 38, end: 39 }] })
const options = { segmentation: ASR_WINDOW_MODE, timeoutMs: 30000 }
let directory, source
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'next-window-asr-'))
  source = join(directory, 'full.wav')
})
afterEach(async () => { await rm(directory, { recursive: true, force: true }) })

it('keeps the original clocks for segments, words and overlapping independent lanes', async () => {
  await writeFile(source, pcm(40, [1, 38]))
  const lane = (file, options) => runWindowedLane(file, options, vi.fn(async () => result()), detector)
  const split = async (_input, config) => {
    const args = config.workerArgs(source)
    const output = args[args.indexOf('--output-dir') + 1]
    const tracks = [0, 1].map(index => join(output, 'channel-' + index + '.wav'))
    await Promise.all(tracks.map(track => copyFile(source, track)))
    return { channels: 2, durationSeconds: 40, tracks, sourceSha256: 'a'.repeat(64) }
  }
  const answer = await runSeparateChannels(source, { ...options, channelMode: 'separate', workerPath: source }, lane, split)
  expect(answer.channelResults.map(row => row.speechWindows.mode)).toEqual(['windows', 'windows'])
  expect(answer.segments.map(row => [row.sourceChannel, row.start])).toEqual([
    [0, 0.1], [1, 0.1], [0, 37.35], [1, 37.35],
  ])
  expect(answer.segments[2].words[0].start).toBe(37.35)
  expect(answer.segments[2].acousticTurns[0].start).toBe(37.35)
  expect(answer.segments[2].speaker).not.toBe(answer.segments[0].speaker)
})

it('keeps a short quiet signal that the detector missed in a long gap', async () => {
  await writeFile(source, pcm(40, [1, 20, 38]))
  const run = vi.fn(async () => result())
  const answer = await runWindowedLane(source, options, run, detector)
  expect(answer.speechWindows.mode).toBe('full-lane')
  expect(run).toHaveBeenCalledTimes(1)
  expect(run.mock.calls[0][0]).toBe(source)
})

it('uses full-lane ASR when the detector is unavailable or estimates no speech', async () => {
  await writeFile(source, pcm(40, [20]))
  const run = vi.fn(async () => result())
  const error = vi.fn(async () => { throw Error('fixture detector unavailable') })
  expect((await runWindowedLane(source, options, run, error)).speechWindows.mode).toBe('full-lane')
  expect((await runWindowedLane(source, options, run, async () => ({ durationSeconds: 40, activityIntervals: [] }))).speechWindows.mode)
    .toBe('full-lane')
  expect(run.mock.calls.map(([file]) => file)).toEqual([source, source])
})

it('rejects supplemental window policy on non-ASR jobs and clamps protocol values by validation', () => {
  expect(asrWindowRequest({ stage: 'transcription' })).toEqual({})
  expect(() => asrWindowRequest({ stage: 'vad', segmentation: ASR_WINDOW_MODE })).toThrow('Invalid ASR window mode')
  expect(() => asrWindowRequest({ stage: 'transcription', segmentation: ASR_WINDOW_MODE,
    speechWindowPolicy: { paddingMs: -1 } })).toThrow('Invalid ASR speech window timing')
})

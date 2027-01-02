// @vitest-environment node

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { AudioProfile } from '../audio-profile'

const paths = vi.hoisted(() => ({ cache: '' }))
const storeMocks = vi.hoisted(() => ({
  profile: null as Record<string, unknown> | null,
  recording: null as { id: string; file_path: string | null } | null,
  queryAll: vi.fn(),
  queryOne: vi.fn(),
  run: vi.fn(),
  emit: vi.fn(),
}))
const mockProfileAudioPath = vi.hoisted(() => vi.fn())
const mockRename = vi.hoisted(() => vi.fn())

vi.mock('../database', () => ({
  getRowsModified: vi.fn(() => 0),
  queryAll: (...args: unknown[]) => storeMocks.queryAll(...args),
  queryOne: (...args: unknown[]) => storeMocks.queryOne(...args),
  refreshTranscriptIntegrityForRecording: vi.fn(),
  run: (...args: unknown[]) => storeMocks.run(...args),
}))
vi.mock('fs/promises', async () => {
  const actual = await vi.importActual<typeof import('fs/promises')>('fs/promises')
  return { ...actual, rename: (...args: unknown[]) => mockRename(...args) }
})
vi.mock('../file-storage', () => ({ getCachePath: () => paths.cache }))
vi.mock('../audio-profile', () => ({ AUDIO_PROFILE_VERSION: 7, profileAudioPath: mockProfileAudioPath }))
vi.mock('../value-classification', () => ({
  applyCaptureValueClassification: vi.fn(() => ({ applied: false })),
  recomputeAudioWarnings: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('../transcript-trust', () => ({ syncTrustVerdicts: vi.fn() }))
vi.mock('../event-bus', () => ({ getEventBus: () => ({ emitDomainEvent: storeMocks.emit }) }))

import { envelopePath, profileNewRecording, profileRecording, audioProfileForTranscription } from '../audio-profile-store'

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

function makeProfile(category: AudioProfile['category'], envelope = [1]): AudioProfile {
  return {
    version: 7,
    method: 'decoded',
    durationSeconds: 20,
    soundSeconds: category === 'silent' ? 0 : 10,
    soundShare: category === 'silent' ? 0 : 0.5,
    longestSoundSeconds: category === 'silent' ? 0 : 10,
    medianLevel: 80,
    spikeCount: 0,
    category,
    ranges: [],
    envelope: Uint8Array.from(envelope),
  }
}

async function waitForProfileCalls(count: number): Promise<void> {
  await vi.waitFor(() => expect(mockProfileAudioPath).toHaveBeenCalledTimes(count))
}

let root = ''
let recordingPath = ''
let recordingId = ''
let recordingSequence = 0
let profileDeleteFailures = 0
const recording = () => ({ id: recordingId, file_path: recordingPath })

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'hidock-profile-flight-'))
  recordingId = `rec-singleflight-${++recordingSequence}`
  profileDeleteFailures = 0
  paths.cache = join(root, 'cache')
  mkdirSync(paths.cache, { recursive: true })
  recordingPath = join(root, 'recording.bin')
  writeFileSync(recordingPath, Buffer.from('audio'))

  storeMocks.profile = null
  storeMocks.recording = { id: recordingId, file_path: recordingPath }
  storeMocks.queryAll.mockReset().mockReturnValue([])
  storeMocks.queryOne.mockReset().mockImplementation((sql: string) => {
    if (sql.includes('audio_profiles')) return storeMocks.profile
    if (sql.includes('FROM recordings')) return storeMocks.recording
    return null
  })
  storeMocks.run.mockReset().mockImplementation((sql: string, params: unknown[]) => {
    if (sql.includes('DELETE FROM audio_profiles')) {
      if (profileDeleteFailures > 0) {
        profileDeleteFailures--
        throw new Error('delete failed')
      }
      storeMocks.profile = null
      return
    }
    if (!sql.includes('INSERT INTO audio_profiles')) return
    const [recording_id, version, method, file_size, file_mtime_ms, duration_seconds, sound_seconds, sound_share,
      longest_sound_seconds, median_level, spike_count, category, ranges_json, computed_at] = params
    storeMocks.profile = {
      recording_id, version, method, file_size, file_mtime_ms, duration_seconds, sound_seconds, sound_share,
      longest_sound_seconds, median_level, spike_count, category, ranges_json, computed_at,
    }
  })
  storeMocks.emit.mockReset()
  mockRename.mockReset().mockImplementation(async (from: string, to: string) => {
    renameSync(from, to)
  })
  mockProfileAudioPath.mockReset().mockResolvedValue(makeProfile('speech'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('audio profile singleflight', () => {
  it('keeps a legacy size/mtime-current profile usable, then detects a later in-session replacement', async () => {
    const fixedTime = new Date('2020-01-01T00:00:00.000Z')
    utimesSync(recordingPath, fixedTime, fixedTime)
    const stat = statSync(recordingPath)
    storeMocks.profile = {
      recording_id: recordingId, version: 7, file_size: stat.size, file_mtime_ms: Math.round(stat.mtimeMs),
    }

    const outcome = await profileRecording(recording())

    expect(outcome).toMatchObject({ profile: null, skipped: 'current' })
    expect(mockProfileAudioPath).not.toHaveBeenCalled()

    const replacement = join(root, 'replacement.bin')
    writeFileSync(replacement, Buffer.from('other'))
    utimesSync(replacement, fixedTime, fixedTime)
    expect(statSync(replacement).size).toBe(stat.size)
    expect(statSync(replacement).mtimeMs).toBe(stat.mtimeMs)
    renameSync(replacement, recordingPath)
    expect((await profileRecording(recording())).profile?.category).toBe('speech')
    expect(mockProfileAudioPath).toHaveBeenCalledOnce()
  })

  it('shares one profile computation and one publication for concurrent consumers', async () => {
    const started = deferred()
    const release = deferred()
    mockProfileAudioPath.mockImplementation(async () => {
      started.resolve()
      await release.promise
      return makeProfile('speech')
    })

    const gate = audioProfileForTranscription(recording())
    const arrival = profileNewRecording(recordingId)
    await started.promise
    await waitForProfileCalls(1)
    release.resolve()

    const [profile] = await Promise.all([gate, arrival])
    expect(profile?.category).toBe('speech')
    expect(mockProfileAudioPath).toHaveBeenCalledOnce()
    expect(storeMocks.run.mock.calls.filter(([sql]) => String(sql).includes('INSERT INTO audio_profiles'))).toHaveLength(1)
    expect(storeMocks.emit).toHaveBeenCalledOnce()
  })

  it('does not reuse a stored profile after an atomic replacement with the same size and mtime', async () => {
    const fixedTime = new Date('2020-01-01T00:00:00.000Z')
    writeFileSync(recordingPath, Buffer.from('old'))
    utimesSync(recordingPath, fixedTime, fixedTime)
    mockProfileAudioPath.mockImplementation(async (filePath: string) => {
      const old = readFileSync(filePath, 'utf8') === 'old'
      return makeProfile(old ? 'speech' : 'silent', old ? [1] : [2])
    })

    expect((await profileRecording(recording())).profile?.category).toBe('speech')
    const before = statSync(recordingPath)
    const replacement = join(root, 'replacement.bin')
    writeFileSync(replacement, Buffer.from('new'))
    utimesSync(replacement, fixedTime, fixedTime)
    expect(statSync(replacement).size).toBe(before.size)
    expect(statSync(replacement).mtimeMs).toBe(before.mtimeMs)
    renameSync(replacement, recordingPath)

    const next = await profileRecording(recording())
    expect(next.profile?.category).toBe('silent')
    expect(mockProfileAudioPath).toHaveBeenCalledTimes(2)
    expect((storeMocks.profile as any)?.category).toBe('silent')
    expect(Array.from(readFileSync(envelopePath(recordingId)))).toEqual([2])
  })

  it('does not let a slower old-file flight overwrite or return its result after replacement', async () => {
    const fixedTime = new Date('2020-01-01T00:00:00.000Z')
    writeFileSync(recordingPath, Buffer.from('old'))
    utimesSync(recordingPath, fixedTime, fixedTime)
    const oldStarted = deferred()
    const newStarted = deferred()
    const releaseOld = deferred()
    const releaseNew = deferred()
    mockProfileAudioPath.mockImplementation(async (filePath: string) => {
      if (readFileSync(filePath, 'utf8') === 'old') {
        oldStarted.resolve()
        await releaseOld.promise
        return makeProfile('speech', [1])
      }
      newStarted.resolve()
      await releaseNew.promise
      return makeProfile('silent', [2])
    })

    const oldFlight = profileRecording(recording())
    await oldStarted.promise
    const replacement = join(root, 'replacement.bin')
    writeFileSync(replacement, Buffer.from('new'))
    utimesSync(replacement, fixedTime, fixedTime)
    renameSync(replacement, recordingPath)
    const newFlight = profileRecording(recording())
    await newStarted.promise
    releaseNew.resolve()
    expect((await newFlight).profile?.category).toBe('silent')
    releaseOld.resolve()

    const oldOutcome = await oldFlight
    expect(oldOutcome.profile).toBeNull()
    expect(oldOutcome.skipped).toBe('current')
    expect(mockProfileAudioPath).toHaveBeenCalledTimes(2)
    expect((storeMocks.profile as any)?.category).toBe('silent')
    expect(Array.from(readFileSync(envelopePath(recordingId)))).toEqual([2])
  })

  it('invalidates the profile row and envelope if envelope publication fails, then retries cleanly', async () => {
    mockRename.mockRejectedValueOnce(new Error('rename failed'))

    await expect(profileRecording(recording())).rejects.toThrow('rename failed')
    expect(storeMocks.profile).toBeNull()
    expect(existsSync(envelopePath(recordingId))).toBe(false)

    const retry = await profileRecording(recording())
    expect(retry.profile?.category).toBe('speech')
    expect(mockProfileAudioPath).toHaveBeenCalledTimes(2)
    expect(storeMocks.profile).toMatchObject({ category: 'speech' })
  })

  it('does not accept a partial row in memory if cleanup of a failed commit also fails', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    mockRename.mockRejectedValueOnce(new Error('rename failed'))
    profileDeleteFailures = 1

    try {
      await expect(profileRecording(recording())).rejects.toThrow('rename failed')
      expect(storeMocks.profile).toMatchObject({ category: 'speech' })

      const retry = await profileRecording(recording())
      expect(retry.profile?.category).toBe('speech')
      expect(retry.skipped).toBeUndefined()
      expect(mockProfileAudioPath).toHaveBeenCalledTimes(2)
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('invalidates a row when the audio changes during envelope publication and profiles the replacement', async () => {
    const fixedTime = new Date('2020-01-01T00:00:00.000Z')
    writeFileSync(recordingPath, Buffer.from('old'))
    utimesSync(recordingPath, fixedTime, fixedTime)
    mockProfileAudioPath.mockImplementation(async (filePath: string) => {
      const old = readFileSync(filePath, 'utf8') === 'old'
      return makeProfile(old ? 'speech' : 'silent', old ? [1] : [2])
    })
    mockRename.mockImplementationOnce(async (from: string, to: string) => {
      const replacement = join(root, 'replacement-during-publish.bin')
      writeFileSync(replacement, Buffer.from('new'))
      utimesSync(replacement, fixedTime, fixedTime)
      renameSync(replacement, recordingPath)
      renameSync(from, to)
    })

    const result = await profileRecording(recording())

    expect(result.profile?.category).toBe('silent')
    expect(mockProfileAudioPath).toHaveBeenCalledTimes(2)
    expect(storeMocks.profile).toMatchObject({ category: 'silent' })
    expect(Array.from(readFileSync(envelopePath(recordingId)))).toEqual([2])
  })

  it('does not share consumer-cancelable work with an uncancelled caller', async () => {
    const started = deferred()
    const release = deferred()
    let calls = 0
    mockProfileAudioPath.mockImplementation(async () => {
      calls++
      if (calls === 1) {
        started.resolve()
        await release.promise
      }
      return makeProfile('speech')
    })
    const controller = new AbortController()
    const cancelled = profileRecording(recording(), { signal: controller.signal })
    await started.promise
    const uncancelled = profileRecording(recording())
    await waitForProfileCalls(2)
    controller.abort()
    release.resolve()

    await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' })
    expect((await uncancelled).profile?.category).toBe('speech')
    expect(storeMocks.run.mock.calls.filter(([sql]) => String(sql).includes('INSERT INTO audio_profiles'))).toHaveLength(1)
  })

  it('finishes and announces a consistent profile if cancellation arrives during commit', async () => {
    const controller = new AbortController()
    const renameStarted = deferred()
    const finishRename = deferred()
    mockRename.mockImplementationOnce(async (from: string, to: string) => {
      renameStarted.resolve()
      await finishRename.promise
      renameSync(from, to)
    })

    const profile = audioProfileForTranscription(recording(), { signal: controller.signal })
    await renameStarted.promise
    controller.abort()
    finishRename.resolve()

    await expect(profile).resolves.toMatchObject({ category: 'speech' })
    expect(storeMocks.profile).toMatchObject({ category: 'speech' })
    expect(Array.from(readFileSync(envelopePath(recordingId)))).toEqual([1])
    expect(storeMocks.emit).toHaveBeenCalledOnce()
  })

  it('keeps decoder options isolated while force bypasses a cached profile', async () => {
    const started = deferred()
    const release = deferred()
    const decodeA = vi.fn(async () => new Float32Array([1]))
    const decodeB = vi.fn(async () => new Float32Array([2]))
    mockProfileAudioPath.mockImplementation(async (_path: string, decode: typeof decodeA) => {
      started.resolve()
      await release.promise
      return makeProfile(decode === decodeA ? 'speech' : 'noise')
    })

    const first = profileRecording(recording(), { decode: decodeA })
    await started.promise
    const second = profileRecording(recording(), { decode: decodeB })
    await waitForProfileCalls(2)
    release.resolve()
    await Promise.all([first, second])

    expect(mockProfileAudioPath).toHaveBeenCalledTimes(2)
    const beforeForce = mockProfileAudioPath.mock.calls.length
    await profileRecording(recording(), { force: true })
    expect(mockProfileAudioPath).toHaveBeenCalledTimes(beforeForce + 1)
  })
})

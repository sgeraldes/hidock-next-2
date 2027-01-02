/**
 * Audio profiles on disk and in the database, and the pass that fills them.
 *
 * Spec: docs/superpowers/specs/2026-09-24-recording-checks-design.md
 *
 * One profile per recording, computed once and reused: the summary row in
 * `audio_profiles` (what the Library filters and labels on), the per-frame
 * envelope as a file in the cache folder (one byte per 36 ms frame, for the
 * waveform and later stages). A profile is current while its rule version, the
 * file size and the file's modification time match. The pass selects rows
 * whose version or recorded file size differ; a profile request checks the
 * modification time too.
 *
 * Silent and noise-only recordings are rated "no value" through the same
 * guarded path the duration gate uses: AI ratings are replaced (audio with no
 * sound outranks a rating of text the transcriber invented for it), a rating
 * the owner set is never touched, and personal recordings are never rated (the
 * privacy predicate every automatic rater follows). When a later profile finds
 * speech, the audio verdict is taken back. Too short is a label only: the
 * owner asked for those to be left for manual processing, not judged.
 */

import { existsSync, mkdirSync, statSync } from 'fs'
import { rename, unlink, writeFile } from 'fs/promises'
import { join } from 'path'
import { getRowsModified, queryAll, queryOne, refreshTranscriptIntegrityForRecording, run } from './database'
import { getCachePath } from './file-storage'
import {
  AUDIO_PROFILE_VERSION,
  profileAudioPath,
  type AudioCategory,
  type AudioProfile,
} from './audio-profile'
import { applyCaptureValueClassification, recomputeAudioWarnings, type ValueClassification } from './value-classification'
import { syncTrustVerdicts } from './transcript-trust'

export interface AudioProfileRow {
  recording_id: string
  version: number
  method: string
  file_size: number | null
  file_mtime_ms: number | null
  duration_seconds: number | null
  sound_seconds: number | null
  sound_share: number | null
  longest_sound_seconds: number | null
  median_level: number | null
  spike_count: number | null
  category: AudioCategory
  ranges_json: string | null
  computed_at: string
}

export function envelopePath(recordingId: string): string {
  return join(getCachePath(), 'audio-envelope', `${recordingId}.u8`)
}

export function getAudioProfile(recordingId: string): AudioProfileRow | null {
  return queryOne<AudioProfileRow>('SELECT * FROM audio_profiles WHERE recording_id = ?', [recordingId]) ?? null
}

interface ProfileFileSnapshot {
  size: number
  mtimeMs: number
  identity: string
}

function profileFileSnapshot(filePath: string): ProfileFileSnapshot {
  const stat = statSync(filePath, { bigint: true })
  return {
    size: Number(stat.size),
    mtimeMs: Number(stat.mtimeNs) / 1_000_000,
    // `size` and rounded mtime alone can identify a replaced file as current.
    // Keep the filesystem identity and nanosecond change times as well.
    identity: JSON.stringify({
      path: filePath,
      device: stat.dev.toString(),
      inode: stat.ino.toString(),
      size: stat.size.toString(),
      mtimeNs: stat.mtimeNs.toString(),
      ctimeNs: stat.ctimeNs.toString(),
      birthtimeNs: stat.birthtimeNs.toString(),
    }),
  }
}

function profileTempPath(path: string): string {
  return `${path}.${process.pid}.${++profileTempSequence}.tmp`
}

let profileTempSequence = 0
const profileFlights = new Map<string, Promise<ProfileOutcome>>()
const latestObservedIdentity = new Map<string, string>()
const observedProfileIdentity = new Map<string, string>()
const profileWriteTails = new Map<string, Promise<void>>()
const invalidProfileIdentity = '\0invalid'
const decoderIds = new WeakMap<NonNullable<{ decode?: (path: string) => Promise<Float32Array> }['decode']>, number>()
let nextDecoderId = 1
const profileOutcomeFiles = new WeakMap<ProfileOutcome, { path: string; identity: string }>()

function decoderIdentity(decode?: (path: string) => Promise<Float32Array>): string {
  if (!decode) return 'default'
  let id = decoderIds.get(decode)
  if (!id) {
    id = nextDecoderId++
    decoderIds.set(decode, id)
  }
  return String(id)
}

function abortIfRequested(signal?: AbortSignal): void {
  if (!signal?.aborted) return
  if (signal.reason !== undefined) throw signal.reason
  const error = new Error('Audio profiling was aborted')
  error.name = 'AbortError'
  throw error
}

function snapshotIsCurrent(recordingId: string, filePath: string, snapshot: ProfileFileSnapshot): boolean {
  if (latestObservedIdentity.get(recordingId) !== snapshot.identity) return false
  try {
    return profileFileSnapshot(filePath).identity === snapshot.identity
  } catch {
    return false
  }
}

function profileOutcomeIsCurrent(outcome: ProfileOutcome): boolean {
  const source = profileOutcomeFiles.get(outcome)
  if (!source || !outcome.profile) return false
  try {
    const snapshot = profileFileSnapshot(source.path)
    return snapshot.identity === source.identity && latestObservedIdentity.get(outcome.recordingId) === source.identity &&
      observedProfileIdentity.get(outcome.recordingId) === source.identity &&
      isProfileCurrent(getAudioProfile(outcome.recordingId), snapshot.size, snapshot.mtimeMs)
  } catch {
    return false
  }
}

async function removeTempFile(path: string): Promise<void> {
  try { await unlink(path) } catch { /* temp file may already have been renamed or removed */ }
}

async function invalidateProfileCache(recordingId: string, envelope: string): Promise<void> {
  observedProfileIdentity.set(recordingId, invalidProfileIdentity)
  run('DELETE FROM audio_profiles WHERE recording_id = ?', [recordingId])
  await removeTempFile(envelope)
}

async function withProfileWriteLock<T>(recordingId: string, work: () => Promise<T>): Promise<T> {
  const previous = profileWriteTails.get(recordingId) ?? Promise.resolve()
  let release!: () => void
  const current = new Promise<void>((resolve) => { release = resolve })
  const tail = previous.then(() => current)
  profileWriteTails.set(recordingId, tail)
  await previous
  try {
    return await work()
  } finally {
    release()
    if (profileWriteTails.get(recordingId) === tail) profileWriteTails.delete(recordingId)
  }
}

export function isProfileCurrent(row: AudioProfileRow | null, size: number, mtimeMs: number): boolean {
  return !!row && row.version === AUDIO_PROFILE_VERSION && row.file_size === size && row.file_mtime_ms === Math.round(mtimeMs)
}

/** Verdicts that rate a recording "no value". Speech and too short change no rating. */
const VALUE_BY_CATEGORY: Partial<Record<AudioCategory, ValueClassification>> = {
  silent: { value: 'none', reasons: ['silent_audio'], confidence: 1 },
  noise: { value: 'none', reasons: ['noise_only'], confidence: 1 },
}

/**
 * Take back a "no value" rating this check gave, when the audio turns out to
 * hold speech after all (a replaced file, a rule change). The capture goes back
 * to unrated so the content classifier decides. Mirrors clearStopwatchVerdict
 * for the duration gate.
 */
export function clearAudioVerdict(recordingId: string): number {
  run(
    `UPDATE knowledge_captures
        SET quality_rating = 'unrated', quality_reasons = NULL, quality_source = NULL,
            quality_method = NULL, quality_confidence = NULL, quality_assessed_at = NULL
      WHERE source_recording_id = ?
        AND quality_source = 'ai'
        AND quality_method = 'audio'
        AND quality_rating IN ('garbage', 'low-value')`,
    [recordingId]
  )
  return getRowsModified()
}

/** Rate the recording's captures from its audio. Returns how many were changed. */
export function applyAudioValueVerdict(recordingId: string, category: AudioCategory): number {
  const verdict = VALUE_BY_CATEGORY[category]
  if (!verdict) return category === 'speech' ? clearAudioVerdict(recordingId) : 0
  const captures = queryAll<{ id: string }>(
    `SELECT kc.id FROM knowledge_captures kc
       JOIN recordings r ON r.id = kc.source_recording_id
      WHERE kc.source_recording_id = ? AND kc.deleted_at IS NULL
        AND COALESCE(kc.quality_source, '') != 'user'
        AND COALESCE(r.personal, 0) = 0`,
    [recordingId]
  )
  let changed = 0
  for (const capture of captures) {
    if (applyCaptureValueClassification(capture.id, verdict, 'audio').applied) changed++
  }
  return changed
}

export interface ProfileOutcome {
  recordingId: string
  profile: AudioProfile | null
  /** Why no profile was computed. */
  skipped?: 'no-file' | 'current' | 'changed-file'
  capturesRated: number
}

/**
 * Profile one recording now (or return early when its profile is current and
 * `force` is not set). Scans the published recording in bounded reads.
 */
export async function profileRecording(
  recording: { id: string; file_path: string | null },
  options: { force?: boolean; decode?: (path: string) => Promise<Float32Array>; signal?: AbortSignal } = {}
): Promise<ProfileOutcome> {
  return profileRecordingAttempt(recording, options, 0)
}

async function profileRecordingAttempt(
  recording: { id: string; file_path: string | null },
  options: { force?: boolean; decode?: (path: string) => Promise<Float32Array>; signal?: AbortSignal },
  fileChangeRetries: number
): Promise<ProfileOutcome> {
  abortIfRequested(options.signal)
  if (!recording.file_path || !existsSync(recording.file_path)) {
    return { recordingId: recording.id, profile: null, skipped: 'no-file', capturesRated: 0 }
  }
  const snapshot = profileFileSnapshot(recording.file_path)
  latestObservedIdentity.set(recording.id, snapshot.identity)
  const currentRow = isProfileCurrent(getAudioProfile(recording.id), snapshot.size, snapshot.mtimeMs)
  const knownIdentity = observedProfileIdentity.get(recording.id)
  const identityIsCurrent = knownIdentity === undefined || knownIdentity === snapshot.identity
  if (!options.force && currentRow && identityIsCurrent) {
    observedProfileIdentity.set(recording.id, snapshot.identity)
    if (snapshotIsCurrent(recording.id, recording.file_path, snapshot)) {
      return { recordingId: recording.id, profile: null, skipped: 'current', capturesRated: 0 }
    }
    if (fileChangeRetries < 1) return profileRecordingAttempt(recording, options, fileChangeRetries + 1)
    return { recordingId: recording.id, profile: null, skipped: 'changed-file', capturesRated: 0 }
  }

  const flightKey = [recording.id, AUDIO_PROFILE_VERSION, snapshot.identity, decoderIdentity(options.decode)].join('\0')
  const compute = () => computeProfile(recording, snapshot, options)
  let outcome: ProfileOutcome
  if (options.signal) {
    // A consumer-owned signal must never abort work another consumer is awaiting.
    outcome = await compute()
  } else {
    const currentFlight = profileFlights.get(flightKey)
    if (currentFlight) {
      outcome = await currentFlight
    } else {
      const flight = Promise.resolve().then(compute).finally(() => {
        if (profileFlights.get(flightKey) === flight) profileFlights.delete(flightKey)
      })
      profileFlights.set(flightKey, flight)
      outcome = await flight
    }
  }

  if (outcome.skipped === 'changed-file' && fileChangeRetries < 1) {
    abortIfRequested(options.signal)
    return profileRecordingAttempt(recording, options, fileChangeRetries + 1)
  }
  return outcome
}

async function computeProfile(
  recording: { id: string; file_path: string | null },
  snapshot: ProfileFileSnapshot,
  options: { force?: boolean; decode?: (path: string) => Promise<Float32Array>; signal?: AbortSignal }
): Promise<ProfileOutcome> {
  const filePath = recording.file_path
  if (!filePath) return { recordingId: recording.id, profile: null, skipped: 'no-file', capturesRated: 0 }
  abortIfRequested(options.signal)
  const changed = (): ProfileOutcome => ({ recordingId: recording.id, profile: null, skipped: 'changed-file', capturesRated: 0 })
  const profile = await profileAudioPath(filePath, options.decode, options.signal)
  abortIfRequested(options.signal)
  if (!snapshotIsCurrent(recording.id, filePath, snapshot)) return changed()

  const dir = join(getCachePath(), 'audio-envelope')
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  const envelope = envelopePath(recording.id)
  const tempEnvelope = profileTempPath(envelope)
  try {
    const committed = await withProfileWriteLock(recording.id, async () => {
      if (!snapshotIsCurrent(recording.id, filePath, snapshot)) return false
      await writeFile(tempEnvelope, profile.envelope)
      abortIfRequested(options.signal)
      if (!snapshotIsCurrent(recording.id, filePath, snapshot)) return false
      let profileWriteAttempted = false
      try {
        profileWriteAttempted = true
        run(
          `INSERT INTO audio_profiles (recording_id, version, method, file_size, file_mtime_ms, duration_seconds,
              sound_seconds, sound_share, longest_sound_seconds, median_level, spike_count, category, ranges_json, computed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(recording_id) DO UPDATE SET
              version = excluded.version, method = excluded.method, file_size = excluded.file_size,
              file_mtime_ms = excluded.file_mtime_ms, duration_seconds = excluded.duration_seconds,
              sound_seconds = excluded.sound_seconds, sound_share = excluded.sound_share,
              longest_sound_seconds = excluded.longest_sound_seconds, median_level = excluded.median_level,
              spike_count = excluded.spike_count, category = excluded.category, ranges_json = excluded.ranges_json,
              computed_at = excluded.computed_at`,
          [
            recording.id,
            profile.version,
            profile.method,
            snapshot.size,
            Math.round(snapshot.mtimeMs),
            profile.durationSeconds,
            profile.soundSeconds,
            profile.soundShare,
            profile.longestSoundSeconds,
            profile.medianLevel,
            profile.spikeCount,
            profile.category,
            JSON.stringify(profile.ranges),
            new Date().toISOString(),
          ]
        )
        // Once the row write starts, finish the envelope commit even if the
        // caller aborts. The row and envelope must either agree or be removed.
        observedProfileIdentity.set(recording.id, snapshot.identity)
        if (!snapshotIsCurrent(recording.id, filePath, snapshot)) {
          await invalidateProfileCache(recording.id, envelope)
          return false
        }
        await rename(tempEnvelope, envelope)
        if (!snapshotIsCurrent(recording.id, filePath, snapshot)) {
          await invalidateProfileCache(recording.id, envelope)
          return false
        }
        return true
      } catch (error) {
        if (profileWriteAttempted) {
          try {
            await invalidateProfileCache(recording.id, envelope)
          } catch (invalidateError) {
            console.error(
              `[AudioProfile] ${recording.id}: could not invalidate partial profile: ` +
                `${invalidateError instanceof Error ? invalidateError.message : invalidateError}`
            )
          }
        }
        throw error
      }
    })
    if (!committed) return changed()
    observedProfileIdentity.set(recording.id, snapshot.identity)
  } finally {
    await removeTempFile(tempEnvelope)
  }

  const capturesRated = applyAudioValueVerdict(recording.id, profile.category)
  // The transcript is judged against this audio too (text over noise, more
  // words than the sound holds), so a new profile checks it again.
  try {
    refreshTranscriptIntegrityForRecording(recording.id)
    syncTrustVerdicts(recording.id)
  } catch (error) {
    console.warn(`[AudioProfile] ${recording.id}: transcript check failed: ${error instanceof Error ? error.message : error}`)
  }
  const outcome = { recordingId: recording.id, profile, capturesRated }
  observedProfileIdentity.set(recording.id, snapshot.identity)
  profileOutcomeFiles.set(outcome, { path: filePath, identity: snapshot.identity })
  return outcome
}

export interface BackfillProgress {
  total: number
  done: number
  profiled: number
  byCategory: Record<AudioCategory, number>
  capturesRated: number
  failed: number
}

/**
 * Recordings whose profile is missing, from an older rule version, or taken
 * from a file of another size (a complete copy replacing a short download).
 */
export function recordingsNeedingProfile(): { id: string; file_path: string | null }[] {
  return queryAll<{ id: string; file_path: string | null }>(
    `SELECT r.id, r.file_path
       FROM recordings r
       LEFT JOIN audio_profiles ap ON ap.recording_id = r.id
      WHERE r.deleted_at IS NULL
        AND r.file_path IS NOT NULL AND r.file_path != ''
        AND (ap.recording_id IS NULL OR ap.version != ?
             OR (r.file_size IS NOT NULL AND r.file_size > 0 AND ap.file_size IS NOT r.file_size))
      ORDER BY r.date_recorded DESC`,
    [AUDIO_PROFILE_VERSION]
  )
}

/** Tell the windows that labels and ratings may have changed. */
async function announce(progress: Pick<BackfillProgress, 'profiled' | 'byCategory' | 'capturesRated'>): Promise<void> {
  if (progress.profiled === 0) return
  // The audio numbers the audio-versus-transcript warning reads just changed.
  // Refresh the stored warnings first, so labels and warnings agree when the
  // Library reloads (the boot refresh may have run before this pass finished).
  try {
    await recomputeAudioWarnings()
  } catch (error) {
    console.warn('[AudioProfile] could not refresh evaluation warnings:', error)
  }
  try {
    const { getEventBus } = await import('./event-bus')
    getEventBus().emitDomainEvent({
      type: 'audio:profiles-updated',
      timestamp: new Date().toISOString(),
      payload: {
        profiled: progress.profiled,
        silent: progress.byCategory.silent,
        noise: progress.byCategory.noise,
        tooShort: progress.byCategory.too_short,
        capturesRated: progress.capturesRated,
      },
    })
  } catch (error) {
    console.warn('[AudioProfile] could not announce the update:', error)
  }
}

const profileAnnouncements = new WeakMap<ProfileOutcome, Promise<void>>()

async function announceProfileOutcomes(outcomes: ProfileOutcome[]): Promise<void> {
  const existing = outcomes.map((outcome) => profileAnnouncements.get(outcome)).filter((promise): promise is Promise<void> => !!promise)
  const fresh = outcomes.filter((outcome) => outcome.profile && profileOutcomeIsCurrent(outcome) && !profileAnnouncements.has(outcome))
  if (fresh.length === 0) {
    await Promise.all(existing)
    return
  }
  const byCategory = { too_short: 0, silent: 0, noise: 0, speech: 0 } as Record<AudioCategory, number>
  let capturesRated = 0
  for (const outcome of fresh) {
    if (outcome.profile) byCategory[outcome.profile.category]++
    capturesRated += outcome.capturesRated
  }
  const announcement = announce({ profiled: fresh.length, byCategory, capturesRated })
  for (const outcome of fresh) profileAnnouncements.set(outcome, announcement)
  await Promise.all([...existing, announcement])
}

/** A recording that just arrived: profile it now (unless current) and announce it. Never throws. */
export async function profileNewRecording(recordingId: string): Promise<void> {
  try {
    const recording = queryOne<{ id: string; file_path: string | null }>(
      'SELECT id, file_path FROM recordings WHERE id = ? AND deleted_at IS NULL',
      [recordingId]
    )
    if (!recording) return
    const outcome = await profileRecording(recording)
    if (!outcome.profile) return
    await announceProfileOutcomes([outcome])
  } catch (error) {
    console.warn(`[AudioProfile] ${recordingId}: ${error instanceof Error ? error.message : error}`)
  }
}

/**
 * The profile the transcription gate decides on: the stored one when it is
 * current, otherwise computed now (milliseconds for a device file) and
 * announced. Null when the file is missing. Throws when the file cannot be
 * read or profiled; the caller falls back to the ffmpeg preflight.
 */
export async function audioProfileForTranscription(
  recording: { id: string; file_path: string | null },
  options: { decode?: (path: string) => Promise<Float32Array>; signal?: AbortSignal; cachedOnly?: boolean } = {}
): Promise<AudioProfileRow | null> {
  if (options.cachedOnly) {
    abortIfRequested(options.signal)
    if (!recording.file_path || !existsSync(recording.file_path)) return null
    const snapshot = profileFileSnapshot(recording.file_path)
    const row = getAudioProfile(recording.id)
    const observed = observedProfileIdentity.get(recording.id)
    return isProfileCurrent(row, snapshot.size, snapshot.mtimeMs) &&
      (observed === undefined || observed === snapshot.identity) &&
      profileFileSnapshot(recording.file_path).identity === snapshot.identity ? row : null
  }
  const outcome = await profileRecording(recording, { decode: options.decode, signal: options.signal })
  if (outcome.profile) {
    await announceProfileOutcomes([outcome])
  }
  if (outcome.skipped === 'no-file' || outcome.skipped === 'changed-file') return null
  return getAudioProfile(recording.id)
}

/** Profile one recording on request (Re-process, or a check that found something wrong) and announce it. */
export async function profileRecordingNow(recordingId: string): Promise<ProfileOutcome> {
  const recording = queryOne<{ id: string; file_path: string | null }>(
    'SELECT id, file_path FROM recordings WHERE id = ? AND deleted_at IS NULL',
    [recordingId]
  )
  if (!recording) throw new Error('No such recording')
  const outcome = await profileRecording(recording, { force: true })
  if (outcome.profile) {
    await announceProfileOutcomes([outcome])
  }
  return outcome
}

let running: Promise<BackfillProgress> | null = null

/**
 * Profile every recording that needs it, one at a time, yielding between
 * files so the app stays responsive. `pauseWhile` lets a heavier job (a
 * transcription in progress) take the machine; the pass waits and resumes.
 * One pass at a time: a second call returns the running one.
 */
export function backfillAudioProfiles(
  options: {
    gapMs?: number
    /** Tests: decode without ffmpeg. */
    decode?: (path: string) => Promise<Float32Array>
    pauseWhile?: () => boolean
    shouldStop?: () => boolean
    onProgress?: (progress: BackfillProgress) => void
  } = {}
): Promise<BackfillProgress> {
  if (running) return running
  const gapMs = options.gapMs ?? 25
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
  running = (async () => {
    const todo = recordingsNeedingProfile()
    const profiledOutcomes: ProfileOutcome[] = []
    const progress: BackfillProgress = {
      total: todo.length,
      done: 0,
      profiled: 0,
      byCategory: { too_short: 0, silent: 0, noise: 0, speech: 0 },
      capturesRated: 0,
      failed: 0,
    }
    for (const recording of todo) {
      if (options.shouldStop?.()) break
      while (options.pauseWhile?.() && !options.shouldStop?.()) await wait(5000)
      try {
        const outcome = await profileRecording(recording, { decode: options.decode })
        if (outcome.profile) {
          profiledOutcomes.push(outcome)
          progress.profiled++
          progress.byCategory[outcome.profile.category]++
          progress.capturesRated += outcome.capturesRated
        }
      } catch (error) {
        progress.failed++
        console.warn(`[AudioProfile] ${recording.id}: ${error instanceof Error ? error.message : error}`)
      }
      progress.done++
      options.onProgress?.(progress)
      await wait(gapMs)
    }
    const { too_short, silent, noise, speech } = progress.byCategory
    console.log(
      `[AudioProfile] profiled ${progress.profiled}/${progress.total}: ${speech} speech, ${noise} noise only, ` +
        `${silent} silent, ${too_short} too short; ${progress.capturesRated} capture(s) rated no value` +
        (progress.failed ? `; ${progress.failed} failed` : '')
    )
    await announceProfileOutcomes(profiledOutcomes)
    return progress
  })().finally(() => {
    running = null
  })
  return running
}

import { assessTranscriptIntegrity } from './transcript-integrity'
import { parseAndAssessDiarization } from './diarization-quality'
import { createReadStream } from 'fs'
import { createHash } from 'crypto'

/** Stream the original immediately before the synchronous CAS; never buffer a recording. */
export async function measureSpeakerSourceHash(filePath: string, shouldContinue: () => boolean): Promise<string> {
  const hash = createHash('sha256')
  for await (const bytes of createReadStream(filePath)) {
    if (!shouldContinue()) throw new Error('Speaker enrichment cancelled before commit')
    hash.update(bytes)
  }
  if (!shouldContinue()) throw new Error('Speaker enrichment cancelled before commit')
  return hash.digest('hex')
}

export interface SpeakerEnrichmentStore {
  get<T>(sql: string, values: unknown[]): T | undefined
  run(sql: string, values: unknown[]): unknown
  transaction<T>(action: () => T): T
}

export interface SpeakerEnrichmentInput {
  recordingId: string
  transcriptId: string
  expectedFullText: string
  expectedSpeakers: string
  speakers: string
  expectedFilePath: string
  expectedAudioSha256: string
  /** Independently remeasured from the current source immediately before commit. */
  measuredAudioSha256: string
  diarizationRunId?: string
}

/** Hashing is the last await. Eligibility and the transactional CAS follow immediately. */
export async function commitChannelSpeakerEnrichment(store: SpeakerEnrichmentStore,
  input: Omit<SpeakerEnrichmentInput, 'measuredAudioSha256'>, shouldContinue: () => boolean) {
  if (!shouldContinue()) throw new Error('Speaker enrichment cancelled before commit')
  const measuredAudioSha256 = await measureSpeakerSourceHash(input.expectedFilePath, shouldContinue)
  if (!shouldContinue()) throw new Error('Speaker enrichment cancelled before commit')
  return applyChannelSpeakerEnrichment(store, { ...input, measuredAudioSha256 })
}

function channelText(json: string): string[] | null {
  let rows: unknown
  try { rows = JSON.parse(json) } catch { return null }
  if (!Array.isArray(rows) || !rows.length || rows.some(row => !row || typeof row !== 'object' ||
    (row.sourceChannel !== 0 && row.sourceChannel !== 1) || typeof row.text !== 'string')) return null
  return [0, 1].map(channel => rows.filter(row => row.sourceChannel === channel)
    .map(row => row.text).join(' ').replace(/\s+/g, ' ').trim())
}

const normalized = (text: string) => text.replace(/\s+/g, ' ').trim()
function derivedIntervalsOnly(beforeJson: string, afterJson: string, duration: number): boolean {
  const before = JSON.parse(beforeJson), after = JSON.parse(afterJson)
  for (const channel of [0, 1]) {
    const source = before.filter((row: any) => row.sourceChannel === channel)
    const target = after.filter((row: any) => row.sourceChannel === channel)
    let cursor = 0
    for (const parent of source) {
      const pieces: any[] = []
      let text = ''
      while (cursor < target.length && normalized(text) !== normalized(parent.text)) {
        const piece = target[cursor++]
        if (!normalized(piece.text) || typeof piece.start !== 'number' || typeof piece.end !== 'number' ||
          !Number.isFinite(piece.start) || !Number.isFinite(piece.end) || piece.start < 0 || piece.end <= piece.start ||
          piece.end > duration + 0.5 || piece.start < parent.start - 0.05 || piece.end > parent.end + 0.05 ||
          piece.channelRole !== parent.channelRole || piece.channelProvenance !== parent.channelProvenance) return false
        pieces.push(piece)
        text += ' ' + piece.text
        if (!normalized(parent.text).startsWith(normalized(text))) return false
      }
      if (!pieces.length || normalized(text) !== normalized(parent.text)) return false
      if (pieces.length === 1) {
        if (pieces[0].start !== parent.start || pieces[0].end !== parent.end) return false
      } else {
        if (!Array.isArray(parent.words) || pieces.some(piece => piece.speakerSplit?.kind !== 'word-aligned' ||
          piece.speakerSplit.originalStart !== parent.start || piece.speakerSplit.originalEnd !== parent.end || !Array.isArray(piece.words))) return false
        const words = pieces.flatMap(piece => piece.words)
        if (JSON.stringify(words) !== JSON.stringify(parent.words)) return false
      }
    }
    if (cursor !== target.length) return false
  }
  return true
}

function problemKey(value: any): string {
  return value && typeof value === 'object' ? `${value.status ?? ''}|${(value.issues ?? []).map((i: any) => `${i.code}:${i.count ?? ''}`).sort().join(',')}` : ''
}

/** Main-only acoustic enrichment. Never accepts a renderer edit or re-runs ASR/indexing. */
export function applyChannelSpeakerEnrichment(store: SpeakerEnrichmentStore, input: SpeakerEnrichmentInput):
  { status: 'updated' | 'unchanged' } | { status: 'rejected'; reason: string } {
  const reject = (reason: string) => ({ status: 'rejected' as const, reason })
  if (!/^[a-f0-9]{64}$/.test(input.expectedAudioSha256) || input.measuredAudioSha256 !== input.expectedAudioSha256) {
    return reject('source-audio-changed')
  }
  const originalText = channelText(input.expectedSpeakers)
  const nextText = channelText(input.speakers)
  if (!originalText || !nextText || JSON.stringify(originalText) !== JSON.stringify(nextText)) {
    return reject('channel-text-changed')
  }
  return store.transaction(() => {
    const row = store.get<{ speakers: string; full_text: string; file_path: string; duration_seconds: number; integrity_json: string | null }>(
      `SELECT t.speakers,t.full_text,t.integrity_json,r.file_path,r.duration_seconds FROM transcripts t
       JOIN recordings r ON r.id=t.recording_id WHERE t.id=? AND t.recording_id=?`,
      [input.transcriptId, input.recordingId])
    if (!row || row.speakers !== input.expectedSpeakers || row.full_text !== input.expectedFullText ||
      row.file_path !== input.expectedFilePath) return reject('transcript-or-source-changed')
    if (!Number.isFinite(row.duration_seconds) || row.duration_seconds <= 0) return reject('measured-duration-unavailable')
    if (!derivedIntervalsOnly(input.expectedSpeakers, input.speakers, row.duration_seconds)) return reject('turn-provenance-changed')
    const layout = store.get<{ count: number }>(
      'SELECT COUNT(*) AS count FROM recording_audio_layouts WHERE recording_id=? AND source_sha=?',
      [input.recordingId, input.expectedAudioSha256])
    if (!layout?.count) return reject('source-layout-unavailable')
    // Any index-based or label binding needs explicit remapping before a split.
    // Retain it untouched and decline this automatic enrichment instead.
    for (const table of ['transcript_speakers', 'turn_speaker_overrides', 'speaker_splits']) {
      if (store.get<{ count: number }>(`SELECT COUNT(*) AS count FROM ${table} WHERE recording_id=?`, [input.recordingId])?.count) {
        return reject('manual-speaker-bindings-present')
      }
    }
    if (row.speakers === input.speakers) return { status: 'unchanged' as const }
    const profile = store.get<{ category: string; sound_seconds: number | null }>(
      'SELECT category,sound_seconds FROM audio_profiles WHERE recording_id=?', [input.recordingId])
    const integrity = assessTranscriptIntegrity(input.speakers, row.duration_seconds,
      profile ? { category: profile.category, soundSeconds: profile.sound_seconds } : null)
    const quality = parseAndAssessDiarization(input.speakers, row.duration_seconds)
    let previous: unknown = null
    try { previous = row.integrity_json ? JSON.parse(row.integrity_json) : null } catch { /* no accepted findings */ }
    const sameProblems = previous !== null && problemKey(previous) === problemKey(integrity)
    store.run(`UPDATE transcripts SET speakers=?,diarization_quality_status=?,diarization_quality=?,
      integrity_status=?,integrity_json=?,integrity_version=?,integrity_accepted_at=CASE WHEN ? THEN integrity_accepted_at ELSE NULL END,
      validity_version=NULL,diarization_run_id=COALESCE(?,diarization_run_id)
      WHERE id=? AND recording_id=?`, [input.speakers, quality.status, JSON.stringify(quality), integrity.status,
      JSON.stringify(integrity), integrity.version, sameProblems ? 1 : 0, input.diarizationRunId ?? null, input.transcriptId, input.recordingId])
    const saved = store.get<{ speakers: string; full_text: string }>('SELECT speakers,full_text FROM transcripts WHERE id=?', [input.transcriptId])
    if (saved?.speakers !== input.speakers || saved.full_text !== input.expectedFullText) {
      throw new Error('Speaker enrichment readback failed; transaction must roll back')
    }
    return { status: 'updated' as const }
  })
}

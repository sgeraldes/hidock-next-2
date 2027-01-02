import { createHash } from 'crypto'
import { lstatSync, realpathSync } from 'fs'
import { dirname, extname, join } from 'path'
import { RECORDING_AUDIO_EXTENSIONS } from '../../../src/shared/audio-extensions'
import { splitOnInlineTurns } from '../../../src/shared/inline-turns'
import type { TimingSegment } from '../../../src/shared/transcript-timing'
import { AgentToolError, type AgentTranscriptionTools } from './agent-mcp'
import { privateAgentTranscriptionRefusal } from './agent-transcription-privacy'
import { getConfig } from './config'
import { getRecordingById, getTranscriptByRecordingId, queryAll, queryOne } from './database'
import { importExternalRecording } from './external-recording-import'
import { isFeatureEnabled } from './feature-gate'
import { filterEligibleRecordingIds, isRecordingEligible, isRecordingTranscribable } from './recording-eligibility'
import { submitTargetedTranscriptions } from './transcription'

const STAGING_DIRECTORY = 'agent-audio'
const MAX_AUDIO_BYTES = 128 * 1024 * 1024
const SEARCH_SCAN_LIMIT = 1000
const TRANSCRIPT_PAGE_BYTES = 1600
const TRANSCRIPT_FRAGMENT_BYTES = 640

type TranscriptCursor = { index: number; offset: number }
type TranscriptSegment = { speaker: string | null; start: number | null; end: number | null; text: string }
type TranscriptSegmentFragment = TranscriptSegment & {
  index: number
  speakerOffset: number
  textOffset: number
  segmentComplete: boolean
}

interface RecordingSummary {
  recordingId: string
  filename: string
  dateRecorded: string
  durationSeconds: number | null
  transcriptionStatus: string
  hasTranscript: number
}

function validateKeys(args: Record<string, unknown>, allowed: string[]): void {
  if (Object.keys(args).some(key => !allowed.includes(key))) throw new AgentToolError('Unexpected tool argument. See tools/list for the accepted fields.')
}

function recordingIdArg(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 200) throw new AgentToolError('recordingId must be 1–200 characters.')
  return value
}

function searchRecordings(args: Record<string, unknown>): Record<string, unknown> {
  validateKeys(args, ['query', 'limit'])
  const query = args.query === undefined ? '' : args.query
  const limit = args.limit === undefined ? 20 : args.limit
  if (typeof query !== 'string' || query.length > 200) throw new AgentToolError('query must be a string of at most 200 characters.')
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 50) throw new AgentToolError('limit must be an integer from 1 to 50.')
  const pattern = `%${query.trim().replace(/[\\%_]/g, '\\$&')}%`
  const rows = queryAll<RecordingSummary>(
    `SELECT r.id AS recordingId, COALESCE(NULLIF(r.original_filename, ''), r.filename) AS filename,
       r.date_recorded AS dateRecorded, r.duration_seconds AS durationSeconds, r.transcription_status AS transcriptionStatus,
       EXISTS(SELECT 1 FROM transcripts t WHERE t.recording_id = r.id) AS hasTranscript
     FROM recordings r LEFT JOIN meetings m ON m.id = r.meeting_id
     WHERE r.deleted_at IS NULL AND COALESCE(r.personal, 0) = 0 AND COALESCE(r.location, '') <> 'deleted'
       AND (r.filename LIKE ? ESCAPE '\\' OR r.original_filename LIKE ? ESCAPE '\\' OR m.subject LIKE ? ESCAPE '\\')
     ORDER BY r.date_recorded DESC, r.id ASC LIMIT ?`, [pattern, pattern, pattern, SEARCH_SCAN_LIMIT + 1])
  const scanned = rows.slice(0, SEARCH_SCAN_LIMIT)
  const { eligible, failClosed } = filterEligibleRecordingIds(scanned.map(row => row.recordingId))
  if (failClosed) throw new AgentToolError('HiDock could not verify recording eligibility. Retry the search.')
  const visible = scanned.filter(row => eligible.has(row.recordingId))
  return {
    recordings: visible.slice(0, limit).map(row => ({ ...row, hasTranscript: Boolean(row.hasTranscript) })),
    truncated: rows.length > SEARCH_SCAN_LIMIT || visible.length > limit,
  }
}

function transcriptSegments(text: string, speakers: string | null | undefined): TranscriptSegment[] {
  let stored: unknown
  try { stored = JSON.parse(speakers ?? 'null') } catch { stored = null }
  const rows: TimingSegment[] = Array.isArray(stored)
    ? stored.filter(row => row && typeof row.text === 'string' && row.text.trim())
    : []
  // The shared splitter handles legacy inline timing markers. A text-only row
  // starts untimed unless the source text itself contains those markers.
  const textOnly = rows.length === 0
  const turns: TimingSegment[] = !textOnly
    ? rows.filter(row => !row.timingHidden && !row.sectionReplacedBy).flatMap(splitOnInlineTurns)
    : splitOnInlineTurns<TimingSegment>({ text, start: NaN })
  return turns.map(turn => ({
    speaker: typeof turn.speaker === 'string' ? turn.speaker : null,
    start: (!textOnly || turn.speaker !== undefined) && Number.isFinite(turn.start) ? turn.start : null,
    end: !textOnly && typeof turn.end === 'number' && Number.isFinite(turn.end) ? turn.end : null,
    text: turn.text?.trim() ?? '',
  }))
}

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8')
}

/** Bound the encoded payload without cutting astral characters between pages. */
function transcriptFragment(source: string, offset: number): string {
  let end = offset
  let bytes = 2 // JSON string delimiters
  while (end < source.length) {
    const width = (source.codePointAt(end) ?? 0) > 0xffff ? 2 : 1
    bytes += jsonBytes(source.slice(end, end + width)) - 2
    if (bytes > TRANSCRIPT_FRAGMENT_BYTES) break
    end += width
  }
  return source.slice(offset, end)
}

function readCursor(value: unknown, revision: string): TranscriptCursor {
  if (value === undefined) return { index: 0, offset: 0 }
  const match = typeof value === 'string' && value.length <= 100 &&
    /^p1\.([A-Za-z0-9_-]{43})\.(0|[1-9]\d{0,15})\.(0|[1-9]\d{0,15})$/.exec(value)
  if (!match) throw new AgentToolError('Invalid transcript cursor. Use nextCursor from the previous page.')
  if (match[1] !== revision) throw new AgentToolError('Transcript or part changed. Start this part again without a cursor.')
  const index = Number(match[2])
  const offset = Number(match[3])
  if (!Number.isSafeInteger(index) || !Number.isSafeInteger(offset)) {
    throw new AgentToolError('Invalid transcript cursor. Use nextCursor from the previous page.')
  }
  return { index, offset }
}

function cursorToken(revision: string, cursor: TranscriptCursor): string {
  return ['p1', revision, cursor.index, cursor.offset].join('.')
}

function isTextBoundary(text: string, offset: number): boolean {
  return offset === 0 || offset >= text.length ||
    !(text.charCodeAt(offset - 1) >= 0xd800 && text.charCodeAt(offset - 1) <= 0xdbff &&
      text.charCodeAt(offset) >= 0xdc00 && text.charCodeAt(offset) <= 0xdfff)
}

function transcriptSegmentPage(
  segments: TranscriptSegment[], cursor: TranscriptCursor, revision: string,
): Record<string, unknown> {
  const first = segments[cursor.index]
  const firstSpeaker = first?.speaker ?? ''
  if (
    (!first && (segments.length > 0 || cursor.index !== 0 || cursor.offset !== 0)) ||
    (cursor.offset !== 0 && (!first || cursor.offset >= firstSpeaker.length + first.text.length ||
      !isTextBoundary(firstSpeaker, cursor.offset) ||
      !isTextBoundary(first.text, Math.max(0, cursor.offset - firstSpeaker.length))))
  ) {
    throw new AgentToolError('Invalid transcript cursor. Use nextCursor from the previous page.')
  }

  let { index, offset } = cursor
  let bytes = 2 // JSON array delimiters
  const page: TranscriptSegmentFragment[] = []
  while (index < segments.length) {
    const segment = segments[index]
    const speaker = segment.speaker ?? ''
    const speakerOffset = Math.min(offset, speaker.length)
    const speakerFragment = transcriptFragment(speaker, speakerOffset)
    const textOffset = Math.max(0, offset - speaker.length)
    const text = speakerOffset + speakerFragment.length === speaker.length
      ? transcriptFragment(segment.text, textOffset)
      : ''
    const nextOffset = speakerOffset + speakerFragment.length + textOffset + text.length
    const segmentComplete = nextOffset === speaker.length + segment.text.length
    const entry = {
      index, start: segment.start, end: segment.end, speakerOffset, textOffset,
      speaker: segment.speaker === null ? null : speakerFragment, text, segmentComplete,
    }
    bytes += jsonBytes(entry) + (page.length > 0 ? 1 : 0)
    if (bytes > TRANSCRIPT_PAGE_BYTES) break
    page.push(entry)
    if (segmentComplete) {
      index += 1
      offset = 0
    } else {
      offset = nextOffset
    }
  }
  return { segments: page, nextCursor: index < segments.length ? cursorToken(revision, { index, offset }) : null }
}

function readTranscript(args: Record<string, unknown>): Record<string, unknown> {
  validateKeys(args, ['recordingId', 'part', 'cursor'])
  const part = args.part
  if (part !== undefined && part !== 'text' && part !== 'segments') {
    throw new AgentToolError('part must be text or segments.')
  }
  if (args.cursor !== undefined && part === undefined) throw new AgentToolError('Specify part with cursor.')
  const recordingId = recordingIdArg(args.recordingId)
  if (!isRecordingEligible(recordingId) || getRecordingById(recordingId)?.location === 'deleted') {
    throw new AgentToolError('Recording unavailable or ineligible.')
  }
  const transcript = getTranscriptByRecordingId(recordingId)
  if (!transcript) throw new AgentToolError('No readable transcript yet. Use get_transcription_status to check the queue.')

  const identity = { recordingId, transcriptId: transcript.id }
  if (part !== undefined) {
    const revision = createHash('sha256')
      .update(JSON.stringify([recordingId, transcript.id, part, transcript.full_text, transcript.speakers]))
      .digest('base64url')
    const cursor = readCursor(args.cursor, revision)
    if (part === 'text') {
      if (cursor.index !== 0 || (cursor.offset !== 0 && cursor.offset >= transcript.full_text.length) ||
          !isTextBoundary(transcript.full_text, cursor.offset)) {
        throw new AgentToolError('Invalid transcript cursor. Use nextCursor from the previous page.')
      }
      const text = transcriptFragment(transcript.full_text, cursor.offset)
      const offset = cursor.offset + text.length
      return {
        ...identity, part, text, textOffset: cursor.offset,
        nextCursor: offset < transcript.full_text.length ? cursorToken(revision, { index: 0, offset }) : null,
      }
    }
    return { ...identity, part, ...transcriptSegmentPage(transcriptSegments(transcript.full_text, transcript.speakers), cursor, revision) }
  }

  const metadata = {
    ...identity,
    language: transcript.language, provider: transcript.transcription_provider,
    model: transcript.transcription_model,
  }
  if (Buffer.byteLength(transcript.full_text) <= TRANSCRIPT_PAGE_BYTES) {
    const result = { ...metadata, text: transcript.full_text, segments: transcriptSegments(transcript.full_text, transcript.speakers) }
    if (jsonBytes(result) <= TRANSCRIPT_PAGE_BYTES) return result
  }
  return {
    ...identity, paged: true,
    message: 'This transcript is large. Call read_transcript with part text or segments and follow nextCursor until null.',
  }
}

function audioFilename(value: unknown): string {
  if (typeof value !== 'string' || value.length > 200 || !value || value.trim() !== value ||
    /[<>:"/\\|?*]/u.test(value) || [...value].some(char => char.charCodeAt(0) < 32) ||
    /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])\s*\./iu.test(value) ||
    !(RECORDING_AUDIO_EXTENSIONS as readonly string[]).includes(extname(value).toLowerCase())) {
    throw new AgentToolError(`Supply a supported audio basename in ${STAGING_DIRECTORY}. Supported extensions: ${RECORDING_AUDIO_EXTENSIONS.join(', ')}.`)
  }
  return value
}

function stagedAudio(profile: string, filename: string): string {
  const realProfile = realpathSync(profile)
  const staging = join(realProfile, STAGING_DIRECTORY)
  const candidate = join(staging, filename)
  try {
    const root = lstatSync(staging)
    const audio = lstatSync(candidate)
    // Refuse symlinks/reparse points and hard links even when their current target is local.
    if (root.isDirectory() && !root.isSymbolicLink() && audio.isFile() && !audio.isSymbolicLink() && audio.nlink === 1 &&
        audio.size > 0 && audio.size <= MAX_AUDIO_BYTES && realpathSync(staging) === staging) {
      const canonicalAudio = realpathSync(candidate)
      if (dirname(canonicalAudio) === staging) return canonicalAudio
    }
  } catch { /* a missing staging directory or file has the same setup instructions */ }
  throw new AgentToolError(`Copy a regular audio file of 1 byte to 128 MiB into the ${STAGING_DIRECTORY} folder in HiDock's profile and retry.`)
}

function stagingRecordingId(requestId: string): string {
  const bytes = createHash('sha256').update(`hidock-agent-audio:${requestId}`).digest()
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = bytes.subarray(0, 16).toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

function submit(profile: string, args: Record<string, unknown>): Record<string, unknown> {
  validateKeys(args, ['recordingId', 'filename', 'requestId'])
  if ((args.recordingId === undefined) === (args.filename === undefined)) throw new AgentToolError('Supply either recordingId or filename.')
  const filename = args.filename === undefined ? undefined : audioFilename(args.filename)
  const existingId = args.recordingId === undefined ? undefined : recordingIdArg(args.recordingId)
  const requestId = args.requestId === undefined
    ? createHash('sha256').update(JSON.stringify([existingId, filename])).digest('hex')
    : args.requestId
  if (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(requestId)) throw new AgentToolError('requestId must contain 1–100 letters, digits, underscores or hyphens.')
  if (!isFeatureEnabled('transcription')) throw new AgentToolError('Enable transcription in HiDock and retry.')

  const recordingId = existingId ?? stagingRecordingId(requestId)
  let recording = getRecordingById(recordingId)
  if (filename && !recording) {
    const refusal = privateAgentTranscriptionRefusal(getConfig().transcription)
    if (refusal) throw new AgentToolError(refusal)
    const result = importExternalRecording(stagedAudio(profile, filename), { agentRecordingId: recordingId })
    if (!result.success) throw new AgentToolError('HiDock could not import the staged audio. Check its storage settings and retry with the same requestId.')
    recording = result.recording
  }
  if (!recording || recording.location === 'deleted' || !isRecordingTranscribable(recordingId)) throw new AgentToolError('Recording unavailable or ineligible.')
  if (filename && (recording.source !== 'external' || recording.original_filename !== filename)) {
    throw new AgentToolError('This requestId already identifies a different recording.')
  }
  const hasTranscript = Boolean(queryOne('SELECT 1 FROM transcripts WHERE recording_id = ?', [recordingId]))
  const transcriptionStatus: string = recording.transcription_status
  if ((!recording.on_local || !recording.file_path) && !hasTranscript && transcriptionStatus !== 'no_speech') {
    throw new AgentToolError('Download this recording to HiDock and retry.')
  }
  if (!hasTranscript && !['complete', 'no_speech'].includes(transcriptionStatus)) {
    const refusal = privateAgentTranscriptionRefusal(getConfig().transcription)
    if (refusal) throw new AgentToolError(refusal)
  }
  const receiptId = 'mcp_' + createHash('sha256').update(requestId).digest('hex')
  try {
    const receipt = submitTargetedTranscriptions([recordingId], undefined, receiptId, { privateAgent: true })
    return { ...receipt.jobs[0], requestId, replayed: receipt.replayed === true }
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : ''
    if (message === 'Transcription processor is busy; retry later') throw new AgentToolError('HiDock is transcribing audio. Retry with the same requestId when it is idle.')
    if (message === 'Transcription queue is paused') throw new AgentToolError('Resume the HiDock queue and retry with the same requestId.')
    if (message === 'Recording is already processing outside agent privacy rules') throw new AgentToolError('HiDock already started this recording. Check its status before retrying.')
    if (message === 'requestId already used with different parameters') throw new AgentToolError('This requestId already identifies a different recording.')
    throw new AgentToolError('HiDock could not queue this recording. Check the configured provider and queue in HiDock, then retry with the same requestId.')
  }
}

function transcriptionStatus(args: Record<string, unknown>): Record<string, unknown> {
  validateKeys(args, ['recordingId'])
  const recordingId = recordingIdArg(args.recordingId)
  const recording = getRecordingById(recordingId)
  if (!recording || recording.location === 'deleted' || !isRecordingTranscribable(recordingId)) throw new AgentToolError('Recording unavailable or ineligible.')
  // Engine errors can contain paths, request bodies and credentials. Project only queue metadata.
  const jobs = queryAll<{ id: string; status: string; progress: number | null; provider: string | null }>(
    `SELECT id, status, progress, provider FROM transcription_queue WHERE recording_id = ?
       ORDER BY created_at DESC, rowid DESC LIMIT 20`, [recordingId])
  const hasTranscript = isRecordingEligible(recordingId) && Boolean(queryOne('SELECT 1 FROM transcripts WHERE recording_id = ?', [recordingId]))
  return { recordingId, transcriptionStatus: recording.transcription_status, hasTranscript, jobs }
}

export function createAgentTranscriptionTools(profile: string): AgentTranscriptionTools {
  return {
    search_recordings: searchRecordings,
    read_transcript: readTranscript,
    request_transcription: args => submit(profile, args),
    get_transcription_status: transcriptionStatus,
  }
}

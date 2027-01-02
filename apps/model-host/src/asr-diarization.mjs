import { runDiarization } from './diarize.mjs'
import { NATIVE_DIARIZATION_MODEL, runNativeDiarization } from './native-diarization.mjs'

const MIN_SPEAKER_SHARE = 0.6
const PYANNOTE_MODEL = 'pyannote/speaker-diarization-3.1'

function unassigned(row, status, reason) {
  return { ...row, speaker: 'Speaker unresolved', speakerAttribution: 'unresolved',
    speakerConfidence: 0, speakerAssignment: reason, diarizationStatus: status }
}

function clippedTurns(turns, start, end) {
  return turns.filter(turn => turn.start < end && turn.end > start)
    .map(turn => ({ ...turn, start: Math.max(start, turn.start), end: Math.min(end, turn.end) }))
}

function ownership(turns, start, end) {
  const coverage = new Map()
  for (const turn of clippedTurns(turns, start, end)) {
    const previous = coverage.get(turn.speaker) ?? { end: start, seconds: 0 }
    previous.seconds += Math.max(0, turn.end - Math.max(turn.start, previous.end))
    previous.end = Math.max(previous.end, turn.end)
    coverage.set(turn.speaker, previous)
  }
  // Never assign words with competing acoustic evidence, including simultaneous speech.
  if (coverage.size !== 1) return null
  const [[speaker, { seconds }]] = coverage
  const share = Math.min(1, seconds / (end - start))
  return share >= MIN_SPEAKER_SHARE ? { speaker, share } : null
}

function assigned(row, owner, evidence) {
  return { ...row, speaker: owner.speaker, modelSpeakerLabel: owner.speaker,
    speakerAttribution: 'acoustic', speakerConfidence: owner.share,
    speakerAssignment: 'recording-acoustic-cluster', speakerScope: 'recording',
    diarizationStatus: 'recording-scoped-clusters', diarizationModel: evidence.model,
    acousticSpeakers: [owner.speaker] }
}

function splitByTimedWords(row, turns, evidence) {
  if (row.timestampSource !== 'model-word-timestamps' || !Array.isArray(row.words) || row.words.length < 2) return null
  const tokens = [...row.text.matchAll(/\S+/gu)]
  if (tokens.length !== row.words.length) return null
  let previousEnd = row.start
  const groups = []
  const comparable = text => text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
  for (const [index, word] of row.words.entries()) {
    if (typeof word?.word !== 'string' || comparable(tokens[index][0]) !== comparable(word.word) ||
        !Number.isFinite(word.start) || !Number.isFinite(word.end) ||
        word.start < previousEnd || word.end <= word.start || word.end > row.end) return null
    previousEnd = word.end
    const speaker = ownership(turns, word.start, word.end)?.speaker ?? null
    const group = groups.at(-1)
    if (group?.speaker === speaker) {
      group.words.push(word)
      group.last = index
    } else {
      groups.push({ speaker, words: [word], first: index, last: index })
    }
  }
  if (!groups.some(group => group.speaker)) return null
  const pieces = []
  for (const group of groups) {
    const start = group.words[0].start
    const end = group.words.at(-1).end
    const last = tokens[group.last]
    const text = row.text.slice(tokens[group.first].index, last.index + last[0].length)
    const piece = { ...row, start, end, text, words: group.words, acousticTurns: clippedTurns(turns, start, end) }
    const owner = group.speaker ? ownership(turns, start, end) : null
    pieces.push(owner?.speaker === group.speaker && owner
      ? assigned(piece, owner, evidence)
      : unassigned(piece, 'unresolved', 'unresolved-word-acoustic-coverage'))
  }
  return pieces
}

export function composeAsrDiarization(result, evidence, failureReason = 'no-ready-diarizer') {
  const acoustic = evidence?.segments ?? []
  let cursor = 0
  let active = []
  const segments = []
  for (const row of [...result.segments].sort((a, b) => a.start - b.start)) {
    while (cursor < acoustic.length && acoustic[cursor].start < row.end) active.push(acoustic[cursor++])
    active = active.filter(turn => turn.end > row.start)
    const turns = clippedTurns(active, row.start, row.end)
    if (!turns.length) {
      segments.push(unassigned(row, 'unavailable', evidence ? 'unresolved-no-acoustic-coverage' : 'unresolved-no-diarization'))
      continue
    }
    const speakers = [...new Set(turns.map(turn => turn.speaker))].sort()
    const owner = ownership(turns, row.start, row.end)
    if (owner) {
      segments.push(assigned({ ...row, acousticTurns: turns }, owner, evidence))
    } else {
      const pieces = splitByTimedWords(row, turns, evidence)
      if (pieces) segments.push(...pieces)
      else segments.push({ ...unassigned(row, 'unresolved', speakers.length > 1
        ? 'unresolved-mixed-acoustic-clusters' : 'unresolved-insufficient-acoustic-coverage'),
      acousticSpeakers: speakers, acousticTurns: turns, diarizationModel: evidence.model })
    }
  }
  const missing = segments.filter(row => row.diarizationStatus === 'unavailable').length
  return { ...result, segments, diarizationStatus: missing ? 'degraded' : segments.length ? 'recording-scoped-clusters' : 'no-speech',
    diarizationUnavailableSegments: missing, speakerEmbeddingsAvailable: false,
    ...(evidence ? { diarizationModel: evidence.model, diarizationModelVersion: evidence.modelVersion,
      diarizationDevice: evidence.device, diarizationSegments: evidence.segments }
      : missing ? { diarizationUnavailableReason: failureReason } : {}) }
}

function validateEvidence(result, model) {
  if (result.model !== model || typeof result.modelVersion !== 'string' || !Array.isArray(result.segments) ||
      !result.segments.every(row => Number.isFinite(row?.start) && Number.isFinite(row.end) &&
        0 <= row.start && row.start < row.end && /^SPEAKER_\d+$/.test(row.speaker))) {
    throw new Error('Diarization returned invalid acoustic evidence')
  }
  return { model, modelVersion: result.modelVersion, device: result.device,
    segments: [...result.segments].sort((a, b) => a.start - b.start || a.end - b.end) }
}

export async function enrichAsrDiarization(audio, result, options,
  native = runNativeDiarization, pyannote = runDiarization) {
  if (options.signal?.aborted) throw new Error('ASR diarization cancelled')
  if (!result.segments.length) return composeAsrDiarization(result)
  const models = options.asrDiarizationModels ?? []
  const deadline = Date.now() + options.timeoutMs
  let reason = 'no-ready-diarizer'
  for (const model of models) {
    const runner = model === NATIVE_DIARIZATION_MODEL ? native : model === PYANNOTE_MODEL ? pyannote : null
    if (!runner) continue
    const timeoutMs = deadline - Date.now()
    if (timeoutMs <= 0) {
      reason = 'diarization-deadline'
      break
    }
    try {
      const evidence = validateEvidence(await runner(audio, { ...options, timeoutMs,
        model, fallbackModel: model, minSpeechSeconds: options.minSpeechSeconds ?? 4 }), model)
      if (options.signal?.aborted) throw new Error('ASR diarization cancelled')
      return composeAsrDiarization(result, evidence)
    } catch {
      if (options.signal?.aborted) throw new Error('ASR diarization cancelled')
      reason = Date.now() >= deadline ? 'diarization-deadline' : 'diarizer-failed'
    }
  }
  return composeAsrDiarization(result, null, reason)
}

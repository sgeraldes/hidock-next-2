import { TranscriptionCancelledError } from '@hidock/transcription'
import { stageFingerprint } from './stage-checkpoints'
import type { AudioPreflightReport } from './audio-preflight'
import type { RemoteAsrSegmentation, RemoteAudioChannelMap } from './remote-worker-jobs'
import type { RecordedAudioRoleMapping } from '../../../src/shared/recorded-audio-layout'

export function recordedAudioStageFingerprint(hash: string, separate: boolean, mapping: RemoteAudioChannelMap = []): string {
  return separate ? stageFingerprint('recorded-audio-channels-v1', hash, mapping) : hash
}

export function remoteAsrCheckpointFingerprint(audioFingerprint: string, windowing?: RemoteAsrSegmentation): string {
  return windowing?.segmentation ? stageFingerprint(audioFingerprint, windowing.segmentation, windowing.speechWindowPolicy ?? {})
    : audioFingerprint
}

export function recordedAudioRemoteMap(mapping?: RecordedAudioRoleMapping | null): RemoteAudioChannelMap {
  return mapping ? mapping.roles.map((role, index) => ({ sourceChannel: index as 0 | 1, role,
    evidence: mapping.evidence === 'user-confirmed' ? 'user-confirmed' : 'firmware-manifest' })) : []
}

export function diarizationChannels(active: Array<0 | 1>, mode: string | null | undefined,
  mapping?: RecordedAudioRoleMapping | null): Array<0 | 1> {
  if (mode === 'tracks') return []
  if (mode === 'remote') return active.filter(index => mapping?.roles[index] === 'system')
  return active
}

export async function withAudioEligibility<T>(shouldContinue: () => boolean,
  action: (signal: AbortSignal) => Promise<T>): Promise<T> {
  if (!shouldContinue()) throw new TranscriptionCancelledError()
  const controller = new AbortController()
  const timer = setInterval(() => {
    try { if (!shouldContinue()) controller.abort() } catch { controller.abort() }
  }, 250)
  timer.unref()
  try {
    const result = await action(controller.signal)
    if (controller.signal.aborted || !shouldContinue()) throw new TranscriptionCancelledError()
    return result
  } finally { clearInterval(timer) }
}

/** Union activity across source clocks; opposite-phase channels must not cancel each other. */
export function combineChannelActivity(reports: AudioPreflightReport[]): AudioPreflightReport {
  if (!reports.length) throw new Error('No channel activity reports')
  const seconds = Math.max(...reports.map(row => row.durationSeconds))
  const merged: Array<{ start: number; end: number; duration: number }> = []
  for (const interval of reports.flatMap(row => row.activityIntervals).sort((a, b) => a.start - b.start)) {
    const last = merged.at(-1)
    if (last && interval.start <= last.end) { last.end = Math.max(last.end, interval.end); last.duration = last.end - last.start }
    else merged.push({ ...interval })
  }
  const nonSilentSeconds = merged.reduce((sum, row) => sum + row.duration, 0)
  const levels = (key: 'meanVolumeDb' | 'maxVolumeDb') => reports.map(row => row[key]).filter((value): value is number => value !== null)
  return { ...reports[0], status: reports.some(row => row.status === 'speech_present') ? 'speech_present' : 'no_speech',
    durationSeconds: seconds, activityIntervals: merged, nonSilentSeconds,
    silenceSeconds: Math.max(0, seconds - nonSilentSeconds), nonSilentRatio: nonSilentSeconds / seconds,
    meanVolumeDb: levels('meanVolumeDb').length ? Math.max(...levels('meanVolumeDb')) : null,
    maxVolumeDb: levels('maxVolumeDb').length ? Math.max(...levels('maxVolumeDb')) : null,
    reasonCodes: ['separate-channel-activity-union', ...new Set(reports.flatMap(row => row.reasonCodes))] }
}

export function belowTotalSpeechLimit(
  speech: AudioPreflightReport, energy: AudioPreflightReport[],
  settings: import('../../../src/shared/processing-task-settings').ProcessingTaskSelection<'voiceDetection'>
): boolean {
  const limit = settings.minTotalSpeech
  if (!limit || settings.detector !== 'silero' || settings.execution !== 'remote' ||
    settings.speechPolicy === 'protect-quiet' || settings.speechPolicy === 'keep-all' ||
    settings.uncertainAudio === 'keep' || !energy.length) return false
  // Use the union on the source clock. Simultaneous speech must not count twice.
  return speech.nonSilentSeconds > 0 && speech.nonSilentSeconds < limit &&
    energy.every(track => Math.abs(track.durationSeconds - speech.durationSeconds) < 0.1 &&
      Number.isFinite(track.nonSilentSeconds) && track.nonSilentSeconds >= 0 && track.nonSilentSeconds < limit) &&
    combineChannelActivity(energy).nonSilentSeconds < limit
}

/** Policy shapes candidate windows only. A weak signal alone never proves an empty track. */
export function activityPolicy(report: AudioPreflightReport,
  settings: import('../../../src/shared/processing-task-settings').ProcessingTaskSelection<'voiceDetection'>
): AudioPreflightReport {
  if (settings.speechPolicy === 'keep-all') {
    const duration = report.durationSeconds
    return { ...report, status: 'speech_present', reasonCodes: [...report.reasonCodes, 'keep-all'],
      activityIntervals: [{ start: 0, end: duration, duration }] }
  }
  const protect = settings.speechPolicy === 'protect-quiet'
  const padding = Math.max(protect ? 0.4 : 0, (settings.paddingMs ?? 0) / 1000)
  const gap = (settings.silenceMs ?? 0) / 1000
  const minimum = protect ? 0 : (settings.minSpeechMs ?? 0) / 1000
  if (!padding && !gap && !minimum) return report
  const spans: AudioPreflightReport['activityIntervals'] = []
  for (const span of report.activityIntervals) {
    if (span.duration < minimum) continue
    const start = Math.max(0, span.start - padding)
    const end = Math.min(report.durationSeconds, span.end + padding)
    const last = spans.at(-1)
    if (last && start - last.end <= gap) {
      last.end = Math.max(last.end, end)
      last.duration = last.end - last.start
    } else spans.push({ start, end, duration: end - start })
  }
  if (!spans.length) return report
  return { ...report, activityIntervals: spans, status: protect ? 'speech_present' : report.status }
}

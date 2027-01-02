// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { activityPolicy, belowTotalSpeechLimit, combineChannelActivity, diarizationChannels, recordedAudioRemoteMap, recordedAudioStageFingerprint,
  withAudioEligibility } from '../recorded-audio-routing'
import { parseAudioPreflightOutput } from '../audio-preflight'

describe('recorded source channel routing', () => {
  it('limits extra diarization to the evidenced active system track in either orientation', () => {
    expect(diarizationChannels([0, 1], 'remote')).toEqual([])
    expect(diarizationChannels([0, 1], 'tracks')).toEqual([])
    expect(diarizationChannels([0, 1], null)).toEqual([0, 1])
    for (const index of [0, 1] as const) {
      const mapping = { evidence: 'user-confirmed', evidenceId: 'confirmation',
        roles: [0, 1].map(i => i === index ? 'system' as const : 'microphone' as const) } as const
      expect(diarizationChannels([0, 1], 'remote', mapping)).toEqual([index])
      expect(diarizationChannels([index ? 0 : 1], 'remote', mapping)).toEqual([])
    }
  })

  it('unions overlapping source activity without doubling the shared clock', () => {
    const first = parseAudioPreflightOutput('mean_volume: -20 dB\nmax_volume: -5 dB\nsilence_start: 4\nsilence_end: 10', 10)
    const second = parseAudioPreflightOutput('mean_volume: -25 dB\nmax_volume: -8 dB\nsilence_start: 0\nsilence_end: 2\nsilence_start: 7\nsilence_end: 10', 10)
    const combined = combineChannelActivity([first, second])
    expect(combined.activityIntervals).toEqual([{ start: 0, end: 7, duration: 7 }])
    expect(combined.nonSilentSeconds).toBe(7)
    expect(combined.nonSilentRatio).toBe(0.7)
    expect(combined.status).toBe('speech_present')
  })

  it('retains legacy fingerprints and changes separate identity when role evidence changes', () => {
    expect(recordedAudioStageFingerprint('hash', false)).toBe('hash')
    const unknown = recordedAudioStageFingerprint('hash', true)
    const mapping = recordedAudioRemoteMap({ evidence: 'user-confirmed', evidenceId: 'recording-confirmation',
      roles: ['microphone', 'system'] })
    expect(mapping[0]).toEqual({ sourceChannel: 0, role: 'microphone', evidence: 'user-confirmed' })
    expect(recordedAudioStageFingerprint('hash', true, mapping)).not.toBe(unknown)
  })

  it('never starts preparation after cancellation', async () => {
    let invoked = false
    await expect(withAudioEligibility(() => false, async () => { invoked = true })).rejects.toThrow()
    expect(invoked).toBe(false)
  })

  it('aborts an active preparation and rejects its late result', async () => {
    let eligible = true
    const pending = withAudioEligibility(() => eligible, signal => new Promise(resolve => {
      signal.addEventListener('abort', () => resolve('late output'), { once: true })
      setTimeout(() => { eligible = false }, 10)
    }))
    await expect(pending).rejects.toThrow()
  })
})

it('pads windows on the source clock without rewriting detector measurements or erasing all brief words', () => {
  const report = parseAudioPreflightOutput('silence_start: 0.1\nsilence_end: 0.7', 1)
  expect(activityPolicy(report, { paddingMs: 400 }).activityIntervals).toEqual([{ start: 0, end: 1, duration: 1 }])
  expect(report.activityIntervals).toHaveLength(2)
  expect(activityPolicy(report, { minSpeechMs: 250 }).activityIntervals).toHaveLength(1)
  expect(activityPolicy(report, { speechPolicy: 'keep-all' }).nonSilentSeconds).toBe(report.nonSilentSeconds)
  const brief = parseAudioPreflightOutput('', 0.1)
  expect(activityPolicy(brief, { minSpeechMs: 250 })).toEqual(brief)
})

it('requires agreement with the source clock and independent signal before a sparse skip', () => {
  const voice = parseAudioPreflightOutput('silence_start: 0\nsilence_end: 600\nsilence_start: 601', 1200)
  const options = { detector: 'silero', execution: 'remote', minTotalSpeech: 2 } as const
  expect(belowTotalSpeechLimit(voice, [voice, voice], options)).toBe(true)
  expect(belowTotalSpeechLimit(voice, [parseAudioPreflightOutput('', 1200)], options)).toBe(false)
  expect(belowTotalSpeechLimit(voice, [{ ...voice, durationSeconds: 1201 }], options)).toBe(false)
  expect(belowTotalSpeechLimit(voice, [voice], { ...options, speechPolicy: 'protect-quiet' })).toBe(false)
  expect(belowTotalSpeechLimit(voice, [voice], { ...options, minTotalSpeech: 0 })).toBe(false)
  expect(belowTotalSpeechLimit(voice, [], options)).toBe(false)
})

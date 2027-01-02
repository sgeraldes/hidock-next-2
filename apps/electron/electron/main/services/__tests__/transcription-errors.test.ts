/**
 * Every message here was seen in the transcription queue or the app log
 * between 13 and 15 Oct 2026. The class decides whether the queue waits and
 * repeats, moves to the next engine, or stops.
 *
 * @vitest-environment node
 */
import { describe, expect, it } from 'vitest'
import { classifyTranscriptionError, DEFAULT_RETRY_POLICY, nextRetry } from '../transcription-errors'

const seen: Array<[string, string]> = [
  ['429 Rate limit exceeded for model gemini-3.5-transcribe (limit: 10000 input tokens per minute on Free Tier). Please retry in 39s or upgrade your tier at https://ai.dev/rate-limit', 'quota'],
  ['Provider response retained: covers 2% of the 426s recording; automatic audio retry disabled', 'incomplete'],
  ['Provider response retained: output truncated; automatic audio retry disabled', 'incomplete'],
  ['Gemini could not produce a complete, reliable transcript for 01:00:00-01:00:45 (interaction incomplete)', 'incomplete'],
  ['The worker has not advertised the selected ASR engine', 'unavailable'],
  ['Local ASR runner not found: not configured', 'unavailable'],
  ['Remote worker awaiting-upload; automatic retry disabled', 'transient'],
  ['Remote worker failed; automatic retry disabled', 'transient'],
  ['Remote worker timeout; retained job identity for resume', 'transient'],
  ['[GoogleGenerativeAI Error]: Error fetching from https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash:generateContent: fetch failed', 'transient'],
  ['Gemini API key not configured', 'credentials'],
  ['Recording not found or no local file: ef166712-34ec-4816-a249-4641ef4b4df4', 'recording'],
  ['VibeVoice returned an empty transcript', 'input'],
  ['Provider timestamps failed local audio grounding: All diarization segments have invalid timestamps', 'input'],
  ['Cohere transcription requires an explicit language. Choose a language before uploading audio.', 'input'],
]

describe('classifyTranscriptionError', () => {
  it('preserves an explicit retry prohibition from remote messages and wrapped causes', () => {
    const remote = new Error('Remote worker failed; automatic retry disabled')
    for (const error of [remote, new Error('outer failure', { cause: remote }), remote.message]) {
      const classified = classifyTranscriptionError(error)
      expect(classified.nextEngineMayHelp).toBe(true)
      expect(classified.sameEngineMayRetry).toBe(false)
      expect(nextRetry(classified, 1, { ...DEFAULT_RETRY_POLICY, retries: { transient: 3, unknown: 3 } }))
        .toEqual({ retry: false, waitSeconds: 0 })
    }
  })
  it('does not treat depleted prepaid credits as temporary quota despite RESOURCE_EXHAUSTED', () => {
    const message = JSON.stringify({ error: { code: 402,
      message: 'Your prepayment credits are depleted. Please manage your project and billing.',
      status: 'RESOURCE_EXHAUSTED' } })
    const classified = classifyTranscriptionError(new Error(message))
    expect(classified).toMatchObject({ class: 'credentials', nextEngineMayHelp: true })
    expect(nextRetry(classified, 1)).toEqual({ retry: false, waitSeconds: 0 })
    expect(nextRetry(classified, 1, { ...DEFAULT_RETRY_POLICY, retries: { credentials: 3, quota: 3 } }))
      .toEqual({ retry: false, waitSeconds: 0 })
  })

  it('stops on legacy 404 evidence without replaying or switching engines', () => {
    const result = classifyTranscriptionError('Remote worker HTTP 404; retained job identity for resume')
    expect(result).toEqual({ class: 'recording', nextEngineMayHelp: false, sameEngineMayRetry: false })
  })

  it('still waits for a temporary 429 RESOURCE_EXHAUSTED quota', () => {
    const classified = classifyTranscriptionError('429 RESOURCE_EXHAUSTED rate limit; retry in 12s')
    expect(classified.class).toBe('quota')
    expect(nextRetry(classified, 1)).toEqual({ retry: true, waitSeconds: 14 })
  })
  it('does not automatically repeat an inconclusive probe, including wrapped causes', () => {
    const probe = Object.assign(new Error('fetch failed'), { automaticRetryAllowed: false })
    for (const error of [probe, new Error('probe failed', { cause: probe })]) {
      const classified = classifyTranscriptionError(error)
      expect(classified.nextEngineMayHelp).toBe(true)
      expect(nextRetry(classified, 1, {
        ...DEFAULT_RETRY_POLICY, retries: { transient: 3, unknown: 3 },
      })).toEqual({ retry: false, waitSeconds: 0 })
    }
  })

  it('handles cyclic causes and preserves ordinary configured retries', () => {
    const error = new Error('unknown failure') as Error & { cause?: unknown }
    error.cause = error
    expect(nextRetry(classifyTranscriptionError(error), 1, {
      ...DEFAULT_RETRY_POLICY, retries: { unknown: 3 },
    }).retry).toBe(true)
  })
  it.each(seen)('%s', (message, expected) => {
    expect(classifyTranscriptionError(new Error(message)).class).toBe(expected)
  })

  it('reads the wait the provider asks for', () => {
    expect(classifyTranscriptionError(seen[0][0]).retryAfterSeconds).toBe(39)
  })

  it('only a missing recording or a cancellation rules out the next engine', () => {
    expect(classifyTranscriptionError('Recording not found or no local file: x').nextEngineMayHelp).toBe(false)
    expect(classifyTranscriptionError('Transcription cancelled').nextEngineMayHelp).toBe(false)
    expect(classifyTranscriptionError('something nobody has seen').nextEngineMayHelp).toBe(true)
    expect(classifyTranscriptionError('something nobody has seen').class).toBe('unknown')
  })
})

describe('nextRetry with the default policy', () => {
  it('waits what a quota answer asks, plus a margin, and repeats up to three times', () => {
    const quota = classifyTranscriptionError(seen[0][0])
    expect(nextRetry(quota, 1)).toEqual({ retry: true, waitSeconds: 41 })
    expect(nextRetry(quota, 3).retry).toBe(true)
    expect(nextRetry(quota, 4).retry).toBe(false)
  })

  it('backs off on transient failures and gives up after two repeats', () => {
    const transient = classifyTranscriptionError('fetch failed')
    expect(nextRetry(transient, 1)).toEqual({ retry: true, waitSeconds: 30 })
    expect(nextRetry(transient, 2)).toEqual({ retry: true, waitSeconds: 60 })
    expect(nextRetry(transient, 3).retry).toBe(false)
  })

  it('never repeats an incomplete answer, a missing key or a bad input on the same engine', () => {
    for (const message of [seen[1][0], 'Gemini API key not configured', 'VibeVoice returned an empty transcript']) {
      expect(nextRetry(classifyTranscriptionError(message), 1).retry).toBe(false)
    }
  })

  it('moves on instead of waiting longer than the policy allows', () => {
    // The provider asks for more than maxWaitSeconds: the same engine cannot
    // help now, so the next engine runs (27-oct-2026, was a capped wait).
    expect(nextRetry(classifyTranscriptionError('429 Please retry in 900s'), 1, DEFAULT_RETRY_POLICY)).toEqual({ retry: false, waitSeconds: 0 })
    expect(nextRetry(classifyTranscriptionError('429 Please retry in 170s'), 1, DEFAULT_RETRY_POLICY)).toEqual({ retry: true, waitSeconds: 172 })
  })
})

describe('a wait longer than the policy allows', () => {
  it('reads hours and minutes and does not retry the same engine for a daily quota (27-oct-2026)', () => {
    const daily = classifyTranscriptionError(new Error('429 Rate limit exceeded for model gemini-3.5-transcribe (limit: 25 requests per day on Free Tier). Please retry in 18h17m50s or upgrade'))
    expect(daily).toMatchObject({ class: 'quota', retryAfterSeconds: 65870 })
    expect(nextRetry(daily, 1)).toEqual({ retry: false, waitSeconds: 0 })
    const perMinute = classifyTranscriptionError(new Error('429 Rate limit exceeded (limit: 10000 input tokens per minute). Please retry in 52s'))
    expect(nextRetry(perMinute, 1)).toEqual({ retry: true, waitSeconds: 54 })
  })
})

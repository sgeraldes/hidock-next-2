/**
 * @vitest-environment node
 */
import { describe, it, expect } from 'vitest'
import { CRAMPED_WORDS_PER_SECOND, assessTranscriptIntegrity, formatClock } from '../transcript-integrity'
import { IMPOSSIBLE_WORDS_PER_SECOND } from '../value-thresholds'
import { countLineIssues, lineIssues } from '../../../../src/shared/transcript-line-issues'

const seg = (start: number | null, text: string, end?: number) => ({ speaker: 'SPEAKER_00', start, end, text })
const json = (segments: unknown[]) => JSON.stringify(segments)
const words = (n: number) => Array.from({ length: n }, (_, i) => `w${i}`).join(' ')

describe('assessTranscriptIntegrity', () => {
  it('passes a transcript whose times move forward at a human pace', () => {
    const r = assessTranscriptIntegrity(
      json([seg(0, 'Hola, ¿cómo estás?'), seg(3, 'Bien, gracias, ¿y vos?'), seg(6, 'Todo tranquilo por acá.')]),
      10
    )
    expect(r.status).toBe('ok')
    expect(r.issues).toEqual([])
    expect(r.words).toBe(11)
  })

  it('flags two lines that start at the same instant, whatever the time', () => {
    const r = assessTranscriptIntegrity(json([seg(0, 'a'), seg(12.5, 'b'), seg(12.5, 'c'), seg(20, 'd')]), 60)
    expect(r.issues).toContainEqual(expect.objectContaining({ code: 'repeated_start', count: 1 }))
    expect(r.status).toBe('suspect')
  })

  it('flags repeated 0:00 starts too', () => {
    const r = assessTranscriptIntegrity(json([seg(0, 'a'), seg(0, 'b'), seg(0, 'c')]), 60)
    expect(r.issues).toContainEqual(expect.objectContaining({ code: 'repeated_start', count: 2 }))
  })

  it('reports the two lines outside the ordered sequence at a chunk seam as one section', () => {
    const r = assessTranscriptIntegrity(json([seg(6665, 'a'), seg(6669, 'b'), seg(5400, 'c'), seg(5423, 'd')]), 7000)
    expect(r.issues).toContainEqual(expect.objectContaining({ code: 'mistimed_run', count: 1 }))
    expect(r.issues.some((i) => i.code === 'backwards_start')).toBe(false)
    expect(r.status).toBe('suspect')
  })

  it('flags one odd line, and a line written twice, as their own findings', () => {
    const r = assessTranscriptIntegrity(json([seg(10, 'uno'), seg(20, 'dos'), seg(900, 'tres'), seg(30, 'cuatro'), seg(40, 'cinco')]), 1000)
    expect(r.issues).toContainEqual(expect.objectContaining({ code: 'backwards_start', count: 1 }))
    const twice = JSON.stringify([
      { start: 10, end: 11, text: 'ciento veinte horas', speaker: 'A' }, { start: 12, end: 13, text: 'otra cosa', speaker: 'B' },
      { start: 5, end: 6, text: 'ciento veinte horas', speaker: 'A' }, { start: 14, end: 15, text: 'sigue', speaker: 'B' }
    ])
    expect(assessTranscriptIntegrity(twice, 100).issues).toContainEqual(expect.objectContaining({ code: 'duplicate_line', count: 1 }))
  })

  it('flags a line with more words than its time allows', () => {
    // 20 words between 10 s and 11 s: 20 words per second, past the library's
    // 8 words-per-second limit.
    const r = assessTranscriptIntegrity(json([seg(10, words(20)), seg(11, 'ok'), seg(30, 'fin')]), 60)
    expect(r.issues).toContainEqual(expect.objectContaining({ code: 'cramped_lines', count: 1 }))
  })

  it('leaves a fast but speakable line alone', () => {
    // 12 words in 2 s is 6 words per second: quick, not impossible.
    const r = assessTranscriptIntegrity(json([seg(10, words(12)), seg(12, 'ok'), seg(30, 'fin')]), 60)
    expect(r.issues.find((i) => i.code === 'cramped_lines')).toBeUndefined()
  })

  it('does not judge the pace of short lines', () => {
    const r = assessTranscriptIntegrity(json([seg(10, 'sí, claro, dale'), seg(10.2, 'ok')]), 60)
    expect(r.issues.find((i) => i.code === 'cramped_lines')).toBeUndefined()
  })

  it('flags text that runs past the end of the audio without calling it invented', () => {
    const r = assessTranscriptIntegrity(json([seg(0, 'a'), seg(100, 'b'), seg(130, 'c')]), 120)
    expect(r.issues).toContainEqual(expect.objectContaining({ code: 'past_audio_end' }))
    expect(r.status).toBe('suspect')
  })

  it('calls a transcript broken when its words cannot fit in its audio', () => {
    // 1,677 words in 18 s: the real case from 14-jul-2026.
    const r = assessTranscriptIntegrity(json([seg(0, words(1677))]), 18)
    expect(r.issues).toContainEqual(expect.objectContaining({ code: 'too_many_words' }))
    expect(r.status).toBe('broken')
  })

  it('skips the audio checks when the audio length is unknown', () => {
    const r = assessTranscriptIntegrity(json([seg(0, words(1677)), seg(500, 'x')]), null)
    expect(r.audioSeconds).toBeNull()
    expect(r.issues.map((i) => i.code)).not.toContain('too_many_words')
    expect(r.issues.map((i) => i.code)).not.toContain('past_audio_end')
  })

  it('flags lines with no time', () => {
    const r = assessTranscriptIntegrity(json([seg(0, 'a'), seg(null, 'b')]), 60)
    expect(r.issues).toContainEqual(expect.objectContaining({ code: 'untimed_lines', count: 1 }))
  })

  it('treats a missing or unreadable transcript as having nothing to judge', () => {
    expect(assessTranscriptIntegrity(null, 60).status).toBe('ok')
    expect(assessTranscriptIntegrity('{not json', 60).lines).toBe(0)
  })
})

describe('assessTranscriptIntegrity across source channels', () => {
  const ch = (sourceChannel: unknown, start: number | null, text: string, end?: number) => ({
    speaker: `channel-${String(sourceChannel)}:unresolved`,
    sourceChannel,
    start,
    end,
    text
  })
  const codes = (r: ReturnType<typeof assessTranscriptIntegrity>) => r.issues.map((i) => i.code)

  it('does not penalise simultaneous many-word turns on two verified channels', () => {
    const distinct = (prefix: string) => words(30).replace(/w/g, prefix)
    const r = assessTranscriptIntegrity(
      json([
        ch(0, 10, distinct('a'), 20),
        ch(1, 10, distinct('b'), 20),
        ch(0, 25, distinct('c'), 35),
        ch(1, 25.2, distinct('d'), 35)
      ]),
      60
    )
    expect(codes(r)).toEqual([])
    expect(r.status).toBe('ok')
  })

  it('catches a same-channel repeated start with another channel interleaved', () => {
    const r = assessTranscriptIntegrity(json([ch(0, 5, 'a', 6), ch(1, 5.5, 'b', 6), ch(0, 5, 'c', 6)]), 60)
    expect(r.issues).toContainEqual(expect.objectContaining({ code: 'repeated_start', count: 1 }))
  })

  it('catches a same-channel backwards start with another channel interleaved', () => {
    const r = assessTranscriptIntegrity(json([ch(1, 50, 'a', 51), ch(0, 20, 'b', 21), ch(1, 30, 'c', 31)]), 60)
    expect(r.issues).toContainEqual(expect.objectContaining({ code: 'backwards_start', count: 1 }))
  })

  it('catches an implausible pace inside a channel turn\'s own interval', () => {
    const r = assessTranscriptIntegrity(json([ch(0, 10, words(20), 11), ch(1, 10.1, 'ok', 30)]), 60)
    expect(r.issues).toContainEqual(expect.objectContaining({ code: 'cramped_lines', count: 1 }))
  })

  it('keeps the conservative rules when the channel is unknown or not a nonnegative integer', () => {
    for (const bad of [undefined, null, -1, 0.5, 'left', NaN]) {
      const r = assessTranscriptIntegrity(json([ch(bad, 10, words(12), 20), ch(bad, 10, words(12), 20)]), 60)
      expect(codes(r)).toContain('repeated_start')
      expect(codes(r)).toContain('cramped_lines')
    }
  })

  it('agrees with the viewer: same stored turns, same per-line findings', () => {
    const stored = [
      ch(0, 10, words(30), 20),
      ch(1, 10, words(30), 19),
      ch(0, 5, 'late', 6),
      ch(1, 40, 'x', 41),
      ch(1, 40, 'y', 41)
    ]
    const main = assessTranscriptIntegrity(json(stored), 60)
    // The viewer rebuilds each turn in milliseconds before asking.
    const viewer = countLineIssues(
      lineIssues(
        stored.map((s) => ({
          start: Math.round(s.start! * 1000) / 1000,
          end: Math.round((s.end ?? 0) * 1000) / 1000,
          text: s.text,
          sourceChannel: s.sourceChannel as number
        }))
      )
    )
    const count = (code: string) => main.issues.find((i) => i.code === code)?.count ?? 0
    expect(count('repeated_start')).toBe(viewer.repeated_start)
    expect(count('backwards_start')).toBe(viewer.backwards_start)
    expect(count('cramped_lines')).toBe(viewer.cramped_lines)
    // Channel 0 runs 10 s then 5 s: one of the two is out of order. A rejected
    // time never bounds another line's pace, so nothing is cramped.
    expect(viewer).toEqual({
      repeated_start: 1, backwards_start: 1, mistimed_run: 0, duplicate_line: 0, cramped_lines: 0, untimed_lines: 0
    })
  })

  it('does not alter the stored turns it reads', () => {
    const stored = json([ch(0, 10, words(30), 20), ch(1, 10, words(30), 19)])
    const before = stored
    assessTranscriptIntegrity(stored, 60)
    expect(stored).toBe(before)
  })
})

describe('formatClock', () => {
  it('formats minutes and hours', () => {
    expect(formatClock(18)).toBe('0:18')
    expect(formatClock(6669)).toBe('1:51:09')
  })
})

describe('shared line rules', () => {
  it('flags one line at the library-wide impossible pace', () => {
    expect(CRAMPED_WORDS_PER_SECOND).toBe(IMPOSSIBLE_WORDS_PER_SECOND)
  })
})

// Owner, 3-oct-2026: the transcript of Rec02 (21-apr, 789 s of crackle with
// 3.74 s of sound) was 2,554 words of an invented murder confession, and its
// integrity said only "one cramped line". The audio profile knew better.
describe('assessTranscriptIntegrity against the audio profile', () => {
  const noise = { category: 'noise', soundSeconds: 3.74 } as const
  const speech = (soundSeconds: number) => ({ category: 'speech', soundSeconds }) as const

  it('breaks a transcript laid over audio that is only noise', () => {
    const lines = Array.from({ length: 30 }, (_, i) => seg(i * 25, `${words(11)} n${i}`))
    const r = assessTranscriptIntegrity(json(lines), 789, noise)
    expect(r.status).toBe('broken')
    expect(r.issues).toContainEqual(expect.objectContaining({ code: 'text_over_noise', count: 1 }))
  })

  it('breaks a transcript laid over silent audio', () => {
    const r = assessTranscriptIntegrity(json([seg(0, words(25))]), 60, { category: 'silent', soundSeconds: 0 })
    expect(r.issues).toContainEqual(expect.objectContaining({ code: 'text_over_noise' }))
    expect(r.status).toBe('broken')
  })

  it('leaves a word or two over noise alone: a cough read as "sí" is not a story', () => {
    const r = assessTranscriptIntegrity(json([seg(5, 'Sí.')]), 60, noise)
    expect(r.issues.map((i) => i.code)).not.toContain('text_over_noise')
  })

  it('breaks a transcript with far more words than the seconds of sound could hold', () => {
    // Rec41 of 14-jan: 11,419 words over 9 s of sound in 96 minutes.
    const lines = Array.from({ length: 100 }, (_, i) => seg(i * 57, `${words(113)} n${i}`))
    const r = assessTranscriptIntegrity(json(lines), 5750, speech(9.2))
    expect(r.issues).toContainEqual(expect.objectContaining({ code: 'words_beyond_sound', count: 1 }))
    expect(r.status).toBe('broken')
  })

  it('keeps soft speech that the loudness line undercounts', () => {
    // Rec45 of 21-jul: 115 words in 59 s, 5.1 s above the loudness line (22.5 words per second of it).
    const r = assessTranscriptIntegrity(json([seg(0, words(60)), seg(30, words(55))]), 59, speech(5.1))
    expect(r.issues.map((i) => i.code)).not.toContain('words_beyond_sound')
  })

  it('breaks a transcript where half the words are the same lines repeated', () => {
    const loop = 'y entonces le dije que no podía seguir así'
    const lines = [
      ...Array.from({ length: 10 }, (_, i) => seg(i * 10, loop)),
      ...Array.from({ length: 5 }, (_, i) => seg(100 + i * 10, `${words(8)} n${i}`))
    ]
    const r = assessTranscriptIntegrity(json(lines), 600, speech(400))
    expect(r.issues).toContainEqual(expect.objectContaining({ code: 'repeated_text' }))
    expect(r.status).toBe('broken')
  })

  it('does not count short replies that people really repeat', () => {
    const lines = Array.from({ length: 40 }, (_, i) => seg(i * 5, i % 2 ? 'Sí, claro.' : `${words(8)} n${i}`))
    const r = assessTranscriptIntegrity(json(lines), 600, speech(400))
    expect(r.issues.map((i) => i.code)).not.toContain('repeated_text')
  })

  it('judges nothing against the audio when there is no profile', () => {
    const r = assessTranscriptIntegrity(json([seg(0, words(25))]), 60)
    expect(r.issues.map((i) => i.code)).not.toContain('text_over_noise')
    expect(r.status).toBe('ok')
  })
})

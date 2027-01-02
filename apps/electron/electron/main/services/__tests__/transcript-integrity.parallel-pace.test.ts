import { describe, expect, it } from 'vitest'
import { assessTranscriptIntegrity } from '../transcript-integrity'

const words = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, index) => `${prefix}${index}`).join(' ')

describe('integrity of parallel source-channel speech', () => {
  it('expands legacy packed turns on each channel exactly as the reader does', () => {
    const rows = [0, 1].map(sourceChannel => ({ sourceChannel, start: 0, end: 20,
      text: '[00:00] Speaker 1: first clear spoken words [00:10] Speaker 2: other clear spoken words' }))
    const result = assessTranscriptIntegrity(JSON.stringify(rows), 20)
    expect(result.lines).toBe(4)
    expect(result.issues).toEqual([])
    expect(result.words).toBe(16)
  })
  it('does not count matching lines on different channels as one repetition loop', () => {
    const text = 'these six ordinary spoken words are repeated'
    const rows = [0, 1, 2].map((sourceChannel, index) => ({ sourceChannel, start: index * 10, end: index * 10 + 8, text }))
    expect(assessTranscriptIntegrity(JSON.stringify(rows), 60).issues.map(i => i.code)).not.toContain('repeated_text')
    expect(assessTranscriptIntegrity(JSON.stringify(rows.map(row => ({ ...row, sourceChannel: 0 }))), 60).issues.map(i => i.code)).toContain('repeated_text')
    expect(assessTranscriptIntegrity(JSON.stringify(rows.map(({ sourceChannel, ...row }) => row)), 60).issues.map(i => i.code)).toContain('repeated_text')
  })

  it('checks the sound budget per source but still rejects speech text over noise', () => {
    const rows = [0, 1].map(sourceChannel => ({ sourceChannel, start: 0, end: 40, text: words(`ch${sourceChannel}`, 100) }))
    const speech = assessTranscriptIntegrity(JSON.stringify(rows), 40, { category: 'speech', soundSeconds: 3 })
    expect(speech.issues.map(i => i.code)).not.toContain('words_beyond_sound')
    const noise = assessTranscriptIntegrity(JSON.stringify(rows), 40, { category: 'noise', soundSeconds: 3 })
    expect(noise.issues.map(i => i.code)).toContain('text_over_noise')
  })
  it('does not reject the combined word count of two individually plausible parallel tracks', () => {
    const rows = [
      { sourceChannel: 0, start: 0, end: 6, text: words('left', 30) },
      { sourceChannel: 1, start: 0, end: 6, text: words('right', 30) }
    ]
    const result = assessTranscriptIntegrity(JSON.stringify(rows), 6)
    expect(result.issues).toEqual([])
    expect(result.status).toBe('ok')
    expect(result.words).toBe(60)
  })

  it('still rejects an impossible word count on one source even with a second source present', () => {
    const rows = [
      { sourceChannel: 0, start: 0, end: 6, text: words('left', 90) },
      { sourceChannel: 1, start: 0, end: 6, text: words('right', 2) }
    ]
    const result = assessTranscriptIntegrity(JSON.stringify(rows), 6)
    expect(result.issues.some(issue => issue.code === 'too_many_words')).toBe(true)
    expect(result.status).toBe('broken')
  })

  it('keeps unknown-channel text conservative instead of granting it a second voice budget', () => {
    const rows = [
      { start: 0, end: 6, text: words('unknown', 90) },
      { sourceChannel: 1, start: 0, end: 6, text: words('right', 2) }
    ]
    const result = assessTranscriptIntegrity(JSON.stringify(rows), 6)
    expect(result.issues.some(issue => issue.code === 'too_many_words')).toBe(true)
  })
})

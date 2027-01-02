import { describe, it, expect } from 'vitest'
import { countLineIssues, lineIssues, verifiedSourceChannel } from '../transcript-line-issues'

describe('transcript line rules', () => {
  it('marks the later line of a repeat, the line that goes back, and untimed lines', () => {
    const perLine = lineIssues([
      { start: 10, end: 12, text: 'uno' },
      { start: 10, end: 12, text: 'dos' },
      { start: 8, end: 9, text: 'tres' },
      { start: null, end: null, text: 'cuatro' }
    ])
    expect(perLine).toEqual([[], ['repeated_start'], ['backwards_start'], ['untimed_lines']])
    expect(countLineIssues(perLine)).toEqual({ repeated_start: 1, backwards_start: 1, mistimed_run: 0, duplicate_line: 0, cramped_lines: 0, untimed_lines: 1 })
  })

  it('ignores a start less than half a second earlier (jitter)', () => {
    expect(lineIssues([{ start: 10, end: 11, text: 'a' }, { start: 9.7, end: 11, text: 'b' }])).toEqual([[], []])
  })

  it('marks a line whose words cannot fit before the next start', () => {
    const words = 'una dos tres cuatro cinco seis siete ocho nueve diez'
    expect(lineIssues([{ start: 0, end: 1, text: words }, { start: 1, end: 2, text: 'fin' }])[0]).toEqual(['cramped_lines'])
  })
})

describe('transcript line rules across source channels', () => {
  const twelve = 'uno dos tres cuatro cinco seis siete ocho nueve diez once doce'
  const otherTwelve = 'trece catorce quince dieciseis diecisiete dieciocho diecinueve veinte veintiuno veintidos veintitres veinticuatro'

  it('accepts only finite nonnegative integers as a verified channel', () => {
    expect(verifiedSourceChannel(0)).toBe(0)
    expect(verifiedSourceChannel(3)).toBe(3)
    for (const bad of [-1, 1.5, NaN, Infinity, '1', null, undefined, {}]) expect(verifiedSourceChannel(bad)).toBeNull()
  })

  it('does not call simultaneous many-word turns on two channels repeated, backwards or cramped', () => {
    const perLine = lineIssues([
      { start: 10, end: 20, text: twelve, sourceChannel: 0 },
      { start: 10, end: 19, text: twelve, sourceChannel: 1 },
      { start: 25, end: 35, text: otherTwelve, sourceChannel: 0 },
      { start: 25.2, end: 34, text: otherTwelve, sourceChannel: 1 }
    ])
    expect(perLine).toEqual([[], [], [], []])
  })

  it('grounds pace in the turn\'s own interval, not the other channel\'s next start', () => {
    // Channel 1 starts 0.5 s later; channel 0's 12 words over 10 s are fine.
    expect(
      lineIssues([
        { start: 0, end: 10, text: twelve, sourceChannel: 0 },
        { start: 0.5, end: 10, text: 'ok', sourceChannel: 1 }
      ])[0]
    ).toEqual([])
  })

  it('still marks an implausible pace inside the turn\'s own interval', () => {
    expect(lineIssues([{ start: 0, end: 1, text: twelve, sourceChannel: 0 }, { start: 0.2, end: 5, text: 'ok', sourceChannel: 1 }])[0]).toEqual(['cramped_lines'])
  })

  it('still marks a same-channel repeat when another channel interleaves', () => {
    const perLine = lineIssues([
      { start: 5, end: 6, text: 'a', sourceChannel: 0 },
      { start: 5.5, end: 6, text: 'b', sourceChannel: 1 },
      { start: 5, end: 6, text: 'c', sourceChannel: 0 }
    ])
    expect(perLine).toEqual([[], [], ['repeated_start']])
  })

  it('still marks a same-channel backwards start when another channel interleaves', () => {
    const perLine = lineIssues([
      { start: 50, end: 51, text: 'a', sourceChannel: 1 },
      { start: 20, end: 21, text: 'b', sourceChannel: 0 },
      { start: 52, end: 53, text: 'c', sourceChannel: 1 },
      { start: 30, end: 31, text: 'd', sourceChannel: 1 },
      { start: 60, end: 61, text: 'e', sourceChannel: 1 }
    ])
    // Channel 1 runs 50, 52, 30, 60: 30 is its odd line. Over the whole
    // transcript 20, 30, 60 would be the order and 50 and 52 the odd ones.
    expect(perLine).toEqual([[], [], [], ['backwards_start'], []])
  })

  it('caps a channel turn at the next start of its own channel', () => {
    expect(
      lineIssues([
        { start: 0, end: 30, text: twelve, sourceChannel: 0 },
        { start: 1, end: 3, text: 'ok', sourceChannel: 0 }
      ])[0]
    ).toEqual(['cramped_lines'])
  })

  it('keeps the whole-transcript rules for unknown or invalid channel metadata', () => {
    for (const sourceChannel of [undefined, null, -1, 1.5, NaN, Infinity]) {
      const perLine = lineIssues([
        { start: 10, end: 20, text: twelve, sourceChannel },
        { start: 10, end: 20, text: twelve, sourceChannel }
      ])
      expect(perLine).toEqual([['cramped_lines'], ['repeated_start', 'duplicate_line']])
    }
  })

  it('compares a verified-channel line with unknown-channel lines, which could belong to it', () => {
    const perLine = lineIssues([
      { start: 10, end: 11, text: 'a' },
      { start: 10, end: 11, text: 'b', sourceChannel: 0 },
      { start: 11, end: 12, text: 'c', sourceChannel: 1 },
      { start: 2, end: 3, text: 'd', sourceChannel: 1 },
      { start: 12, end: 13, text: 'e', sourceChannel: 1 }
    ])
    // The unknown line at 10 s could be channel 1's own previous turn, so 2 s is backwards.
    expect(perLine).toEqual([[], ['repeated_start'], [], ['backwards_start'], []])
  })

  it('does not rewrite the source lines', () => {
    const lines = [
      { start: 10, end: 20, text: twelve, sourceChannel: 0 },
      { start: 10, end: 19, text: twelve, sourceChannel: 1 }
    ]
    const before = JSON.stringify(lines)
    lineIssues(lines)
    expect(JSON.stringify(lines)).toBe(before)
  })
})

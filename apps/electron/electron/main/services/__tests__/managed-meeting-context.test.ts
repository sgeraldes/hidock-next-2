// @vitest-environment node
import { Buffer } from 'node:buffer'
import { describe, expect, it } from 'vitest'
import {
  MANAGED_CHAT_RESERVE,
  managedMeetingMessageBytes,
  planManagedMeeting,
} from '../managed-meeting-context'

const minimumBudget = { maxContextTokens: 1024, maxOutputTokens: 256 }
const sourceBytes = (part: string) => Buffer.byteLength(part, 'utf8')
const promptBytes = (part: string) => managedMeetingMessageBytes(`Extract source evidence: ${JSON.stringify(part)}`)

describe('managed meeting context planning', () => {
  it('gives complete, deterministic coverage with every serialized prompt inside the budget', () => {
    const text = '\n  ' + 'Se revisó el informe de “producción” con datos de 東京. 🙂\r\n'.repeat(320) + '  \n'
    const budget = { maxContextTokens: 4096, maxOutputTokens: 512 }
    const plan = planManagedMeeting(text, budget, promptBytes)

    expect(plan).toEqual(planManagedMeeting(text, budget, promptBytes))
    expect(plan.parts.length).toBeGreaterThan(1)
    expect(plan.maxOutputTokens).toBe(512)
    let expectedStart = 0
    for (const { text: part, start, end } of plan.parts) {
      expect(start).toBe(expectedStart)
      expect(end).toBeGreaterThan(start)
      expect(part).toBe(text.slice(start, end))
      expect(promptBytes(part) + MANAGED_CHAT_RESERVE + plan.maxOutputTokens).toBeLessThanOrEqual(4096)
      expectedStart = end
    }
    expect(expectedStart).toBe(text.length)
    expect(plan.parts.map(part => part.text).join('')).toBe(text)
  })

  it('measures and splits only at complete UTF-16 code points', () => {
    const prefix = 'x'.repeat(383)
    const text = prefix + '🙂東京'
    const measure = (part: string) => {
      expect(part).not.toMatch(/[\uD800-\uDFFF]/u)
      return sourceBytes(part)
    }
    const { parts } = planManagedMeeting(text, minimumBudget, measure)

    expect(parts).toEqual([
      { text: prefix, start: 0, end: 383 },
      { text: '🙂東京', start: 383, end: text.length },
    ])
  })

  it('counts escaped JSON and multibyte text in the serialized wire message', () => {
    const prompt = 'línea\n"東京"'
    const message = JSON.stringify([{ role: 'user', content: prompt }])
    expect(managedMeetingMessageBytes(prompt)).toBe(Buffer.byteLength(message, 'utf8'))
    expect(managedMeetingMessageBytes(prompt)).toBeGreaterThan(message.length)
  })

  it('caps the managed plan even if the host advertises a larger window', () => {
    const text = 'x'.repeat(8500)
    const plan = planManagedMeeting(text, { maxContextTokens: 65536, maxOutputTokens: 2048 }, sourceBytes)

    expect(plan.maxOutputTokens).toBe(768)
    expect(plan.parts.length).toBe(2)
    expect(plan.parts[0].end).toBe(8192 - MANAGED_CHAT_RESERVE - plan.maxOutputTokens)
  })

  it.each([
    { maxContextTokens: 0, maxOutputTokens: 256 },
    { maxContextTokens: 1024, maxOutputTokens: -1 },
    { maxContextTokens: 1.5, maxOutputTokens: 256 },
    { maxContextTokens: 1024, maxOutputTokens: Infinity },
  ])('rejects invalid advertised capabilities %o', (budget) => {
    expect(() => planManagedMeeting('source', budget, promptBytes)).toThrow('context is unavailable')
  })

  it('rejects insufficient output or prompt capacity', () => {
    expect(() => planManagedMeeting('source', { ...minimumBudget, maxOutputTokens: 255 }, promptBytes))
      .toThrow('context is insufficient')
    expect(() => planManagedMeeting('source', minimumBudget, part => 321 + sourceBytes(part)))
      .toThrow('context is insufficient')
  })

  it('rejects blank input, malformed source UTF-16, and invalid measured sizes', () => {
    expect(() => planManagedMeeting(' \t\r\n', minimumBudget, promptBytes)).toThrow('context is unavailable')
    expect(() => planManagedMeeting('broken \ud83d', minimumBudget, promptBytes)).toThrow('invalid UTF-16')
    expect(() => planManagedMeeting('source', minimumBudget, () => NaN)).toThrow('Invalid managed meeting message size')
  })

  it('rejects the plan when the next complete source character does not fit', () => {
    expect(() => planManagedMeeting('🙂', minimumBudget, part => part.length > 0 ? 385 : 0))
      .toThrow('cannot fit the next source character')
  })

  it('rejects oversized sources instead of returning a truncated 32-part plan', () => {
    const text = 'x'.repeat(32 * (1024 - MANAGED_CHAT_RESERVE - 256))
    const { parts } = planManagedMeeting(text, minimumBudget, sourceBytes)
    expect(parts).toHaveLength(32)
    expect(parts.map(part => part.text).join('')).toBe(text)
    expect(() => planManagedMeeting(text + 'x', minimumBudget, sourceBytes)).toThrow('more than 32 bounded parts')
  })
})

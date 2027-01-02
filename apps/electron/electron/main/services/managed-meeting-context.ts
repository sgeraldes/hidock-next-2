import { Buffer } from 'node:buffer'

export const MANAGED_CHAT_RESERVE = 384
const MANAGED_CONTEXT_LIMIT = 8192
const MANAGED_MIN_OUTPUT = 256
const MANAGED_MAX_OUTPUT = 768
const MANAGED_MIN_SOURCE_BYTES = 64
const MANAGED_PART_LIMIT = 32

export interface ManagedMeetingBudget {
  maxContextTokens: number
  maxOutputTokens: number
}

export interface ManagedSourcePart {
  text: string
  /** Inclusive start and exclusive end, measured in UTF-16 code units. */
  start: number
  end: number
}

function codePointBoundary(text: string, offset: number): number {
  const unit = text.charCodeAt(offset)
  return unit >= 0xdc00 && unit <= 0xdfff ? offset - 1 : offset
}

/**
 * Plan contiguous source fragments with a conservative byte budget. The host
 * still checks its own chat template and exact tokenizer before generation.
 * messageBytes measures the complete serialized user message and must grow
 * monotonically as the source prefix grows.
 */
export function planManagedMeeting(
  text: string,
  budget: ManagedMeetingBudget,
  messageBytes: (part: string) => number,
): { parts: ManagedSourcePart[]; maxOutputTokens: number } {
  if (!text.trim() || !Number.isSafeInteger(budget.maxContextTokens) || budget.maxContextTokens < 1
    || !Number.isSafeInteger(budget.maxOutputTokens) || budget.maxOutputTokens < 1) {
    throw new Error('Managed meeting context is unavailable')
  }
  // In Unicode mode this range matches only lone surrogate code units.
  if (/[\uD800-\uDFFF]/u.test(text)) throw new Error('Managed meeting source contains invalid UTF-16')

  const context = Math.min(budget.maxContextTokens, MANAGED_CONTEXT_LIMIT)
  const maxOutputTokens = Math.min(MANAGED_MAX_OUTPUT, budget.maxOutputTokens, Math.floor(context / 4))
  const messageLimit = context - MANAGED_CHAT_RESERVE - maxOutputTokens
  const measuredBytes = (part: string): number => {
    const bytes = messageBytes(part)
    if (!Number.isSafeInteger(bytes) || bytes < 0) throw new Error('Invalid managed meeting message size')
    return bytes
  }
  if (maxOutputTokens < MANAGED_MIN_OUTPUT || measuredBytes('') + MANAGED_MIN_SOURCE_BYTES > messageLimit) {
    throw new Error('Managed meeting context is insufficient')
  }

  const parts: ManagedSourcePart[] = []
  let start = 0
  while (start < text.length) {
    if (parts.length === MANAGED_PART_LIMIT) {
      throw new Error('Managed meeting requires more than 32 bounded parts')
    }
    let low = start
    let high = Math.min(text.length, start + messageLimit)
    while (low < high) {
      const middle = Math.ceil((low + high) / 2)
      const end = codePointBoundary(text, middle)
      if (measuredBytes(text.slice(start, end)) <= messageLimit) low = middle
      else high = middle - 1
    }

    let end = codePointBoundary(text, low)
    if (end < text.length) {
      const part = text.slice(start, end)
      const separator = Math.max(part.lastIndexOf('\n'), part.lastIndexOf(' '))
      if (separator >= Math.floor(part.length * 0.75)) end = start + separator + 1
    }
    if (end <= start) throw new Error('Managed meeting context cannot fit the next source character')
    parts.push({ text: text.slice(start, end), start, end })
    start = end
  }
  return { parts, maxOutputTokens }
}

export function managedMeetingMessageBytes(prompt: string): number {
  const message = [{ role: 'user', content: prompt }]
  return Buffer.byteLength(JSON.stringify(message), 'utf8')
}

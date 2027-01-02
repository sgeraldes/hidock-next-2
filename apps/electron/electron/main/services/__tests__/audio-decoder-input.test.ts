// @vitest-environment node
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { withAudioPrefixInput } from '../audio-decoder-input'

let dir: string

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'hidock-audio-prefix-'))
})

afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

function nativeMarkerTrailer(timestampsMs: number[]): Buffer {
  const trailer = Buffer.alloc(12 + timestampsMs.length * 4)
  trailer.write('HiDockVM', 0, 'ascii')
  trailer.writeUInt32LE(timestampsMs.length, 8)
  timestampsMs.forEach((timestamp, index) => trailer.writeUInt32LE(timestamp, 12 + index * 4))
  return trailer
}

function sha256(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

describe('bounded audio decoder input', () => {
  it.each([
    ['zero-count', []],
    ['nonzero', [0, 12345, 0xffffffff]],
  ])('builds a seekable prefix URL for a valid %s marker trailer', async (label, timestampsMs) => {
    const audio = Buffer.from([0xff, 0xf3, 0x88, 0xc4, 1, 2, 3, 4])
    const filePath = join(dir, `${label}.mp3`)
    writeFileSync(filePath, Buffer.concat([audio, nativeMarkerTrailer(timestampsMs)]))
    const originalHash = sha256(filePath)

    const input = await withAudioPrefixInput(filePath, async (decoderInput) => decoderInput)

    expect(input).toBe(`subfile,,start,0,end,${audio.length},,:${filePath}`)
    expect(sha256(filePath)).toBe(originalHash)
  })

  it('uses the original path when no trailer is present', async () => {
    const filePath = join(dir, 'no-trailer.mp3')
    writeFileSync(filePath, Buffer.from([0xff, 0xf3, 0x88, 0xc4]))
    await expect(withAudioPrefixInput(filePath, async (input) => input)).resolves.toBe(filePath)
  })

  it('rejects malformed marker-like tails before calling the decoder', async () => {
    const malformed = Buffer.alloc(12)
    malformed.write('HiDockVM', 0, 'ascii')
    malformed.writeUInt32LE(1, 8)
    const filePath = join(dir, 'malformed.mp3')
    writeFileSync(filePath, Buffer.concat([Buffer.from([0xff, 0xf3, 0x88, 0xc4]), malformed]))
    const decode = vi.fn(async (input: string) => input)

    await expect(withAudioPrefixInput(filePath, decode)).rejects.toThrow('Malformed or ambiguous HiDockVM trailer')
    expect(decode).not.toHaveBeenCalled()
  })

  it('checks cancellation after source validation and before starting a decoder', async () => {
    const filePath = join(dir, 'cancelled.mp3')
    writeFileSync(filePath, Buffer.from([0xff, 0xf3, 0x88, 0xc4]))
    const decode = vi.fn(async (input: string) => input)
    let checks = 0

    await expect(withAudioPrefixInput(filePath, decode, {
      checkContinue: () => { if (++checks === 3) throw new Error('cancelled before decoder') },
    })).rejects.toThrow('cancelled before decoder')
    expect(decode).not.toHaveBeenCalled()
  })
})

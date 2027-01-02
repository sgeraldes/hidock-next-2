import { createHash } from 'node:crypto'
import { closeSync, fstatSync, openSync, readSync, type BigIntStats } from 'node:fs'

export const NATIVE_MARKER_CAPACITY = 100
export const NATIVE_MARKER_TRAILER_MAX_BYTES = 12 + NATIVE_MARKER_CAPACITY * 4

const SIGNATURE = Buffer.from('HiDockVM', 'ascii')

export interface NativeMarkerTrailer {
  present: boolean
  timestampsMs: number[]
  audioPrefixBytes: number
  trailerSha256?: string
}

/** Indicates that bounded tail bytes cannot be treated as a native marker table. */
export class NativeMarkerTrailerFormatError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'NativeMarkerTrailerFormatError'
  }
}

/** Parse a bounded tail and accept a trailer only when its table ends exactly at EOF. */
export function parseNativeMarkerTail(tail: Buffer, fileBytes: number): NativeMarkerTrailer {
  if (!Number.isSafeInteger(fileBytes) || fileBytes < tail.length || tail.length > NATIVE_MARKER_TRAILER_MAX_BYTES) {
    throw new NativeMarkerTrailerFormatError('Invalid native marker tail')
  }
  let result: NativeMarkerTrailer | undefined
  for (let offset = 0; offset + SIGNATURE.length <= tail.length; offset++) {
    if (!tail.subarray(offset, offset + SIGNATURE.length).equals(SIGNATURE)) continue
    if (offset + 12 > tail.length) throw new NativeMarkerTrailerFormatError('Truncated HiDockVM trailer')
    const count = tail.readUInt32LE(offset + 8)
    if (count > NATIVE_MARKER_CAPACITY || offset + 12 + count * 4 !== tail.length || result) {
      throw new NativeMarkerTrailerFormatError('Malformed or ambiguous HiDockVM trailer')
    }
    result = {
      present: true,
      timestampsMs: Array.from({ length: count }, (_, index) => tail.readUInt32LE(offset + 12 + index * 4)),
      audioPrefixBytes: fileBytes - tail.length + offset,
      trailerSha256: createHash('sha256').update(tail.subarray(offset)).digest('hex'),
    }
  }
  return result ?? { present: false, timestampsMs: [], audioPrefixBytes: fileBytes }
}

/** A WAV marker table must be appended after the RIFF extent, not inside it. */
export function validateNativeMarkerTrailerForAudio(trailer: NativeMarkerTrailer, header: Buffer): void {
  const isWav = header.length >= 12 && header.toString('ascii', 0, 4) === 'RIFF' && header.toString('ascii', 8, 12) === 'WAVE'
  if (trailer.present && isWav && trailer.audioPrefixBytes !== header.readUInt32LE(4) + 8) {
    throw new NativeMarkerTrailerFormatError('Native WAV markers must follow the complete RIFF payload')
  }
}

/** Read at most 412 bytes from an already-open descriptor. */
export function readNativeMarkerTailFromFdSync(fd: number, fileBytes: number): NativeMarkerTrailer {
  if (!Number.isSafeInteger(fileBytes) || fileBytes < 0) {
    throw new NativeMarkerTrailerFormatError('Invalid native marker file size')
  }
  const length = Math.min(fileBytes, NATIVE_MARKER_TRAILER_MAX_BYTES)
  const tail = Buffer.alloc(length)
  let received = 0
  const start = fileBytes - length
  while (received < length) {
    const count = readSync(fd, tail, received, length - received, start + received)
    if (count === 0) throw new Error('Recording changed while reading native marker tail')
    received += count
  }
  const trailer = parseNativeMarkerTail(tail, fileBytes)
  if (trailer.present && fileBytes >= 12) {
    const header = Buffer.alloc(12)
    let received = 0
    while (received < header.length) {
      const count = readSync(fd, header, received, header.length - received, received)
      if (count === 0) throw new Error('Recording changed while reading native marker header')
      received += count
    }
    validateNativeMarkerTrailerForAudio(trailer, header)
  }
  return trailer
}

function unchangedFile(before: BigIntStats, after: BigIntStats): boolean {
  return before.dev === after.dev && before.ino === after.ino && before.size === after.size &&
    before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs
}

/**
 * Return a validated audio prefix length without changing the source.
 */
export function readAudioPrefixBytesSync(filePath: string, expectedFileBytes: number): number {
  const fd = openSync(filePath, 'r')
  try {
    const before = fstatSync(fd, { bigint: true })
    if (!before.isFile() || before.size !== BigInt(expectedFileBytes)) {
      throw new Error('Recording changed while reading native marker tail')
    }

    const trailer = readNativeMarkerTailFromFdSync(fd, expectedFileBytes)

    const after = fstatSync(fd, { bigint: true })
    if (!unchangedFile(before, after)) throw new Error('Recording changed while reading native marker tail')
    return trailer.audioPrefixBytes
  } finally {
    closeSync(fd)
  }
}

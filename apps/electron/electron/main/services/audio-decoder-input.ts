import { closeSync, fstatSync, openSync, statSync, type BigIntStats } from 'node:fs'
import { readNativeMarkerTailFromFdSync } from './native-marker-trailer'

const BIGINT_STATS = { bigint: true } as const

function sameSnapshot(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size &&
    left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs
}

function assertPathStillMatches(filePath: string, before: BigIntStats): void {
  const current = statSync(filePath, BIGINT_STATS)
  if (!sameSnapshot(before, current)) throw new Error('Recording changed while preparing audio decoder input')
}

/**
 * Provide a seekable FFmpeg subfile URL bounded to audio bytes when the source
 * ends with a validated HiDockVM marker table. The original file is untouched.
 */
export async function withAudioPrefixInput<T>(
  filePath: string,
  decode: (input: string) => Promise<T>,
  options: { checkContinue?: () => void } = {}
): Promise<T> {
  options.checkContinue?.()
  const fd = openSync(filePath, 'r')
  let sourceOpen = true
  const closeSource = () => {
    if (!sourceOpen) return
    closeSync(fd)
    sourceOpen = false
  }

  try {
    const before = fstatSync(fd, BIGINT_STATS)
    if (!before.isFile() || before.size > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error('Expected a seekable recording file')
    }
    const fileBytes = Number(before.size)
    const trailer = readNativeMarkerTailFromFdSync(fd, fileBytes)
    const afterTail = fstatSync(fd, BIGINT_STATS)
    if (!sameSnapshot(before, afterTail)) throw new Error('Recording changed while reading native marker tail')
    if (trailer.present && trailer.audioPrefixBytes === 0) {
      throw new Error('Native marker trailer leaves no audio payload')
    }

    assertPathStillMatches(filePath, before)
    options.checkContinue?.()
    const input = trailer.present
      ? `subfile,,start,0,end,${trailer.audioPrefixBytes},,:${filePath}`
      : filePath
    closeSource()
    options.checkContinue?.()
    return await decode(input)
  } finally {
    closeSource()
  }
}

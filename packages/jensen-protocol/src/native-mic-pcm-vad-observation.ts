/**
 * F11A selector-03 codec for the forward firmware's read-only PCM VAD snapshot.
 * This module only parses bytes. It does not attest the installed image,
 * identify either PCM lane as a physical microphone, or establish freshness.
 */

export const NATIVE_MIC_PCM_VAD_OBSERVATION_COMMAND = 0xf11a
export const NATIVE_MIC_PCM_VAD_OBSERVATION_REQUEST_SELECTOR = 0x03
export const NATIVE_MIC_PCM_VAD_OBSERVATION_REPLY_BYTES = 32
export const NATIVE_MIC_PCM_VAD_OBSERVATION_VERSION = 3

export const NATIVE_MIC_PCM_VAD_STATUS_OK = 0
export const NATIVE_MIC_PCM_VAD_STATUS_BUSY = 1
export const NATIVE_MIC_PCM_VAD_STATUS_UNAVAILABLE = 2

export const NATIVE_MIC_PCM_VAD_HAS_FRAME = 0x01
export const NATIVE_MIC_PCM_VAD_ACTIVE = 0x02
export const NATIVE_MIC_PCM_VAD_CLASSIFIER_ENABLED = 0x04

export type NativeMicPcmVadStatus = 'ok' | 'busy' | 'unavailable'

interface NativeMicPcmVadObservationBase {
  version: 3
  source: 'unknown'
  freshness: 'unknown'
  age: null
  imageAttested: false
}

export type NativeMicPcmVadObservation =
  | (NativeMicPcmVadObservationBase & {
    status: 'ok'
    hasFrame: boolean
    classifierEnabled: boolean
    /** Last-frame classifier result; null when no frame exists or classification is disabled. */
    lastFrameActive: boolean | null
    /** Number of callback invocations observed by the cache, including invalid spans. */
    calls: number
    /** Cumulative frames from valid spans; the firmware counter is uint32. */
    totalFrames: number
    /** Byte span of the most recent valid callback, or zero before the first valid span. */
    lastSpanBytes: number
    /** Mean absolute signed-16 value for lane 0; physical source is unqualified. */
    lane0MeanAbs: number
    /** Mean absolute signed-16 value for lane 1; physical source is unqualified. */
    lane1MeanAbs: number
    noiseFloor: number
    /** Even sequence from the firmware snapshot cache; it is not a clock. */
    sequence: number
  })
  | (NativeMicPcmVadObservationBase & { status: 'busy' | 'unavailable' })

/** Encode the exact one-byte selector-03 request. This function sends nothing. */
export function encodeNativeMicPcmVadObservationRequest(): Uint8Array {
  return Uint8Array.of(NATIVE_MIC_PCM_VAD_OBSERVATION_REQUEST_SELECTOR)
}

/**
 * Parse the exact v3 32-byte F11A body. Malformed or internally inconsistent
 * snapshots return null; non-OK replies carry no cached fields.
 */
export function parseNativeMicPcmVadObservationReply(body: Uint8Array): NativeMicPcmVadObservation | null {
  if (!(body instanceof Uint8Array) || body.byteLength !== NATIVE_MIC_PCM_VAD_OBSERVATION_REPLY_BYTES) return null

  const [statusByte, version, flags, reserved] = body
  if (version !== NATIVE_MIC_PCM_VAD_OBSERVATION_VERSION || reserved !== 0) return null
  if (statusByte > NATIVE_MIC_PCM_VAD_STATUS_UNAVAILABLE) return null
  if ((flags & ~(NATIVE_MIC_PCM_VAD_HAS_FRAME | NATIVE_MIC_PCM_VAD_ACTIVE | NATIVE_MIC_PCM_VAD_CLASSIFIER_ENABLED)) !== 0) return null

  const base = { version: NATIVE_MIC_PCM_VAD_OBSERVATION_VERSION, source: 'unknown', freshness: 'unknown', age: null, imageAttested: false } as const
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength)
  const calls = view.getUint32(4, false)
  const totalFrames = view.getUint32(8, false)
  const lastSpanBytes = view.getUint32(12, false)
  const lane0MeanAbs = view.getUint32(16, false)
  const lane1MeanAbs = view.getUint32(20, false)
  const noiseFloor = view.getUint32(24, false)
  const sequence = view.getUint32(28, false)

  if (statusByte !== NATIVE_MIC_PCM_VAD_STATUS_OK) {
    if (flags !== 0 || body.subarray(4).some((byte) => byte !== 0)) return null
    return { ...base, status: statusByte === NATIVE_MIC_PCM_VAD_STATUS_BUSY ? 'busy' : 'unavailable' }
  }

  const hasFrame = (flags & NATIVE_MIC_PCM_VAD_HAS_FRAME) !== 0
  const activeFlag = (flags & NATIVE_MIC_PCM_VAD_ACTIVE) !== 0
  const classifierEnabled = (flags & NATIVE_MIC_PCM_VAD_CLASSIFIER_ENABLED) !== 0

  if ((sequence & 1) !== 0) return null
  if (activeFlag && (!hasFrame || !classifierEnabled)) return null
  if (lane0MeanAbs > 32768 || lane1MeanAbs > 32768 || noiseFloor > 32768) return null
  if (hasFrame) {
    if (lastSpanBytes < 4 || lastSpanBytes > 16384 || (lastSpanBytes & 3) !== 0) return null
  } else if (totalFrames !== 0 || lastSpanBytes !== 0 || lane0MeanAbs !== 0 || lane1MeanAbs !== 0 || noiseFloor !== 0) {
    return null
  }

  return {
    ...base,
    status: 'ok',
    hasFrame,
    classifierEnabled,
    lastFrameActive: hasFrame && classifierEnabled ? activeFlag : null,
    calls,
    totalFrames,
    lastSpanBytes,
    lane0MeanAbs,
    lane1MeanAbs,
    noiseFloor,
    sequence,
  }
}

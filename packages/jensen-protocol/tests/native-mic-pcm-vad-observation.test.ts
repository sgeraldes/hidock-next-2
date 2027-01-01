import { describe, expect, it } from 'vitest'
import {
  NATIVE_MIC_PCM_VAD_ACTIVE,
  NATIVE_MIC_PCM_VAD_CLASSIFIER_ENABLED,
  NATIVE_MIC_PCM_VAD_HAS_FRAME,
  NATIVE_MIC_PCM_VAD_OBSERVATION_REPLY_BYTES,
  NATIVE_MIC_PCM_VAD_OBSERVATION_VERSION,
  encodeNativeMicPcmVadObservationRequest,
  parseNativeMicPcmVadObservationReply,
} from '../src/index.js'

interface ReplyFields {
  status?: number
  flags?: number
  reserved?: number
  calls?: number
  totalFrames?: number
  lastSpanBytes?: number
  lane0MeanAbs?: number
  lane1MeanAbs?: number
  noiseFloor?: number
  sequence?: number
}

function reply(fields: ReplyFields = {}): Uint8Array {
  const body = new Uint8Array(NATIVE_MIC_PCM_VAD_OBSERVATION_REPLY_BYTES)
  const view = new DataView(body.buffer)
  body[0] = fields.status ?? 0
  body[1] = NATIVE_MIC_PCM_VAD_OBSERVATION_VERSION
  body[2] = fields.flags ?? (NATIVE_MIC_PCM_VAD_HAS_FRAME | NATIVE_MIC_PCM_VAD_ACTIVE | NATIVE_MIC_PCM_VAD_CLASSIFIER_ENABLED)
  body[3] = fields.reserved ?? 0
  view.setUint32(4, fields.calls ?? 9, false)
  view.setUint32(8, fields.totalFrames ?? 0x01020304, false)
  view.setUint32(12, fields.lastSpanBytes ?? 4096, false)
  view.setUint32(16, fields.lane0MeanAbs ?? 258, false)
  view.setUint32(20, fields.lane1MeanAbs ?? 515, false)
  view.setUint32(24, fields.noiseFloor ?? 45, false)
  view.setUint32(28, fields.sequence ?? 0xfffffffe, false)
  return body
}

describe('native mic PCM VAD selector-03 codec', () => {
  it('encodes only selector 03 and parses the exact v3 big-endian snapshot', () => {
    expect(Array.from(encodeNativeMicPcmVadObservationRequest())).toEqual([3])
    expect(parseNativeMicPcmVadObservationReply(reply())).toEqual({
      version: 3,
      status: 'ok',
      hasFrame: true,
      classifierEnabled: true,
      lastFrameActive: true,
      calls: 9,
      totalFrames: 0x01020304,
      lastSpanBytes: 4096,
      lane0MeanAbs: 258,
      lane1MeanAbs: 515,
      noiseFloor: 45,
      sequence: 0xfffffffe,
      source: 'unknown',
      freshness: 'unknown',
      age: null,
      imageAttested: false,
    })
    expect(parseNativeMicPcmVadObservationReply(reply({ calls: 0, totalFrames: 0, sequence: 0 }))).toMatchObject({
      hasFrame: true, calls: 0, totalFrames: 0, sequence: 0,
    })
  })

  it('honors byteOffset and exposes activity only with a frame and enabled classifier', () => {
    const golden = reply({ flags: NATIVE_MIC_PCM_VAD_HAS_FRAME | NATIVE_MIC_PCM_VAD_CLASSIFIER_ENABLED, noiseFloor: 0 })
    const padded = Uint8Array.from([0xaa, 0xbb, ...golden, 0xcc])
    expect(parseNativeMicPcmVadObservationReply(padded.subarray(2, 2 + golden.length))).toMatchObject({
      hasFrame: true, classifierEnabled: true, lastFrameActive: false, lane0MeanAbs: 258, lane1MeanAbs: 515,
    })

    const disabled = reply({ flags: NATIVE_MIC_PCM_VAD_HAS_FRAME, noiseFloor: 12 })
    expect(parseNativeMicPcmVadObservationReply(disabled)).toMatchObject({
      hasFrame: true, classifierEnabled: false, lastFrameActive: null, lane0MeanAbs: 258, lane1MeanAbs: 515, noiseFloor: 12,
    })

    const noFrame = reply({ flags: NATIVE_MIC_PCM_VAD_CLASSIFIER_ENABLED, calls: 4, totalFrames: 0,
      lastSpanBytes: 0, lane0MeanAbs: 0, lane1MeanAbs: 0, noiseFloor: 0, sequence: 8 })
    expect(parseNativeMicPcmVadObservationReply(noFrame)).toMatchObject({
      status: 'ok', hasFrame: false, classifierEnabled: true, lastFrameActive: null, calls: 4, sequence: 8,
    })
  })

  it.each([
    ['busy', reply({ status: 1, flags: 0, calls: 0, totalFrames: 0, lastSpanBytes: 0, lane0MeanAbs: 0, lane1MeanAbs: 0, noiseFloor: 0, sequence: 0 })],
    ['unavailable', reply({ status: 2, flags: 0, calls: 0, totalFrames: 0, lastSpanBytes: 0, lane0MeanAbs: 0, lane1MeanAbs: 0, noiseFloor: 0, sequence: 0 })],
  ] as const)('returns status-only %s replies', (_label, body) => {
    expect(parseNativeMicPcmVadObservationReply(body)).toMatchObject({ status: _label })
    expect(parseNativeMicPcmVadObservationReply(body)).not.toHaveProperty('calls')
  })

  it('rejects malformed headers, non-OK payloads, and incoherent flags/counters', () => {
    const badBodies: Uint8Array[] = []
    badBodies.push(new Uint8Array(31))

    const wrongVersion = reply(); wrongVersion[1] = 2; badBodies.push(wrongVersion)
    const unknownStatus = reply(); unknownStatus[0] = 3; badBodies.push(unknownStatus)
    const reserved = reply(); reserved[3] = 1; badBodies.push(reserved)
    const unknownFlags = reply(); unknownFlags[2] |= 0x08; badBodies.push(unknownFlags)

    badBodies.push(reply({ status: 1 }))
    badBodies.push(reply({ status: 2, flags: 0, calls: 1, totalFrames: 0, lastSpanBytes: 0, lane0MeanAbs: 0, lane1MeanAbs: 0, noiseFloor: 0, sequence: 0 }))
    badBodies.push(reply({ sequence: 3 }))
    badBodies.push(reply({ flags: NATIVE_MIC_PCM_VAD_ACTIVE | NATIVE_MIC_PCM_VAD_CLASSIFIER_ENABLED }))
    badBodies.push(reply({ flags: NATIVE_MIC_PCM_VAD_HAS_FRAME | NATIVE_MIC_PCM_VAD_ACTIVE }))
    badBodies.push(reply({ lane0MeanAbs: 32769 }))
    badBodies.push(reply({ lane1MeanAbs: 0xffffffff }))
    badBodies.push(reply({ noiseFloor: 32769 }))
    badBodies.push(reply({ lastSpanBytes: 0 }))
    badBodies.push(reply({ lastSpanBytes: 3 }))
    badBodies.push(reply({ lastSpanBytes: 16388 }))
    badBodies.push(reply({ lastSpanBytes: 6 }))
    badBodies.push(reply({ flags: NATIVE_MIC_PCM_VAD_HAS_FRAME | NATIVE_MIC_PCM_VAD_CLASSIFIER_ENABLED,
      lastSpanBytes: 0, lane0MeanAbs: 0, lane1MeanAbs: 0, noiseFloor: 0 }))
    for (const body of badBodies) expect(parseNativeMicPcmVadObservationReply(body)).toBeNull()
  })
})

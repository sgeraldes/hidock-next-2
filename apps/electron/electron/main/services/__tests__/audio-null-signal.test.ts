// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { AudioNullSignal, hasContradictoryAudioEvidence } from '../audio-null-signal'

function measure(bytes: Buffer, channels = 1, corroborated = false, seconds = bytes.length / 32000 / channels) {
  const meter = new AudioNullSignal(channels)
  for (let i = 0; i < bytes.length; i += 4093) meter.write(bytes.subarray(i, i + 4093))
  return meter.finish(seconds, corroborated)
}

describe('automatic null audio gate', () => {
  it('requires a complete decode and matching duration', () => {
    expect(measure(Buffer.alloc(0))).toBeNull()
    expect(measure(Buffer.alloc(32001))).toBeNull()
    expect(measure(Buffer.alloc(32000), 1, false, 30)).toBeNull()
    expect(measure(Buffer.alloc(32000), 1, false, NaN)).toBeNull()
    expect(() => new AudioNullSignal(3)).toThrow()
  })

  it('recognizes silence and clicks split across arbitrary decoder chunks', () => {
    const pcm = Buffer.alloc(32000 * 60)
    expect(measure(pcm)?.category).toBe('silent')
    pcm.writeInt16LE(27000, 4092)
    pcm.writeInt16LE(-31000, pcm.length - 2)
    expect(measure(pcm)?.category).toBe('noise')
  })

  it('preserves low level activity and stereo cancellation over long pauses', () => {
    const pcm = Buffer.alloc(64000 * 60)
    for (let i = 0; i < 32000; i++) pcm.writeInt16LE(40, i * 4 + 2)
    expect(measure(pcm, 2, true)).toBeNull()
    for (let i = 0; i < 32000; i++) pcm.writeInt16LE(-40, i * 4)
    expect(measure(pcm, 2, true)).toBeNull()
  })

  it('protects brief tonal activity even when the prior text is suspect', () => {
    for (const volume of [22, 3000]) {
      const pcm = Buffer.alloc(32000 * 60)
      for (let i = 0; i < 1600; i++) pcm.writeInt16LE(Math.round(volume * Math.sin(i * 0.1)), i * 2)
      expect(measure(pcm, 1, true)).toBeNull()
    }
  })

  it('requires corroboration for a continuous quiet floor', () => {
    const pcm = Buffer.alloc(32000 * 60)
    for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(18, i)
    expect(measure(pcm)).toBeNull()
    expect(measure(pcm, 1, true)?.category).toBe('noise')
  })

  it('rejects missing, malformed and single-flag evidence', () => {
    const reasons = [{ code: 'sample_contradicts' }, { code: 'much_text_without_audio' }]
    const row = { validity_status: 'invalid', validity_json: JSON.stringify({ status: 'invalid', reasons }) }
    expect(hasContradictoryAudioEvidence(row)).toBe(true)
    expect(hasContradictoryAudioEvidence()).toBe(false)
    expect(hasContradictoryAudioEvidence({ ...row, validity_json: '{' })).toBe(false)
    expect(hasContradictoryAudioEvidence({ ...row, validity_status: 'valid' })).toBe(false)
    reasons.pop()
    expect(hasContradictoryAudioEvidence({ ...row, validity_json: JSON.stringify({ status: 'invalid', reasons }) })).toBe(false)
  })
})

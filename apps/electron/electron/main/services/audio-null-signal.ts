export { AudioNullSignal, type AudioNullEvidence } from '../../../../model-host/src/audio-null-signal.mjs'

export function hasContradictoryAudioEvidence(row?: { validity_status: string; validity_json: string }) {
  if (row?.validity_status !== 'invalid') return false
  try {
    const evidence = JSON.parse(row.validity_json)
    const codes = new Set(evidence.reasons.map((r: { code: string }) => r.code))
    return evidence.status === 'invalid' && codes.has('sample_contradicts') && codes.has('much_text_without_audio')
  } catch { return false }
}

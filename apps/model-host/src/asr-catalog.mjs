/** Explicit engines; availability still requires a successful host-side audio test. */
export const ONNX_ASR = {
  'nvidia/parakeet-tdt-0.6b-v3': {
    directory: 'sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8',
    exitCode: 78,
  },
  'Qwen/Qwen3-ASR-0.6B': {
    directory: 'sherpa-onnx-qwen3-asr-0.6B-int8-2026-03-25',
    exitCode: 79,
  },
}
export const PHOTON_ASR = {
  'moondream/parakeet-ultra': { directory: 'photon-parakeet-ultra', exitCode: 80 },
  'Qwen/Qwen3-ASR-1.7B': { directory: 'photon-qwen3-asr-1.7b', exitCode: 81 },
}
export const NATIVE_ASR = {
  'nvidia/nemotron-3.5-asr-streaming-0.6b': { directory: 'nemotron-3.5-asr-streaming-0.6b-gguf', exitCode: 82 },
}
export const MOSS_ASR = { 'OpenMOSS-Team/MOSS-Transcribe-Diarize': { directory: 'moss-transcribe-diarize', exitCode: 83 } }
export const AUDIO8_ASR = { 'Edge0/Audio8-ASR-Infinite': { directory: 'audio8-asr-infinite', exitCode: 85 } }
export const COHERE_V2_ASR = {
  'CohereLabs/cohere-transcribe-2.0': { directory: 'cohere-transcribe-2.0', exitCode: 89 },
  'CohereLabs/cohere-transcribe-2.0-nano': { directory: 'cohere-transcribe-2.0-nano', exitCode: 90 },
}
export const QVAC_ASR = {
  'qvac/TranscribePsy2-0.6B-ggufs': { checkpoint: 'transcribepsy2-0.6b-q8_0.gguf', exitCode: 91 },
  'qvac/TranscribePsy2-250M-EU-sub-ggufs': { checkpoint: 'transcribepsy2-250m-eu-sub-q8_0.gguf', exitCode: 92 },
}
export const ASR_MODELS = new Set([
  'CohereLabs/cohere-transcribe-03-2026', 'microsoft/VibeVoice-ASR', ...Object.keys(ONNX_ASR), ...Object.keys(PHOTON_ASR), ...Object.keys(NATIVE_ASR), ...Object.keys(MOSS_ASR), ...Object.keys(AUDIO8_ASR),
  ...Object.keys(COHERE_V2_ASR), ...Object.keys(QVAC_ASR),
])

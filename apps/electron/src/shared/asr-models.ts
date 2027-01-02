/** Preparation choices are not readiness: the worker must advertise a real test. */
export const REMOTE_ASR_MODELS = [
  'CohereLabs/cohere-transcribe-03-2026', 'microsoft/VibeVoice-ASR',
  'CohereLabs/cohere-transcribe-2.0', 'CohereLabs/cohere-transcribe-2.0-nano',
  'qvac/TranscribePsy2-0.6B-ggufs', 'qvac/TranscribePsy2-250M-EU-sub-ggufs',
  'nvidia/parakeet-tdt-0.6b-v3', 'Qwen/Qwen3-ASR-0.6B', 'moondream/parakeet-ultra', 'Qwen/Qwen3-ASR-1.7B',
  'nvidia/nemotron-3.5-asr-streaming-0.6b', 'OpenMOSS-Team/MOSS-Transcribe-Diarize', 'Edge0/Audio8-ASR-Infinite'
] as const
export type RemoteAsrModel = (typeof REMOTE_ASR_MODELS)[number]

export function fileAsrLanguageError(model?: string, language?: string): string | undefined {
  const code = language?.toLowerCase().split(/[-_]/, 1)[0] ?? ''
  if (model === 'Edge0/Audio8-ASR-Infinite' && !['en', 'zh'].includes(code)) {
    return 'Audio8 supports explicit English or Chinese only. Select en or zh before uploading audio.'
  }
  if (model === 'CohereLabs/cohere-transcribe-03-2026' && !/^[a-z]{2,3}$/.test(language ?? '')) {
    return 'Cohere transcription requires an explicit language. Choose a language before uploading audio.'
  }
  return undefined
}

export const REMOTE_ASR_LABELS: Record<RemoteAsrModel, string> = {
  'CohereLabs/cohere-transcribe-03-2026': 'Cohere Transcribe',
  'CohereLabs/cohere-transcribe-2.0': 'Cohere Transcribe 2 · CUDA',
  'CohereLabs/cohere-transcribe-2.0-nano': 'Cohere Transcribe 2 Nano · CUDA',
  'qvac/TranscribePsy2-0.6B-ggufs': 'QVAC TranscribePsy2 0.6B · Q8 / CPU',
  'qvac/TranscribePsy2-250M-EU-sub-ggufs': 'QVAC TranscribePsy2 250M · 8 languages · Q8 / CPU',
  'microsoft/VibeVoice-ASR': 'VibeVoice ASR',
  'nvidia/parakeet-tdt-0.6b-v3': 'Parakeet TDT v3 · ONNX INT8 / CPU',
  'Qwen/Qwen3-ASR-0.6B': 'Qwen3-ASR 0.6B · ONNX INT8 / CPU',
  'moondream/parakeet-ultra': 'Parakeet Ultra · Photon / CUDA',
  'Qwen/Qwen3-ASR-1.7B': 'Qwen3-ASR 1.7B · Photon / CUDA',
  'nvidia/nemotron-3.5-asr-streaming-0.6b': 'Nemotron 3.5 ASR · NeMo-Speech.cpp / CUDA',
  'OpenMOSS-Team/MOSS-Transcribe-Diarize': 'MOSS Transcribe Diarize · SDPA / CUDA',
  'Edge0/Audio8-ASR-Infinite': 'Audio8 ASR Infinite · English / Chinese · CUDA'
}

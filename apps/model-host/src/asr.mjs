import { dirname, join } from 'path'
import { fileURLToPath } from 'url'
import { AUDIO8_MEMORY_PROFILE, runDiarization } from './diarize.mjs'
import { hostRoot } from './config.mjs'
import { ASR_MODELS, ONNX_ASR, PHOTON_ASR, NATIVE_ASR, MOSS_ASR, AUDIO8_ASR, COHERE_V2_ASR, QVAC_ASR } from './asr-catalog.mjs'
import { channelRequest, runSeparateChannels } from './asr-channels.mjs'
import { enrichAsrDiarization } from './asr-diarization.mjs'
import { ASR_WINDOW_MODE, runWindowedLane } from './asr-windows.mjs'

export { ASR_MODELS }

export function parseAsrOutput(stdout) {
  const result = JSON.parse(stdout)
  if (!ASR_MODELS.has(result.model) || typeof result.modelVersion !== 'string' ||
      typeof result.text !== 'string' || !Array.isArray(result.segments) ||
      !result.segments.every(s => Number.isFinite(s.start) && Number.isFinite(s.end) &&
        s.start >= 0 && s.end > s.start && typeof s.text === 'string' && typeof s.speaker === 'string')) {
    throw new Error('ASR worker returned an incomplete result')
  }
  return result
}

/** Same process budget, timeout, cancellation and output cap as diarization. */
export function runAsr(audio, options) {
  const channels = channelRequest(options)
  const enrich = COHERE_V2_ASR[options.model] ? enrichAsrDiarization : undefined
  if (options.segmentation === ASR_WINDOW_MODE) {
    const lane = (path, laneOptions) => runWindowedLane(path, laneOptions, runMonoAsr, options.detectSpeechForAsr)
    return runSeparateChannels(audio, { ...options, ...channels, windowedMono: channels.channelMode !== 'separate' },
      lane, undefined, enrich, runMonoAsr)
  }
  if (channels.channelMode === 'separate') {
    return runSeparateChannels(audio, { ...options, ...channels }, runMonoAsr, undefined, enrich)
  }
  if (!enrich) return runMonoAsr(audio, options)
  const started = Date.now()
  const timeoutMs = options.timeoutMs ?? 300000
  return Promise.resolve(runMonoAsr(audio, { ...options, timeoutMs })).then(async result => ({
    ...await enrich(audio, result, { ...options, timeoutMs: timeoutMs - (Date.now() - started) }),
    wallSeconds: (Date.now() - started) / 1000,
  }))
}

function runMonoAsr(audio, options) {
  if (!ASR_MODELS.has(options.model)) throw new Error('Unsupported ASR model')
  const onnx = ONNX_ASR[options.model]
  const photon = PHOTON_ASR[options.model]
  const native = NATIVE_ASR[options.model]
  const moss = MOSS_ASR[options.model]
  const cohereV2 = COHERE_V2_ASR[options.model]
  const qvac = QVAC_ASR[options.model]
  const audio8 = AUDIO8_ASR[options.model]
  if (audio8 && !['en', 'zh'].includes(String(options.language || '').toLowerCase().replace('_', '-').split('-')[0])) {
    throw new Error('Audio8 Infinite requires explicit English (en) or Chinese (zh); Spanish/auto unsupported')
  }
  const root = options.hostRoot || hostRoot()
  const worker = join(dirname(fileURLToPath(import.meta.url)), qvac ? 'qvac_asr_worker.py' : cohereV2 ? 'cohere_v2_asr_worker.py' : audio8 ? 'audio8_asr_worker.py' : moss ? 'moss_asr_worker.py' : native ? 'nemotron_asr_worker.py' : photon ? 'photon_asr_worker.py' : onnx ? 'parakeet_worker.py' : 'asr_worker.py')
  return runDiarization(audio, { ...options,
    memoryProfile: audio8 ? AUDIO8_MEMORY_PROFILE : undefined,
    workerArgs: path => [worker, '--audio', path, '--model', options.model,
      '--language', options.language || (cohereV2 ? 'auto' : 'es'), '--worker-dir', dirname(options.workerPath),
      ...(qvac ? ['--root', root] : []),
      ...(cohereV2 ? ['--model-dir', join(root, 'models', cohereV2.directory),
        '--site-dir', join(root, 'runtime', 'asr-cohere-v2', 'site')] : []),
      ...(audio8 ? ['--model-dir', join(root, 'models', audio8.directory), '--site-dir', join(root, 'runtime', 'asr-audio8', 'site')] : []),
      ...(moss ? ['--model-dir', join(root, 'models', moss.directory), '--site-dir', join(root, 'runtime', 'asr-moss', 'site')] : []),
      ...(native ? ['--model-dir', join(root, 'models', native.directory),
        '--runtime-dir', join(root, 'runtime', 'asr-nemotron')] : []),
      ...(onnx ? ['--model-dir', join(root, 'models', onnx.directory), '--provider', 'cpu',
        '--site-dir', join(root, 'runtime', 'asr-onnx', 'site')] : []),
      ...(photon ? ['--model-dir', join(root, 'models', photon.directory),
        '--site-dir', join(root, 'runtime', 'asr-photon', 'site')] : [])],
    parseOutput: parseAsrOutput })
}

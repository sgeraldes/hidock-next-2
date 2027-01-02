type Option = readonly [value: string | number, label: string]

function field<const Options extends readonly Option[]>(label: string, options: Options) {
  return { label, options }
}

const execution = {
  execution: field('Execution', [['remote', 'Remote only'], ['local', 'This computer only']]),
  whenBusy: field('When busy', [['wait', 'Wait'], ['stop', 'Stop task']]),
}
const generation = {
  modelSelection: field('Model selection', [['automatic', 'Automatic'], ['rules', 'Follow rules'], ['off', 'Off']]),
  preference: field('Task preference', [['balanced', 'Balanced'], ['latency', 'Faster response'], ['accuracy', 'Higher accuracy'], ['memory', 'Lower memory']]),
  reasoning: field('Reasoning if supported', [['low', 'Low'], ['medium', 'Medium'], ['high', 'High']]),
  contextTokens: field('Context limit', [[8192, '8K'], [16384, '16K'], [32768, '32K']]),
  outputTokens: field('Output limit', [[512, '512 tokens'], [2048, '2K tokens'], [4096, '4K tokens']]),
  variation: field('Response variation', [['deterministic', 'Deterministic'], ['creative', 'Creative']]),
  ...execution,
}

export const processingTaskFields = {
  voiceDetection: {
    detector: field('Detector', [['silero', 'Silero ONNX'], ['ten-vad', 'TEN VAD'], ['marblenet', 'MarbleNet'], ['webrtc', 'WebRTC']]),
    speechPolicy: field('Speech policy', [['protect-quiet', 'Protect quiet speech'], ['standard', 'Standard'], ['keep-all', 'Keep all audio']]),
    sensitivity: field('Sensitivity', [['adaptive', 'Adaptive'], ['high', 'High'], ['standard', 'Standard'], ['low', 'Low']]),
    minTotalSpeech: field('Minimum total speech', [[0, 'Keep all speech'], [2, '2 seconds'], [5, '5 seconds']]),
    minSpeechMs: field('Minimum speech per segment', [[0, 'Keep brief words'], [100, '100 ms'], [250, '250 ms']]),
    silenceMs: field('Silence before cut', [[250, '250 ms'], [500, '500 ms'], [1000, '1 second']]),
    paddingMs: field('Context padding', [[200, '200 ms'], [400, '400 ms'], [800, '800 ms']]),
    deviceMetadata: field('Device metadata', [['verify', 'Verify and reuse'], ['ignore', 'Ignore'], ['compare', 'Compare only']]),
    uncertainAudio: field('Uncertain audio', [['keep', 'Keep audio'], ['second-detector', 'Second detector']]),
    ...execution,
  },
  fileTranscription: {
    ranking: field('Ranking preference', [['latency', 'Lowest latency'], ['balanced', 'Balanced'], ['accuracy', 'Best accuracy'], ['cost', 'Lowest cost']]),
    language: field('Language', [['auto', 'Automatic'], ['es', 'Spanish'], ['en', 'English']]),
    channelPolicy: field('Channel policy', [['preserve', 'Preserve source tracks'], ['authorized', 'Authorized tracks only']]),
    wordTimestamps: field('Word timestamps', [['required', 'Required'], ['optional', 'Optional']]),
    alignment: field('Alignment', [['auto', 'Automatic'], ['parakeet-cpu', 'Parakeet CPU'], ['off', 'Off']]),
    vocabulary: field('Vocabulary', [['meeting-project', 'Meeting and project'], ['dictionary', 'Custom dictionary'], ['none', 'None']]),
    lowConfidence: field('Low confidence', [['review', 'Flag for review'], ['draft', 'Keep draft']]),
    segmentation: field('Segmentation', [['speech-windows', 'Speech windows'], ['whole', 'Full recording']]),
    retries: field('Retries', [['transient', 'Transient errors only'], ['manual', 'Manual only']]),
    ...execution,
  },
  speakerDiarization: {
    speakerHandling: field('Speaker handling', [['remote', 'Verified system track only'], ['all', 'Separate all speakers'], ['tracks', 'Skip extra diarization']]),
    overlap: field('Simultaneous speech', [['review', 'Review overlaps'], ['keep', 'Keep both tracks']]),
    expectedSpeakers: field('Expected speakers', [[1, '1'], [2, '2'], [3, '3'], [4, '4'], [5, '5+']]),
    voiceMatching: field('Voice matching', [['enrolled', 'Enrolled voices'], ['anonymous', 'Skip library matching']]),
    matchThreshold: field('Match threshold', [['conservative', 'Conservative'], ['balanced', 'Balanced'], ['review', 'Manual review']]),
    segmentation: field('Segmentation', [['auto', 'Automatic'], ['pyannote-3', 'Pyannote 3.0']]),
    microphoneRole: field('Microphone role', [['unverified', 'Unverified'], ['personal', 'Personal'], ['shared', 'Shared room']]),
    ...execution,
  },
  summary: {
    output: field('Output', [['meeting', 'Meeting brief'], ['executive', 'Executive summary'], ['detailed', 'Detailed notes']]),
    language: field('Language', [['source', 'Match source'], ['en', 'English'], ['es', 'Spanish']]),
    context: field('Context', [['transcript', 'Transcript only'], ['meeting', 'Meeting and transcript'], ['project', 'Approved project notes']]),
    citations: field('Citations', [['timestamps', 'Timestamps'], ['quotes', 'Quotes and time'], ['none', 'None']]),
    ...generation,
  },
  actions: {
    extract: field('Extract', [['both', 'Actions and decisions'], ['actions', 'Actions'], ['decisions', 'Decisions']]),
    owner: field('Owner', [['explicit', 'Explicit names only'], ['suggest', 'Suggest with evidence']]),
    minConfidence: field('Minimum confidence', [['high', 'High'], ['standard', 'Standard'], ['review', 'All for review']]),
    evidence: field('Evidence', [['quote-time', 'Quote and timestamp'], ['time', 'Timestamp']]),
    dueDates: field('Due dates', [['explicit', 'Explicit only'], ['suggest', 'Suggest for review']]),
    ...generation,
  },
  graph: {
    entities: field('Entities', [['people-projects', 'People and projects'], ['organizations', 'Organizations'], ['all', 'All supported']]),
    merge: field('Merge policy', [['review', 'Review uncertain matches'], ['exact', 'Exact matches only']]),
    relationships: field('Relationships', [['explicit', 'Explicit only'], ['inferred', 'Suggest inferences']]),
    evidence: field('Evidence', [['citations', 'Require citations'], ['quotes', 'Require exact quotes']]),
    scope: field('Scope', [['workspace', 'Current workspace'], ['project', 'Current project']]),
    ...generation,
  },
  timeline: {
    granularity: field('Granularity', [['topics', 'Topic changes'], [5, '5 minutes'], [15, '15 minutes']]),
    labels: field('Labels', [['topics-decisions', 'Topics and decisions'], ['topics', 'Topics only'], ['custom', 'Custom taxonomy']]),
    minSegmentSeconds: field('Minimum segment', [[30, '30 seconds'], [60, '1 minute'], [180, '3 minutes']]),
    refresh: field('Refresh', [['automatic', 'After transcription'], ['manual', 'On demand']]),
    ...generation,
  },
  search: {
    embeddingSpace: field('Embedding space', [['current', 'Current index'], ['preview', 'Preview separate index']]),
    retrieval: field('Retrieval', [['hybrid', 'Hybrid'], ['semantic', 'Semantic'], ['keyword', 'Keyword']]),
    results: field('Results', [[10, '10'], [20, '20'], [50, '50']]),
    reranking: field('Reranking', [['automatic', 'Automatic'], ['off', 'Off']]),
    refresh: field('Index refresh', [['incremental', 'Incremental'], ['manual', 'Manual']]),
    migration: field('Migration', [['keep', 'Keep current index'], ['isolated', 'Build isolated copy']]),
    ...execution,
  },
  liveAudio: {
    streamingEngine: field('Streaming engine', [['nemotron', 'Nemotron'], ['rules', 'Follow compatible rules']]),
    endOfTurn: field('End of turn', [['adaptive', 'Adaptive'], ['fast', 'Fast'], ['pause', 'Wait for pauses']]),
    preRollMs: field('Pre-roll', [[500, '500 ms'], [1000, '1 second'], [2000, '2 seconds']]),
    reconnectBufferMs: field('Reconnect buffer', [[10000, '10 seconds'], [30000, '30 seconds'], [60000, '60 seconds']]),
    partialText: field('Partial text', [['provisional', 'Show provisional'], ['final', 'Final only']]),
    recovery: field('Recovery', [['file', 'Suggest file recovery'], ['flag', 'Flag gaps']]),
    latency: field('Latency policy', [['balanced', 'Balanced'], ['partial', 'Fastest partial'], ['stable', 'Stable phrases']]),
    ...execution,
  },
} as const

type Fields = typeof processingTaskFields
export type ProcessingTaskId = keyof Fields
type Value<F> = F extends { options: readonly (readonly [infer V, string])[] } ? V : never
export type ProcessingTaskSelection<K extends ProcessingTaskId> = {
  [F in keyof Fields[K]]?: Value<Fields[K][F]> | null
}
export type ProcessingTaskSelections = { [K in ProcessingTaskId]?: ProcessingTaskSelection<K> }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

export function readProcessingTaskSettings<K extends ProcessingTaskId>(
  settings: unknown,
  task: K,
): ProcessingTaskSelection<K> {
  const source = isRecord(settings) ? settings[task] : undefined
  if (!isRecord(source)) return {}
  const fields: Record<string, { options: readonly Option[] }> = processingTaskFields[task]
  return Object.fromEntries(Object.entries(fields).flatMap(([key, field]) => {
    const value = source[key]
    return value === null || field.options.some(([option]) => option === value) ? [[key, value]] : []
  })) as ProcessingTaskSelection<K>
}

export function normalizeProcessingTaskSettings(settings: unknown): ProcessingTaskSelections {
  const tasks = Object.keys(processingTaskFields) as ProcessingTaskId[]
  return Object.fromEntries(tasks.flatMap(task => {
    const selection = readProcessingTaskSettings(settings, task)
    return Object.keys(selection).length ? [[task, selection]] : []
  }))
}

/** Include only applied overrides so older checkpoints remain reusable. */
export function managedGenerationOptionIdentity(settings: unknown, task: 'summary' | 'actions' | 'graph' | 'timeline'): string[] {
  const { outputTokens, variation } = readProcessingTaskSettings(settings, task)
  return [
    ...(outputTokens == null ? [] : [`output-tokens=${outputTokens}`]),
    ...(variation == null ? [] : [`variation=${variation}`]),
  ]
}

/** The task override applies before the default. An explicit local-only policy never opens a network stream. */
export function explicitFileProviderError(
  provider: string, destination?: string | null
): string | undefined {
  if (destination === 'local' && provider !== 'local-asr' && provider !== 'vibevoice') {
    return 'This computer only. Choose a local engine or change File transcription in Processing.'
  }
  if (destination === 'remote' && provider !== 'remote-worker') {
    return 'Remote only. Choose the paired worker or change File transcription in Processing.'
  }
  return undefined
}

export function liveDefaultProvider(config: {
  liveTranscriptionProvider?: 'gemini-live' | 'remote-nemotron' | 'local-nemotron'
  processingDestination?: 'prefer-remote' | 'remote' | 'local' | null
}, settings: unknown) {
  const task = readProcessingTaskSettings(settings, 'liveAudio')
  if (task.execution === 'local') return 'local-nemotron'
  if (task.execution === 'remote') return 'remote-nemotron'
  if (config.processingDestination === 'local') return 'local-nemotron'
  if (task.streamingEngine === 'nemotron' || config.processingDestination === 'remote' || config.processingDestination === 'prefer-remote') return 'remote-nemotron'
  return config.liveTranscriptionProvider ?? 'gemini-live'
}

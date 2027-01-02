/**
 * When Gemini cannot write a summary (no credit, quota, overload), another
 * enabled brain writes it: Claude Code, Codex or a local model (28-oct-2026,
 * Google's 402 "prepayment credits are depleted" left ten recordings with no
 * summary while Claude Code was enabled and logged in).
 *
 * @vitest-environment node
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { tmpdir } from 'os'
import { join } from 'path'

vi.mock('electron', () => ({
  app: { getPath: () => tmpdir(), getVersion: () => '0.0.0' },
  BrowserWindow: { getAllWindows: vi.fn(() => []) },
  ipcMain: { handle: vi.fn() }
}))

const mockConfig: any = {
  transcription: { provider: 'gemini', geminiModel: 'gemini-2.0-flash', valueClassificationEnabled: false },
  chat: { geminiModel: 'gemini-3.8-flash' },
  brains: { taskRouting: {} }
}
vi.mock('../config', () => ({ getConfig: vi.fn(() => mockConfig) }))

const mockGenerateContent = vi.fn()
vi.mock('@google/generative-ai', () => {
  class MockGoogleGenerativeAI {
    getGenerativeModel() {
      return { generateContent: (...args: any[]) => mockGenerateContent(...args) }
    }
  }
  return { GoogleGenerativeAI: MockGoogleGenerativeAI }
})

vi.mock('@hidock/transcription', () => {
  // eslint-disable-next-line require-yield
  const gen = async function* () {
    throw new Error('unused in this suite')
  }
  function GeminiEngine() {
    return { isAvailable: async () => true, isStreaming: false, isLocal: false, transcribe: gen }
  }
  class TranscriptionCancelledError extends Error {}
  return { GeminiEngine, TranscriptionCancelledError }
})

const { mockChatUntil, mockCanServe, geminiKey, mockManagedCapability, mockManagedChat, mockVerifiedOffers } = vi.hoisted(() => ({
  mockChatUntil: vi.fn(),
  mockCanServe: vi.fn(),
  mockManagedCapability: vi.fn(),
  mockVerifiedOffers: vi.fn(),
  mockManagedChat: vi.fn(),
  geminiKey: { value: 'test-api-key' } // pragma: allowlist secret
}))
vi.mock('../brains', () => ({
  getBrainRegistry: () => ({ get: () => ({ generate: vi.fn(), chat: mockManagedChat }) }),
  getBrainRouter: () => ({ chatUntil: mockChatUntil, canServe: mockCanServe }),
  resolveGeminiApiKey: () => geminiKey.value
}))

vi.mock('../brains/model-host-generate-brain', async importOriginal => ({
  ...await importOriginal<typeof import('../brains/model-host-generate-brain')>(),
  readRemoteGenerationCapability: mockManagedCapability,
  readVerifiedGenerationProfiles: mockVerifiedOffers,
}))

vi.mock('../vector-store', () => ({ getVectorStore: vi.fn(() => null) }))
vi.mock('../meeting-wiki', () => ({ exportMeetingWiki: vi.fn(() => null) }))
vi.mock('@hidock/ai-providers', () => ({ complete: vi.fn(), embed: vi.fn() }))
vi.mock('../knowledge-graph-service', () => ({ removeRecordingFromGraph: vi.fn() }))
vi.mock('../timeline-analysis', async importOriginal => ({
  ...await importOriginal<typeof import('../timeline-analysis')>(),
  analyzeTimeline: vi.fn()
}))
vi.mock('../org-reconciler', () => ({ applyTranscriptEntities: vi.fn() }))
vi.mock('../self-identification', () => ({ runSelfIdentificationForRecording: vi.fn() }))
vi.mock('../speaker-inference', () => ({ runSpeakerInference: vi.fn() }))
vi.mock('../embeddings', () => ({ getEmbeddingsService: vi.fn() }))

let dbCounter = 0
vi.mock('../file-storage', () => ({
  getDatabasePath: vi.fn(() => join(tmpdir(), `hidock-summary-fallback-${Date.now()}-${++dbCounter}.sqlite`))
}))

import { initializeDatabase, run as dbRun, queryOne as dbQueryOne } from '../database'
import { reanalyzeFailedTranscripts, retrySummary, textLanguage } from '../transcription'
import { MANAGED_CHAT_RESERVE, managedMeetingMessageBytes } from '../managed-meeting-context'
import { ModelHostGenerationError } from '../brains/model-host-generate-brain'
import { _resetBrainCooldownsForTests, brainCooldown } from '../brains/brain-cooldown'

const BY_BRAIN = JSON.stringify({
  summary: 'Resumen escrito por Claude.',
  action_items: [],
  topics: [],
  key_points: [],
  title_suggestion: 'Reunión de entrega',
  question_suggestions: [],
  language: 'es'
})
const DEPLETED = Object.assign(new Error('[GoogleGenerativeAI Error]: Error fetching from https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent: [402 Payment Required] Your prepayment credits are depleted.'), { status: 402 })

/** The router answers with `answer` from `brainId`, through the caller's own accept test. */
function brainAnswers(answer: string, brainId = 'claude-code') {
  mockChatUntil.mockImplementation(async (_task: string, _messages: unknown, _opts: unknown, { accept }: { accept: (a: string) => boolean }) =>
    accept(answer) ? { brainId, answer } : null)
}

const SPANISH_MEETING = 'Bueno, buenas tardes, ¿cómo están? Hoy vamos a revisar los artefactos de la práctica y el estado de las certificaciones. ' +
  'Entonces lo que hay que hacer es centralizar el seguimiento en Jira, porque así también vemos qué está maduro y qué no.'

function seed(recordingId: string, fullText = SPANISH_MEETING): void {
  dbRun('INSERT INTO recordings (id, filename, date_recorded) VALUES (?, ?, ?)', [recordingId, `${recordingId}.hda`, '2026-10-27'])
  dbRun(`INSERT INTO transcripts (id, recording_id, full_text, summary, title_suggestion) VALUES (?, ?, ?, NULL, NULL)`,
    [`t-${recordingId}`, recordingId, fullText])
}
const summaryOf = (id: string) => dbQueryOne<{ summary: string | null }>('SELECT summary FROM transcripts WHERE recording_id = ?', [id])?.summary ?? null
const summaryRunOf = (id: string, stage = 'summary') =>
  dbQueryOne<{ provider: string; tool: string; model: string; execution: string; status: string }>(
    'SELECT provider, tool, model, execution, status FROM processing_runs WHERE recording_id = ? AND stage = ? ORDER BY started_at DESC LIMIT 1',
    [id, stage]
  )

beforeEach(async () => {
  vi.clearAllMocks()
  _resetBrainCooldownsForTests()
  mockConfig.transcription.modelHostToken = undefined
  mockManagedCapability.mockReset()
  mockVerifiedOffers.mockReset()
  mockManagedChat.mockReset()
  delete mockConfig.generationProfiles
  delete mockConfig.processingTasks
  geminiKey.value = 'test-api-key' // pragma: allowlist secret
  mockConfig.brains = { taskRouting: {} }
  mockConfig.chat.geminiModel = 'gemini-3.8-flash'
  mockCanServe.mockImplementation(async (id: string) => id === 'claude-code')
  mockChatUntil.mockResolvedValue(null)
  await initializeDatabase()
})

describe('Gemini summary request compatibility', () => {
  it.each([
    [undefined, { thinkingConfig: { thinkingLevel: 'LOW' } }],
    ['models/gemini-3.8-flash', { thinkingConfig: { thinkingLevel: 'LOW' } }],
    ['gemini-3.5-flash-lite', {}],
    ['gemini-2.5-flash-lite', { thinkingConfig: { thinkingBudget: 0 } }]
  ])('uses the supported thinking options for %s', async (modelId, thinkingOptions) => {
    seed('gemini-summary')
    mockConfig.chat.geminiModel = modelId
    const summary = 'Resumen de la reunión guardado.'
    mockGenerateContent.mockResolvedValueOnce({ response: { text: () => JSON.stringify({ summary }) } })

    expect(await retrySummary('gemini-summary')).toBe(true)
    expect(mockGenerateContent).toHaveBeenCalledTimes(1)
    expect(mockGenerateContent.mock.calls[0][0].generationConfig).toEqual({
      maxOutputTokens: 8192,
      ...thinkingOptions
    })
    expect(summaryOf('gemini-summary')).toBe(summary)
    expect(summaryRunOf('gemini-summary')).toMatchObject({ provider: 'gemini', status: 'completed' })
  })
})

describe('long managed summaries', () => {
  const beginning = 'MARCADOR_INICIO'
  const middle = 'MARCADOR_MEDIO'
  const ending = 'MARCADOR_FINAL'
  const filler = 'El equipo acordó revisar el plan y preparar la siguiente entrega con el área de soporte. '
  const source = beginning + ' ' + filler.repeat(275) + middle + ' ' + filler.repeat(275) + ending
  const cap = { model: 'fixture-qwen', modelVersion: 'fixture-v1', maxContextTokens: 8192, maxOutputTokens: 2048 }

  function configure(version = cap.modelVersion) {
    mockManagedCapability.mockResolvedValue({ ...cap, modelVersion: version })
    mockConfig.transcription.modelHostUrl = 'https://fixture.invalid'
    mockConfig.transcription.modelHostToken = 'fixture-pairing-value'
    mockConfig.brains = { taskRouting: { summary: 'model-host-generate' },
      enabled: { 'model-host-generate': true }, modelHostGeneration: { modelVersion: version } }
    mockCanServe.mockImplementation(async id => id === 'model-host-generate')
  }

  function answerFor(text: string, overrides: Record<string, unknown> = {}) {
    const markers = [beginning, middle, ending].filter(marker => text.includes(marker))
    const quote = text.trimEnd().slice(-70)
    return JSON.stringify({
      summary: 'Se documentó el plan de entrega. ' + markers.join(' '),
      title_suggestion: 'Plan de la entrega', language: 'es',
      fragment_complete: true, fragment_end_quote: quote,
      topics: ['Entrega'], action_items: ['Revisar'], key_points: ['Plan'], question_suggestions: ['¿Qué se revisará?'],
      ...overrides
    })
  }

  function response(getResponse: (text: string) => { body: string; provider?: string }) {
    const sent: string[] = []
    mockChatUntil.mockImplementation(async (_task, messages, opts, { accept }) => {
      const text = /<transcript-data>\n([\s\S]*?)\n<\/transcript-data>/.exec(messages[0].content)?.[1]
      if (!text) throw new Error('Fragment source missing')
      expect(opts.maxTokens).toBe(768)
      expect(opts.model).toBe('fixture-qwen')
      sent.push(text)
      const { body, provider = 'model-host-generate' } = getResponse(text)
      return accept(body) ? { answer: body, brainId: provider } : null
    })
    return sent
  }

  const checkpointCount = (recordingId: string) => dbQueryOne<{ count: number }>(
    "SELECT COUNT(*) AS count FROM stage_checkpoints WHERE recording_id = ? AND stage = 'summary-fragment'",
    [recordingId]
  )?.count

  it('feeds every contiguous fragment and publishes its ordered summary once', async () => {
    configure()
    seed('managed-long', source)
    const sent = response(text => ({ body: answerFor(text) }))

    expect(await retrySummary('managed-long')).toBe(true)
    expect(sent.join('')).toBe(source)
    expect(sent.length).toBeGreaterThan(3)
    expect(sent.length).toBeLessThanOrEqual(32)
    const summary = summaryOf('managed-long') ?? ''
    expect(summary.split('\n\n')).toHaveLength(sent.length)
    expect(summary).toMatch(/MARCADOR_INICIO[\s\S]*MARCADOR_MEDIO[\s\S]*MARCADOR_FINAL/)
    expect(checkpointCount('managed-long')).toBe(sent.length)
    expect(mockGenerateContent).not.toHaveBeenCalled()
    expect(await retrySummary('managed-long')).toBe(false)
    expect(mockChatUntil).toHaveBeenCalledTimes(sent.length)
  })

  it('covers all source text at 4096 context with oversized calendar and project metadata', async () => {
    configure()
    mockManagedCapability.mockResolvedValue({ ...cap, maxContextTokens: 4096 })
    const fullText = 'Proyecto Entrega Claro. ' + beginning + filler.repeat(140) + middle + filler.repeat(140) + ending
    seed('managed-large-metadata', fullText)
    dbRun("UPDATE recordings SET date_recorded = '2026-10-27T10:00:00Z', duration_seconds = 1800")
    for (let i = 0; i < 6; i++) {
      dbRun('INSERT INTO meetings (id, subject, start_time, end_time, description, attendees) VALUES (?, ?, ?, ?, ?, ?)', [
        'calendar-' + i, 'Excluded subject ' + i + (' title'.repeat(35)), '2026-10-27T10:00:00Z',
        '2026-10-27T10:30:00Z', 'PRIVATE_SYNTHETIC_DESCRIPTION '.repeat(120), 'PRIVATE_SYNTHETIC_ATTENDEE '.repeat(40),
      ])
    }
    dbRun('INSERT INTO projects (id, name) VALUES (?, ?)', ['relevant-project', 'Proyecto Entrega Claro'])
    for (let i = 0; i < 49; i++) {
      dbRun('INSERT INTO projects (id, name) VALUES (?, ?)', ['unrelated-project-' + i,
        'UNRELATED_SYNTHETIC_PROJECT_' + i + ' detail'.repeat(50)])
    }
    const sent: string[] = []
    mockChatUntil.mockImplementation(async (_task, messages, opts, { accept }) => {
      const prompt = String(messages[0].content)
      const text = /<transcript-data>\n([\s\S]*?)\n<\/transcript-data>/.exec(prompt)?.[1]
      expect(text).toBeTruthy()
      if (!text) return null
      expect(prompt).toContain('Known project names: ["Proyecto Entrega Claro"]')
      expect(prompt).not.toMatch(/calendar-|PRIVATE_SYNTHETIC|UNRELATED_SYNTHETIC_PROJECT/)
      const system = opts.systemPrompt ? managedMeetingMessageBytes(opts.systemPrompt) : 0
      expect(managedMeetingMessageBytes(prompt) + system + opts.maxTokens + MANAGED_CHAT_RESERVE).toBeLessThanOrEqual(4096)
      sent.push(text)
      const answer = answerFor(text, {
        selected_meeting_id: 'calendar-0', meeting_confidence: 1,
        project: { name: 'UNRELATED_HALLUCINATED_PROJECT', is_new: true },
      })
      return accept(answer) ? { answer, brainId: 'model-host-generate' } : null
    })

    expect(await retrySummary('managed-large-metadata', true)).toBe(true)
    expect(sent.join('')).toBe(fullText)
    expect(sent.length).toBeGreaterThan(1)
    expect(summaryOf('managed-large-metadata')).toMatch(/MARCADOR_INICIO[\s\S]*MARCADOR_MEDIO[\s\S]*MARCADOR_FINAL/)
    expect(dbQueryOne('SELECT meeting_id FROM recordings WHERE id = ?', ['managed-large-metadata'])).toEqual({ meeting_id: null })
    expect(dbQueryOne('SELECT COUNT(*) AS count FROM recording_meeting_candidates WHERE recording_id = ?',
      ['managed-large-metadata'])).toEqual({ count: 6 })
    expect(mockGenerateContent).not.toHaveBeenCalled()
  })

  it('reports an unavailable paired route only for a source still awaiting summary', async () => {
    configure()
    seed('managed-unavailable')
    seed('managed-already-saved')
    dbRun("UPDATE transcripts SET summary = 'Already saved', title_suggestion = 'Existing title' WHERE recording_id = ?",
      ['managed-already-saved'])
    mockCanServe.mockResolvedValue(false)
    await expect(retrySummary('managed-unavailable', true)).rejects.toThrow('no available Paired Model Host route')
    expect(await retrySummary('managed-already-saved', true)).toBe(false)
    expect(mockChatUntil).not.toHaveBeenCalled()
    expect(mockGenerateContent).not.toHaveBeenCalled()
  })

  it('reports a safe planning error for truly insufficient context and makes no model requests', async () => {
    configure()
    mockManagedCapability.mockResolvedValue({ ...cap, maxContextTokens: 1024 })
    seed('managed-insufficient', source)
    await expect(retrySummary('managed-insufficient', true)).rejects.toThrow('Managed meeting context is insufficient')
    expect(summaryOf('managed-insufficient')).toBeNull()
    expect(mockChatUntil).not.toHaveBeenCalled()
    expect(mockGenerateContent).not.toHaveBeenCalled()
  })

  it('accepts fenced JSON with a substantive summary and omits model-echoed source text', async () => {
    configure()
    seed('managed-normalized', source)
    const sent = response(text => ({ body: '\x60\x60\x60json\n' + JSON.stringify({
      summary: JSON.parse(answerFor(text)).summary,
    }) + '\n\x60\x60\x60' }))
    expect(await retrySummary('managed-normalized', true)).toBe(true)
    expect(sent.join('')).toBe(source)
    expect(summaryOf('managed-normalized')).toMatch(/MARCADOR_INICIO[\s\S]*MARCADOR_MEDIO[\s\S]*MARCADOR_FINAL/)
  })

  it.each([
    ['invalid JSON', '{ malformed'],
    ['empty or insufficient summary', '{"summary":"Sí."}'],
    ['invalid analysis fields', '{"summary":"Se documentó el plan de entrega completo.","topics":"incorrect"}'],
    ['language mismatch', '{"summary":"The team said that they will do this work for the project and share it."}'],
    ['explicitly incomplete', '{"summary":"Se documentó el plan de entrega completo.","fragment_complete":false}'],
  ])('reports %s without returning any answer content', async (reason, body) => {
    configure()
    seed('managed-rejected-reply', source)
    response(() => ({ body }))
    await expect(retrySummary('managed-rejected-reply', true)).rejects.toThrow(
      'was rejected (' + reason + ').',
    )
    expect(summaryOf('managed-rejected-reply')).toBeNull()
    expect(checkpointCount('managed-rejected-reply')).toBe(0)
  })

  it.each([
    ['truncated-json', 'host output/truncated-json'],
    [undefined, 'host HTTP 502 (no failure detail)'],
  ] as const)('reports the host failure %s on the exact fragment and preserves checkpoints', async (code, reason) => {
    configure()
    seed('managed-host-502', source)
    let calls = 0
    const sent = response(text => {
      calls++
      if (calls === 2 || calls === 3) throw new ModelHostGenerationError(code)
      return { body: answerFor(text) }
    })
    await expect(retrySummary('managed-host-502', true)).rejects.toThrow(
      'was rejected (' + reason + ').',
    )
    expect(sent).toHaveLength(3)
    expect(sent[2]).toBe(sent[1])
    expect(checkpointCount('managed-host-502')).toBe(1)
    expect(summaryOf('managed-host-502')).toBeNull()
    expect(mockGenerateContent).not.toHaveBeenCalled()

    const resumed = response(text => ({ body: answerFor(text) }))
    expect(await retrySummary('managed-host-502', true)).toBe(true)
    expect([sent[0], ...resumed].join('')).toBe(source)
    expect(await retrySummary('managed-host-502', true)).toBe(false)
  })

  it('recovers a rejected managed fragment once without losing its source coverage', async () => {
    configure()
    seed('managed-compact', source)
    let calls = 0
    const sent = response(text => {
      if (++calls === 2) throw new ModelHostGenerationError()
      return { body: answerFor(text) }
    })
    expect(await retrySummary('managed-compact', true)).toBe(true)
    expect(sent[2]).toBe(sent[1])
    expect([sent[0], ...sent.slice(2)].join('')).toBe(source)
    expect(checkpointCount('managed-compact')).toBe(sent.length - 1)
  })

  it('keeps the output pending on a failed fragment and reuses only the same source and bound model', async () => {
    configure()
    seed('managed-resume', source)
    let calls = 0
    const failed = response(text => ({ body: answerFor(text, ++calls === 2 ? { fragment_complete: false } : {}) }))
    expect(await retrySummary('managed-resume')).toBe(false)
    expect(failed).toHaveLength(2)
    expect(checkpointCount('managed-resume')).toBe(1)
    expect(summaryOf('managed-resume')).toBeNull()

    const retried = response(text => ({ body: answerFor(text) }))
    expect(await retrySummary('managed-resume')).toBe(true)
    expect([failed[0], ...retried].join('')).toBe(source)
    expect(retried).not.toContain(failed[0])

    dbRun("UPDATE transcripts SET summary = NULL WHERE recording_id = 'managed-resume'")
    configure('fixture-v2')
    const rebound = response(text => ({ body: answerFor(text) }))
    expect(await retrySummary('managed-resume')).toBe(true)
    expect(rebound.join('')).toBe(source)
    expect(rebound.length).toBe(retried.length + 1)
    expect(summaryRunOf('managed-resume')).toMatchObject({ model: 'fixture-v2', execution: 'provider-managed' })
  })

  it.each(['stale transcript', 'changed binding', 'fallback provider', 'empty fragment'])(
    'discards the complete result on a %s', async fault => {
      configure()
      seed('managed-refused', source)
      const sent = response(text => {
        if (fault === 'stale transcript') {
          dbRun("UPDATE transcripts SET full_text = 'Replacement source' WHERE recording_id = 'managed-refused'")
        }
        if (fault === 'changed binding') configure('different-version')
        return {
          body: answerFor(text, fault === 'empty fragment' ? { summary: 'Sí.' } : {}),
          provider: fault === 'fallback provider' ? 'codex' : undefined
        }
      })
      expect(await retrySummary('managed-refused')).toBe(false)
      expect(summaryOf('managed-refused')).toBeNull()
      expect(sent).toHaveLength(1)
      expect(mockGenerateContent).not.toHaveBeenCalled()
    }
  )
})

describe('summary falls back to another brain when Gemini fails', () => {
  it('writes an English executive brief with only source-verified timed citations', async () => {
    seed('summary-options')
    const quote = 'hay que hacer es centralizar el seguimiento en Jira'
    expect(SPANISH_MEETING).toContain(quote)
    dbRun('UPDATE transcripts SET speakers = ? WHERE recording_id = ?', [
      JSON.stringify([{ text: quote, start: 23, end: 30 }, { text: 'another exact quote with no timing' }]), 'summary-options',
    ])
    mockConfig.processingTasks = { summary: { output: 'executive', language: 'en', context: 'transcript', citations: 'quotes' } }
    mockConfig.brains = { taskRouting: { summary: 'codex' } }
    brainAnswers(JSON.stringify({
      summary: 'The team agreed that they will track the work in Jira and the project is ready.',
      title_suggestion: 'Team Agreed to Use Jira',
      language: 'en', summary_evidence: [quote, 'another exact quote with no timing', 'made up evidence'],
    }), 'codex')

    expect(await retrySummary('summary-options', true)).toBe(true)
    const [[, messages, options]] = mockChatUntil.mock.calls
    expect(messages[0].content).toContain('executive summary')
    expect(messages[0].content).not.toContain('Available meetings:')
    expect(options.systemPrompt).toContain('in English')
    expect(summaryOf('summary-options')).toContain('[00:23] “' + quote + '”')
    expect(summaryOf('summary-options')).not.toContain('no timing')
    expect(summaryOf('summary-options')).not.toContain('made up evidence')
    expect(dbQueryOne('SELECT language FROM transcripts WHERE recording_id = ?', ['summary-options']))
      .toEqual({ language: 'es' })
    expect(mockGenerateContent).not.toHaveBeenCalled()
  })

  it('writes the summary with Claude Code when Gemini has no credit, and names it on the run', async () => {
    seed('depleted')
    mockGenerateContent.mockRejectedValue(DEPLETED)
    brainAnswers('```json\n' + BY_BRAIN + '\n```')

    expect(await reanalyzeFailedTranscripts(5)).toBe(1)

    expect(summaryOf('depleted')).toBe('Resumen escrito por Claude.')
    expect(summaryRunOf('depleted')).toMatchObject({ provider: 'claude-code', tool: 'brain-summary', status: 'completed' })
    // Gemini is left out of the router chain: its own path already failed.
    expect(mockChatUntil.mock.calls[0][0]).toBe('summary')
    // Local models are left out too unless chosen: a small default model cuts
    // the transcript to its context and loads the display GPU.
    expect(mockChatUntil.mock.calls[0][3].exclude).toEqual(['gemini-api', 'ollama', 'openai-compatible', 'model-host-generate'])
  })

  it('lets a local model write summaries when Settings routes them there', async () => {
    seed('local')
    mockConfig.brains = { taskRouting: { summary: 'ollama' } }
    brainAnswers(BY_BRAIN, 'ollama')

    expect(await reanalyzeFailedTranscripts(5)).toBe(1)

    expect(mockChatUntil.mock.calls[0][3].exclude).toEqual(['gemini-api', 'openai-compatible', 'model-host-generate'])
    expect(summaryRunOf('local')).toMatchObject({ provider: 'ollama', execution: 'local' })
  })

  it('keeps the Gemini failure when no brain gives a summary that parses', async () => {
    seed('nobody')
    mockGenerateContent.mockRejectedValue(DEPLETED)
    brainAnswers('Lo siento, no puedo ayudar con eso.')

    await reanalyzeFailedTranscripts(5)

    expect(summaryOf('nobody')).toBeNull()
    expect(summaryRunOf('nobody')).toMatchObject({ provider: 'gemini', status: 'failed' })
  })

  it('asks the routed brain first and never calls Gemini when it answers', async () => {
    seed('routed')
    mockConfig.brains = { taskRouting: { summary: 'codex' } }
    brainAnswers(BY_BRAIN, 'codex')

    expect(await reanalyzeFailedTranscripts(5)).toBe(1)

    expect(mockGenerateContent).not.toHaveBeenCalled()
    expect(summaryRunOf('routed')).toMatchObject({ provider: 'codex' })
  })

  it.each(['task', 'default'])('records managed execution while the %s summary runs and after it completes', async (route) => {
    seed('managed-provenance')
    mockConfig.brains = {
      ...(route === 'task' ? { taskRouting: { summary: 'model-host-generate' } } : { defaultBrain: 'model-host-generate' }),
      modelHostGeneration: { modelVersion: 'fixture-model-v1' }
    }
    mockCanServe.mockImplementation(async id => id === 'model-host-generate')
    const expected = {
      provider: 'model-host-generate', model: 'fixture-model-v1', execution: 'provider-managed', tool: 'brain-summary'
    }
    let inFlight: ReturnType<typeof summaryRunOf> = undefined
    mockChatUntil.mockImplementationOnce(async (_task, _messages, _opts, { accept }) => {
      inFlight = summaryRunOf('managed-provenance')
      return accept(BY_BRAIN) ? { brainId: 'model-host-generate', answer: BY_BRAIN } : null
    })
    expect(await retrySummary('managed-provenance')).toBe(true)
    expect(inFlight).toMatchObject({ ...expected, status: 'running' })
    expect(summaryRunOf('managed-provenance')).toMatchObject({ ...expected, status: 'completed' })
    expect(summaryRunOf('managed-provenance', 'title')).toMatchObject({ ...expected, status: 'completed' })
    expect(mockGenerateContent).not.toHaveBeenCalled()
  })

  it('records cloud execution when a chosen local brain falls through to Gemini', async () => {
    seed('local-falls-to-gemini')
    mockConfig.brains = { taskRouting: { summary: 'ollama' } }
    mockGenerateContent.mockImplementationOnce(async () => {
      expect(summaryRunOf('local-falls-to-gemini')).toMatchObject({
        provider: 'ollama', execution: 'local', status: 'running'
      })
      return { response: { text: () => BY_BRAIN } }
    })

    expect(await retrySummary('local-falls-to-gemini')).toBe(true)
    expect(summaryRunOf('local-falls-to-gemini')).toMatchObject({
      provider: 'gemini', model: 'gemini-3.8-flash', execution: 'cloud', tool: 'gemini-analysis', status: 'completed'
    })
    expect(summaryRunOf('local-falls-to-gemini', 'title')).toMatchObject({ provider: 'gemini', execution: 'cloud' })
  })

  it.each(['task', 'default'])('does not send the summary to Gemini when the managed %s route rejects its answer', async (route) => {
    seed('managed-rejected')
    mockConfig.brains = route === 'task'
      ? { taskRouting: { summary: 'model-host-generate' } }
      : { taskRouting: {}, defaultBrain: 'model-host-generate' }
    mockCanServe.mockImplementation(async id => id === 'model-host-generate')
    brainAnswers('Not a summary', 'model-host-generate')

    expect(await retrySummary('managed-rejected')).toBe(false)

    expect(mockChatUntil).toHaveBeenCalledOnce()
    expect(mockChatUntil.mock.calls[0][3].exclude).not.toContain('model-host-generate')
    expect(mockGenerateContent).not.toHaveBeenCalled()
    expect(summaryOf('managed-rejected')).toBeNull()
    expect(summaryRunOf('managed-rejected')).toMatchObject({
      provider: 'model-host-generate', execution: 'provider-managed', status: 'failed'
    })
  })

  it('heals summaries with no Gemini key at all when another brain is ready', async () => {
    seed('no-key')
    geminiKey.value = ''
    brainAnswers(BY_BRAIN)

    expect(await reanalyzeFailedTranscripts(5)).toBe(1)

    expect(summaryOf('no-key')).toBe('Resumen escrito por Claude.')
  })

  it('does nothing without a Gemini key when no other brain is ready', async () => {
    seed('none-ready')
    geminiKey.value = ''
    mockCanServe.mockResolvedValue(false)

    expect(await reanalyzeFailedTranscripts(5)).toBe(0)

    expect(mockChatUntil).not.toHaveBeenCalled()
  })

  it('does not count an unrouted local model as ready, so the heal does not loop (review of #191)', async () => {
    seed('only-ollama')
    geminiKey.value = ''
    mockCanServe.mockImplementation(async (id: string) => id === 'ollama')

    expect(await reanalyzeFailedTranscripts(5)).toBe(0)

    expect(mockCanServe).not.toHaveBeenCalledWith('ollama', 'chat')
    expect(summaryOf('only-ollama')).toBeNull()
  })

  it('never saves the no-brain placeholder as a healed summary (review of #191)', async () => {
    seed('placeholder')
    geminiKey.value = ''
    mockChatUntil.mockResolvedValue(null)

    expect(await reanalyzeFailedTranscripts(5)).toBe(0)

    expect(summaryOf('placeholder')).toBeNull()
  })

  it('turns away a summary written in another language than the meeting (28-oct-2026)', async () => {
    seed('wrong-language')
    mockGenerateContent.mockRejectedValue(DEPLETED)
    brainAnswers(JSON.stringify({
      summary: 'The meeting shifted from discussing proposed reusable artifacts to tracking the existing ones, and the team agreed to centralize this in Jira.',
      title_suggestion: 'Artifact Tracking and Certification Commitments',
      language: 'en'
    }), 'codex')

    await reanalyzeFailedTranscripts(5)

    expect(summaryOf('wrong-language')).toBeNull()
    // The brain is told the language up front.
    expect(mockChatUntil.mock.calls[0][2].systemPrompt).toMatch(/in Spanish/)
  })
})

describe('textLanguage', () => {
  it('reads Spanish and English from their commonest words, and abstains on too little text', () => {
    expect(textLanguage(SPANISH_MEETING)).toBe('es')
    expect(textLanguage('The meeting shifted from discussing the artifacts to tracking the ones that we have, and the team agreed on it.')).toBe('en')
    expect(textLanguage('Jira, AWS, OK')).toBeNull()
  })
})

function failedRun(recordingId: string, hoursAgo: number, n: number, status = 'failed', message = '500 Internal error') {
  dbRun(
    `INSERT INTO processing_runs (id, recording_id, stage, provider, status, started_at, error_message)
     VALUES (?, ?, 'summary', 'gemini', ?, ?, ?)`,
    [`run-${recordingId}-${n}`, recordingId, status, new Date(Date.now() - hoursAgo * 3_600_000).toISOString(), message]
  )
}

describe('summaries in the queue flow, the button and the automatic retry (28-oct-2026)', () => {
  it('marks Gemini not available after it runs out of credit, so the next summary goes straight to the next brain', async () => {
    seed('first')
    seed('second')
    mockGenerateContent.mockRejectedValue(DEPLETED)
    brainAnswers(BY_BRAIN, 'codex')

    expect(await reanalyzeFailedTranscripts(5)).toBe(2)

    expect(mockGenerateContent).toHaveBeenCalledTimes(1)
    expect(brainCooldown('gemini-api')?.reason).toMatch(/credits are depleted/)
  })

  it('the button writes a summary the automatic retry is waiting on or has given up on', async () => {
    seed('given-up')
    for (let n = 1; n <= 4; n++) failedRun('given-up', n, n)
    mockGenerateContent.mockRejectedValue(DEPLETED)
    brainAnswers(BY_BRAIN, 'codex')

    expect(await reanalyzeFailedTranscripts(5)).toBe(0)
    expect(await retrySummary('given-up')).toBe(true)

    expect(summaryOf('given-up')).toBe('Resumen escrito por Claude.')
  })

  it('after the queue empties, takes only summaries no provider has failed on yet', async () => {
    seed('tried-before')
    failedRun('tried-before', 30, 1)
    seed('never-tried')
    brainAnswers(BY_BRAIN, 'codex')
    mockGenerateContent.mockRejectedValue(DEPLETED)

    expect(await reanalyzeFailedTranscripts(5, { neverTried: true })).toBe(1)

    expect(summaryOf('never-tried')).toBe('Resumen escrito por Claude.')
    expect(summaryOf('tried-before')).toBeNull()
  })

  it('uses the wait Settings gives, and counts an unusable answer as a try', async () => {
    seed('degraded-recently')
    failedRun('degraded-recently', 1, 1, 'degraded', '')
    brainAnswers(BY_BRAIN, 'codex')
    mockGenerateContent.mockRejectedValue(DEPLETED)

    expect(await reanalyzeFailedTranscripts(5, { everyMinutes: 120, maxPerWeek: 4 })).toBe(0)
    expect(await reanalyzeFailedTranscripts(5, { everyMinutes: 30, maxPerWeek: 4 })).toBe(1)
  })

  it('never sends an invalid transcript to any brain', async () => {
    seed('invalid')
    dbRun("UPDATE transcripts SET validity_status = 'invalid' WHERE recording_id = 'invalid'")
    brainAnswers(BY_BRAIN, 'codex')

    expect(await reanalyzeFailedTranscripts(5)).toBe(0)

    expect(mockGenerateContent).not.toHaveBeenCalled()
    expect(mockChatUntil).not.toHaveBeenCalled()
  })
})

it('writes a short named-profile summary and persists its exact model and version through retrySummary', async () => {
  const binding = { profile: 'precision', model: 'fixture-glimmer', modelVersion: 'fixture-version' }
  mockConfig.generationProfiles = { summary: binding }
  mockConfig.transcription.modelHostToken = 'fixture-pairing'
  mockManagedCapability.mockResolvedValue({
    ready: true, model: binding.model, modelVersion: binding.modelVersion, maxContextTokens: 8192, maxOutputTokens: 2048
  })
  mockManagedChat.mockResolvedValue(BY_BRAIN)
  seed('named-profile-summary')

  await expect(retrySummary('named-profile-summary', true)).resolves.toBe(true)

  expect(mockManagedCapability).toHaveBeenCalledWith('precision')
  expect(mockManagedChat).toHaveBeenCalledWith(expect.any(Array),
    expect.objectContaining({ generationSelection: { task: 'summary', binding } }))
  expect(mockChatUntil).not.toHaveBeenCalled()
  expect(mockGenerateContent).not.toHaveBeenCalled()
  expect(dbQueryOne('SELECT provider, model, version, status FROM processing_runs WHERE recording_id = ? AND stage = ?',
    ['named-profile-summary', 'summary'])).toEqual({
    provider: 'model-host-generate', model: binding.model, version: binding.modelVersion, status: 'completed'
  })
  expect(summaryOf('named-profile-summary')).toBe('Resumen escrito por Claude.')
})

it('persists the exact verified preference-selected summary model without changing pins or using Gemini', async () => {
  const speed = { profile: 'speed', model: 'SC117/Qwen4-35B-A3B-abliterated-UD-GGUF',
    modelVersion: 'verified-speed', maxContextTokens: 8192, maxOutputTokens: 2048 }
  const precision = { profile: 'precision', model: 'mrfakename/Muse-Glimmer-1.5-30B-abliterated-GGUF',
    modelVersion: 'verified-precision', maxContextTokens: 8192, maxOutputTokens: 2048 }
  mockConfig.processingTasks = { summary: { execution: 'remote', preference: 'accuracy' } }
  mockConfig.transcription.modelHostToken = 'fixture-pairing'
  mockVerifiedOffers.mockResolvedValue({ speed, precision })
  mockManagedCapability.mockResolvedValue({ ...precision, ready: true })
  mockManagedChat.mockResolvedValue(BY_BRAIN)
  seed('preferred-profile-summary')

  await expect(retrySummary('preferred-profile-summary', true)).resolves.toBe(true)

  expect(mockManagedChat).toHaveBeenCalledWith(expect.any(Array), expect.objectContaining({
    generationSelection: expect.objectContaining({ task: 'summary', preference: 'accuracy',
      binding: { profile: 'precision', model: precision.model, modelVersion: precision.modelVersion } }),
  }))
  expect(mockConfig.generationProfiles).toBeUndefined()
  expect(mockGenerateContent).not.toHaveBeenCalled()
  expect(dbQueryOne('SELECT provider, model, version FROM processing_runs WHERE recording_id = ? AND stage = ?',
    ['preferred-profile-summary', 'summary'])).toEqual({
    provider: 'model-host-generate', model: precision.model, version: precision.modelVersion,
  })
})

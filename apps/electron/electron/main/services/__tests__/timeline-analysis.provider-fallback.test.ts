// @vitest-environment node

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { tmpdir } from 'os'
import { join } from 'path'

const fakes = vi.hoisted(() => ({
  config: {
    transcription: {},
    chat: { geminiModel: 'gemini-test' },
    brains: { taskRouting: {} as Record<string, string>, defaultBrain: 'gemini-api' }
  } as any,
  apiKey: 'test-key', // pragma: allowlist secret
  cooldown: null as { until: number; reason: string } | null,
  routeBrain: 'codex',
  canServe: vi.fn(),
  chatUntil: vi.fn(),
  noteBrainFailure: vi.fn(),
  generateContent: vi.fn(),
  checkpointExecute: vi.fn(),
  modelHostFetch: vi.fn()
}))

vi.mock('../file-storage', () => ({
  getDatabasePath: () => join(tmpdir(), `hidock-timeline-provider-${process.pid}.sqlite`)
}))
vi.mock('../config', () => ({ getConfig: () => fakes.config }))
vi.mock('@google/generative-ai', () => ({
  GoogleGenerativeAI: class {
    getGenerativeModel() {
      return { generateContent: (...args: unknown[]) => fakes.generateContent(...args) }
    }
  }
}))
vi.mock('../brains', () => ({
  getBrainRegistry: () => ({
    get: (id: string) => ({ descriptor: () => ({ dataLeavesMachine: id !== 'ollama' }) })
  }),
  getBrainRouter: () => ({ canServe: fakes.canServe, chatUntil: fakes.chatUntil }),
  resolveGeminiApiKey: () => fakes.apiKey
}))
vi.mock('../brains/brain-cooldown', () => ({
  brainCooldown: () => fakes.cooldown,
  noteBrainFailure: (...args: unknown[]) => fakes.noteBrainFailure(...args)
}))
vi.mock('../provider-checkpoints', () => ({
  providerCheckpoints: () => ({ execute: (...args: unknown[]) => fakes.checkpointExecute(...args) })
}))
vi.mock('../pipeline/track-call', () => ({ withCallRecord: (_meta: unknown, call: () => unknown) => call() }))
vi.mock('../pipeline/gemini-call', () => ({ reportGeminiCall: vi.fn() }))
vi.mock('../gemini-usage', () => ({ recordGeminiUsage: vi.fn() }))

vi.mock('../model-host-transport', () => ({ modelHostFetch: fakes.modelHostFetch }))

import { geminiWindowScorer } from '../timeline-analysis'
import { ModelHostGenerateBrain } from '../brains/model-host-generate-brain'
import type { BrainMessage, GenerateOptions } from '../brains/types'

const WINDOWS = [
  { index: 0, startSec: 0, endSec: 30, text: 'fixture one' },
  { index: 1, startSec: 30, endSec: 60, text: 'fixture two' }
]
const VALID_SCORES = JSON.stringify([{ i: 0, score: -0.25 }, { i: 1, score: 0.5 }])
const DEPLETED_MESSAGE = '[402 Payment Required] Your prepayment credits are depleted.'
const scoreMap = () => new Map([[0, -0.25], [1, 0.5]])

function geminiResponse(text: string) {
  return { response: { usageMetadata: {}, text: () => text } }
}

beforeEach(() => {
  vi.clearAllMocks()
  fakes.modelHostFetch.mockReset()
  fakes.config = {
    transcription: {},
    chat: { geminiModel: 'gemini-test' },
    brains: { taskRouting: {}, defaultBrain: 'gemini-api' }
  }
  fakes.apiKey = 'test-key' // pragma: allowlist secret
  fakes.cooldown = null
  fakes.routeBrain = 'codex'
  fakes.canServe.mockResolvedValue(true)
  fakes.generateContent.mockResolvedValue(geminiResponse(VALID_SCORES))
  fakes.checkpointExecute.mockImplementation(async (_key: string, request: () => Promise<unknown>) => request())
  fakes.chatUntil.mockImplementation(async (
    _task: string,
    _messages: unknown,
    _opts: unknown,
    routing: { accept: (answer: string) => boolean }
  ) => routing.accept(VALID_SCORES) ? { brainId: fakes.routeBrain, answer: VALID_SCORES } : null)
})

describe('timeline sentiment provider routing', () => {
  it('reports the direct Gemini model and cloud execution when Gemini returns the scores', async () => {
    const onProvider = vi.fn()

    expect(await geminiWindowScorer(WINDOWS, () => true, 'recording-direct', onProvider)).toEqual(scoreMap())
    expect(onProvider).toHaveBeenCalledWith({ provider: 'gemini', model: 'gemini-test', execution: 'cloud' })
  })

  it('falls back after Gemini 402, records the cooldown, and skips Gemini on the next run', async () => {
    const depleted = Object.assign(
      new Error(DEPLETED_MESSAGE),
      { status: 402 }
    )
    const onProvider = vi.fn()
    fakes.generateContent.mockRejectedValue(depleted)

    expect(await geminiWindowScorer(WINDOWS, () => true, 'recording-1', onProvider)).toEqual(scoreMap())
    expect(fakes.generateContent).toHaveBeenCalledTimes(1)
    expect(fakes.noteBrainFailure).toHaveBeenCalledWith('gemini-api', depleted.message)
    expect(fakes.chatUntil.mock.calls[0][0]).toBe('summary')
    expect(fakes.chatUntil.mock.calls[0][3].exclude).toContain('gemini-api')
    expect(fakes.chatUntil.mock.calls[0][3].exclude).toEqual([
      'gemini-api', 'ollama', 'openai-compatible', 'model-host-generate'
    ])
    expect(onProvider).toHaveBeenCalledWith({ provider: 'codex', model: null, execution: 'cloud' })

    fakes.cooldown = { until: Date.now() + 60_000, reason: 'credits are depleted' }
    expect(await geminiWindowScorer(WINDOWS, () => true, 'recording-2')).toEqual(scoreMap())
    expect(fakes.generateContent).toHaveBeenCalledTimes(1)
    expect(fakes.chatUntil).toHaveBeenCalledTimes(2)
  })

  it('uses the configured summary brain first instead of calling Gemini directly', async () => {
    fakes.config.brains.taskRouting.summary = 'codex'
    const onProvider = vi.fn()

    expect(await geminiWindowScorer(WINDOWS, () => true, 'recording-3', onProvider)).toEqual(scoreMap())
    expect(fakes.generateContent).not.toHaveBeenCalled()
    expect(fakes.chatUntil.mock.calls[0][0]).toBe('summary')
    expect(fakes.chatUntil.mock.calls[0][3].exclude).toContain('gemini-api')
    expect(fakes.chatUntil.mock.calls[0][2]).toMatchObject({ maxTokens: 4096 })
    expect(fakes.modelHostFetch).not.toHaveBeenCalled()
    expect(onProvider).toHaveBeenCalledWith({ provider: 'codex', model: null, execution: 'cloud' })
  })

  it('honors an explicitly selected global default before trying Gemini', async () => {
    fakes.config.brains.defaultBrain = 'codex'

    expect(await geminiWindowScorer(WINDOWS, () => true, 'recording-default')).toEqual(scoreMap())
    expect(fakes.generateContent).not.toHaveBeenCalled()
    expect(fakes.chatUntil.mock.calls[0][3].exclude).toContain('gemini-api')
  })

  it.each([
    { useSummaryRoute: true, maxOutputTokens: 2048, expectedTokens: 1024 },
    { useSummaryRoute: false, maxOutputTokens: 384, expectedTokens: 384 }
  ])('honors the managed output capability of $maxOutputTokens tokens', async ({
    useSummaryRoute, maxOutputTokens, expectedTokens
  }) => {
    const brain = new ModelHostGenerateBrain()
    fakes.config.transcription = { modelHostUrl: 'https://fixture.invalid', modelHostToken: 'fixture-pairing-token' }
    fakes.config.brains.enabled = { [brain.id]: true }
    fakes.config.brains.modelHostGeneration = { modelVersion: 'fixture-version' }
    if (useSummaryRoute) fakes.config.brains.taskRouting.summary = brain.id
    else fakes.config.brains.defaultBrain = brain.id

    const capability = { ready: true, model: 'fixture-model', modelVersion: 'fixture-version',
      maxContextTokens: 8000, maxOutputTokens }
    fakes.modelHostFetch
      .mockResolvedValueOnce(Response.json({ textGeneration: capability }))
      .mockResolvedValueOnce(Response.json({ ...capability, text: VALID_SCORES }))
    fakes.chatUntil.mockImplementationOnce(async (
      _task: string,
      messages: BrainMessage[],
      opts: GenerateOptions,
      routing: { accept: (answer: string) => boolean }
    ) => {
      const answer = await brain.chat(messages, opts)
      return answer && routing.accept(answer) ? { brainId: brain.id, answer } : null
    })

    const onProvider = vi.fn()
    expect(await geminiWindowScorer(WINDOWS, () => true, 'recording-managed', onProvider)).toEqual(scoreMap())
    expect(fakes.modelHostFetch).toHaveBeenCalledTimes(2)
    expect(fakes.modelHostFetch.mock.calls[0][0]).toBe('https://fixture.invalid/health')
    const [url, request] = fakes.modelHostFetch.mock.calls[1]
    expect(url).toBe('https://fixture.invalid/v1/generate')
    expect(JSON.parse(request.body)).toMatchObject({
      maxOutputTokens: expectedTokens, expectedModelVersion: 'fixture-version', jsonMode: true
    })
    expect(fakes.generateContent).not.toHaveBeenCalled()
    expect(onProvider).toHaveBeenCalledWith({ provider: brain.id, model: null, execution: 'provider-managed' })
  })

  it('keeps a selected local summary route available and reports its execution as local', async () => {
    fakes.config.brains.taskRouting.summary = 'ollama'
    fakes.routeBrain = 'ollama'
    const onProvider = vi.fn()

    expect(await geminiWindowScorer(WINDOWS, () => true, 'recording-local', onProvider)).toEqual(scoreMap())
    expect(fakes.generateContent).not.toHaveBeenCalled()
    expect(fakes.chatUntil.mock.calls[0][3].exclude).not.toContain('ollama')
    expect(onProvider).toHaveBeenCalledWith({ provider: 'ollama', model: null, execution: 'local' })
  })

  it('keeps an unknown Gemini checkpoint pending and does not issue another Gemini request', async () => {
    const pending = true
    fakes.checkpointExecute.mockImplementation(async () => {
      if (pending) throw new Error('Provider checkpoint pending: previous request outcome unknown')
      return geminiResponse(VALID_SCORES)
    })

    expect(await geminiWindowScorer(WINDOWS, () => true, 'recording-4')).toEqual(scoreMap())
    expect(pending).toBe(true)
    expect(fakes.generateContent).not.toHaveBeenCalled()
    expect(fakes.chatUntil).toHaveBeenCalledTimes(1)
  })

  it('rejects empty or partial scores so a provider failure cannot become successful empty sentiment', async () => {
    fakes.config.brains.taskRouting.summary = 'codex'
    fakes.chatUntil.mockImplementation(async (
      _task: string,
      _messages: unknown,
      _opts: unknown,
      routing: { accept: (answer: string) => boolean }
    ) => {
      expect(routing.accept('[]')).toBe(false)
      expect(routing.accept('[{"i":0,"score":0.2}]')).toBe(false)
      return null
    })

    await expect(geminiWindowScorer(WINDOWS, () => true, 'recording-5')).rejects.toThrow(
      'No configured brain returned valid timeline sentiment scores'
    )
    expect(fakes.generateContent).not.toHaveBeenCalled()
  })
})

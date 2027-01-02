/**
 * Tests for knowledge-graph-service.ts
 *
 * Strategy: mock the Electron/config/ai-providers deps so we can test the service
 * logic without running a real LLM. The DB uses the real sql.js engine with a
 * unique in-memory-like temp file per test so each test is isolated.
 *
 * We avoid vi.resetModules() because it breaks top-level vi.mock() registrations.
 * Instead we reset the singleton via a dedicated export for test use.
 */

// @vitest-environment node

import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest'
import { tmpdir } from 'os'
import { join } from 'path'
import { readFileSync, rmSync, mkdirSync, writeFileSync } from 'fs'
import { app } from 'electron'
import { buildGraphExtractionPrompt } from '@hidock/knowledge-graph'
import { PROVIDER_CHECKPOINT_SCHEMA, providerCheckpoints } from '../provider-checkpoints'
import { getEventBus } from '../event-bus'
import { MANAGED_CHAT_RESERVE } from '../managed-meeting-context'

// ---------------------------------------------------------------------------
// Top-level mocks (hoisted before imports)
// ---------------------------------------------------------------------------

vi.mock('electron', async () => {
  const [{ mkdtempSync }, { tmpdir }, { join }] = await Promise.all([import('fs'), import('os'), import('path')])
  const userData = mkdtempSync(join(tmpdir(), 'hidock-kg-profile-'))
  return { app: { getPath: (key: string) => key === 'userData' ? userData : tmpdir(), getVersion: () => '0.0.0' } }
})

// Config mock with a known return value; tests can call (getConfig as Mock).mockReturnValue(...)
vi.mock('../config', () => ({
  getConfig: vi.fn(() => ({
    chat: { provider: 'gemini', geminiModel: 'gemini-2.0-flash', ollamaModel: '', maxContextChunks: 10 },
    transcription: { geminiApiKey: 'test-api-key', geminiModel: '' }, // pragma: allowlist secret
    storage: { dataPath: tmpdir(), maxRecordingsGB: 50 },
    calendar: { icsUrl: '', syncEnabled: false, syncIntervalMinutes: 15, lastSyncAt: null },
    embeddings: { provider: 'ollama', ollamaBaseUrl: '', ollamaModel: '', chunkSize: 500, chunkOverlap: 50 },
    device: { autoConnect: false, autoDownload: false },
    ui: { theme: 'system', defaultView: 'week', startOfWeek: 1, calendarView: 'week', hideEmptyMeetings: false, showListView: false },
    version: '1.0.0'
  }))
}))

// ai-providers — mock complete() so we never hit a real LLM
vi.mock('@hidock/ai-providers', async (importOriginal) => {
  const mod = await importOriginal<typeof import('@hidock/ai-providers')>()
  return { ...mod, complete: vi.fn() }
})

const { generateOnHost, readGraphHostCapability } = vi.hoisted(() => ({
  generateOnHost: vi.fn(),
  readGraphHostCapability: vi.fn()
}))
vi.mock('../brains/model-host-generate-brain', async importOriginal => ({
  ...await importOriginal<typeof import('../brains/model-host-generate-brain')>(),
  readRemoteGenerationCapability: readGraphHostCapability,
  ModelHostGenerateBrain: class {
    generate = generateOnHost
  }
}))

// file-storage — return a fresh temp path for every getDatabasePath() call
let _dbCounter = 0
vi.mock('../file-storage', () => ({
  getDatabasePath: vi.fn(() => join(tmpdir(), `hidock-kg-test-${Date.now()}-${++_dbCounter}.sqlite`))
}))

// ---------------------------------------------------------------------------
// Imports (after mocks so they pick up the mocked versions)
// ---------------------------------------------------------------------------

import { complete } from '@hidock/ai-providers'
import { getConfig } from '../config'
import { setCallSink, type CallRecord } from '../pipeline/call-store'
import { recordHarnessUsage } from '../brains/harness-usage'

// ---------------------------------------------------------------------------
// Fake extractor JSON
// ---------------------------------------------------------------------------

const FAKE_JSON = JSON.stringify({
  people: [
    { name: 'Alice', skills: ['TypeScript', 'AI'] },
    { name: 'Bob', skills: ['Python'] }
  ],
  topics: ['AI Strategy'],
  projects: ['Project Alpha'],
  decisions: ['Use TypeScript'],
  action_items: [{ text: 'Write docs', owner: 'Alice' }],
  risks: [{ text: 'Data breach', raised_by: 'Bob' }],
  next_steps: ['Schedule follow-up']
})

// ---------------------------------------------------------------------------
// Helper: spin up a fresh DB + reset the graph singleton for each test.
// We do this by importing the service after the test DB is initialised, so
// the GraphDb adapter picks up the fresh DB path.
//
// Because vi.mock() for file-storage returns a new path on each call,
// we re-initialize the database (which calls getDatabasePath()) at the start
// of each test, which forces a fresh SQLite file.
// ---------------------------------------------------------------------------

import { initializeDatabase, run as dbRun } from '../database'
import * as database from '../database'

// We expose a way to reset the singleton from the service module
// The service exports getKnowledgeGraphStore() which lazily creates _store.
// To reset between tests, we reimport the service after clearing module cache
// selectively — but since we can't use resetModules, instead we test via a
// single DB initialization (the store reads from the same db via run/queryAll).

beforeEach(async () => {
  vi.clearAllMocks()
  // Restore config to default (with a valid API key)
  ;(getConfig as any).mockReturnValue({
    chat: { provider: 'gemini', geminiModel: 'gemini-2.0-flash', ollamaModel: '', maxContextChunks: 10 },
    transcription: { geminiApiKey: 'test-api-key', geminiModel: '' }, // pragma: allowlist secret
  })
  ;(complete as any).mockResolvedValue(FAKE_JSON)
  // Initialize a fresh DB (getDatabasePath returns a new unique path each time)
  await initializeDatabase()
})

afterAll(() => rmSync(app.getPath('userData'), { recursive: true, force: true }))

// ---------------------------------------------------------------------------
// Import the service ONCE (singleton is fine here because each test gets a
// fresh DB via the file-storage mock returning a new path, and initializeDatabase
// reinitialises the engine with that path).
// ---------------------------------------------------------------------------

import {
  ingestFromDbTranscripts,
  ingestFromRecording,
  ingestFromFolder,
  getKnowledgeGraphStore,
  queryStats,
  queryListNodes,
  queryTopAttendees,
  queryTopSkill,
  queryPersonProfile,
  queryMeetingGraph,
} from '../knowledge-graph-service'

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('knowledge-graph-service', () => {
  describe('explicit Model Host graph extraction', () => {
    function configureHost(enabled = true) {
      generateOnHost.mockReset()
      readGraphHostCapability.mockResolvedValue({
        ready: true, model: 'fixture-model', modelVersion: 'fixture-model-v1',
        maxContextTokens: 8192, maxOutputTokens: 2048
      })
      const current = getConfig()
      vi.mocked(getConfig).mockReturnValue({
        ...current,
        brains: {
          ...current.brains,
          taskRouting: { graphExtract: 'model-host-generate' },
          enabled: { ...current.brains?.enabled, 'model-host-generate': enabled },
          modelHostGeneration: { modelVersion: 'fixture-model-v1' },
        },
      })
    }

    function seed() {
      dbRun("INSERT INTO recordings (id, filename, date_recorded) VALUES ('host-rec', 'fixture.wav', '2026-06-01')")
      dbRun("INSERT INTO transcripts (id, recording_id, full_text) VALUES ('host-tx', 'host-rec', 'Alice discussed TypeScript.')")
    }

    it('restricts directed ingestion to one ID and never falls back when the host is down', async () => {
      seed()
      dbRun("INSERT INTO recordings (id, filename, date_recorded) VALUES ('unrelated-rec', 'unrelated.wav', '2026-01-02')")
      dbRun("INSERT INTO transcripts (id, recording_id, full_text) VALUES ('unrelated-tx', 'unrelated-rec', 'Unrelated synthetic text.')")
      await expect(ingestFromRecording('host-rec')).rejects.toThrow('Select Paired Model Host')
      await expect(ingestFromRecording(undefined)).rejects.toThrow('single recording ID')
      configureHost()
      const priorCheckpoint = {
        recording_id: 'host-rec', request_key: 'prior-paid-graph-request', state: 'pending',
        response_json: null, updated_at: '2026-06-01'
      }
      dbRun(PROVIDER_CHECKPOINT_SCHEMA)
      dbRun('INSERT INTO provider_checkpoints VALUES (?, ?, ?, ?, ?)', Object.values(priorCheckpoint))
      await expect(ingestFromDbTranscripts()).rejects.toThrow('requires a recording ID')
      await expect(ingestFromFolder(tmpdir())).rejects.toThrow('requires a recording ID')

      generateOnHost.mockRejectedValueOnce(new Error('Host unavailable'))
      expect(await ingestFromRecording('host-rec')).toEqual({
        ingested: 0, skipped: 0, errors: [{ transcriptId: 'host-tx', error: 'Host unavailable' }]
      })
      expect(database.queryAll('SELECT transcript_id FROM graph_ingested_transcripts')).toEqual([])
      expect(complete).not.toHaveBeenCalled()

      generateOnHost.mockResolvedValueOnce(FAKE_JSON)
      expect(await ingestFromRecording('host-rec')).toEqual({ ingested: 1, skipped: 0, errors: [] })
      expect(await ingestFromRecording('host-rec')).toEqual({ ingested: 0, skipped: 1, errors: [] })
      expect(await ingestFromRecording('missing-id')).toEqual({ ingested: 0, skipped: 0, errors: [] })
      expect(generateOnHost).toHaveBeenCalledTimes(2)
      for (const [messages] of generateOnHost.mock.calls) {
        expect(messages[0].content).toContain('Alice discussed TypeScript.')
        expect(messages[0].content).not.toContain('Unrelated synthetic text.')
      }
      expect(complete).not.toHaveBeenCalled()
      expect(database.queryAll('SELECT transcript_id FROM graph_ingested_transcripts')).toEqual([{ transcript_id: 'host-tx' }])
      expect(database.queryAll('SELECT DISTINCT recording_id, transcript_id FROM graph_edge_sources')).toEqual([
        { recording_id: 'host-rec', transcript_id: 'host-tx' }
      ])
      expect(database.queryAll('SELECT DISTINCT weight FROM graph_edges')).toEqual([{ weight: 1 }])
      expect(database.queryAll('SELECT * FROM provider_checkpoints')).toEqual([priorCheckpoint])
    })

    it('commits source provenance and ingested marker once, including after a failed write', async () => {
      configureHost()
      seed()
      generateOnHost.mockResolvedValue(FAKE_JSON)
      const store = getKnowledgeGraphStore()
      dbRun("CREATE TRIGGER fail_host_marker BEFORE INSERT ON graph_ingested_transcripts BEGIN SELECT RAISE(ABORT, 'fixture write failed'); END")
      expect((await ingestFromRecording('host-rec')).errors).toHaveLength(1)
      expect(store.db.queryAll('SELECT * FROM graph_edge_sources')).toEqual([])
      dbRun('DROP TRIGGER fail_host_marker')
      expect(await ingestFromRecording('host-rec')).toEqual({ ingested: 1, skipped: 0, errors: [] })
      expect(await ingestFromRecording('host-rec')).toEqual({ ingested: 0, skipped: 1, errors: [] })
      const sources = store.db.queryAll('SELECT recording_id, transcript_id FROM graph_edge_sources')
      expect(sources.length).toBeGreaterThan(0)
      expect(sources).toEqual(sources.map(() => ({ recording_id: 'host-rec', transcript_id: 'host-tx' })))
      expect(store.db.queryAll('SELECT DISTINCT weight FROM graph_edges')).toEqual([{ weight: 1 }])
      expect(store.db.queryAll('SELECT transcript_id FROM graph_ingested_transcripts')).toEqual([{ transcript_id: 'host-tx' }])
      expect(generateOnHost).toHaveBeenCalledTimes(1)
      expect(generateOnHost).toHaveBeenCalledWith(
        [{ role: 'user', content: expect.stringContaining('Alice discussed TypeScript.') }],
        expect.objectContaining({ json: true, shouldGenerate: expect.any(Function) })
      )
      expect(complete).not.toHaveBeenCalled()
    })

    it('preserves markers, source provenance and provider responses already stored by the legacy route', async () => {
      dbRun("INSERT INTO recordings (id, filename, date_recorded) VALUES ('prior-rec', 'prior.wav', '2026-01-05')")
      dbRun("INSERT INTO transcripts (id, recording_id, full_text) VALUES ('prior-tx', 'prior-rec', 'Earlier synthetic transcript.')")
      expect(await ingestFromDbTranscripts()).toMatchObject({ ingested: 1 })
      const priorGraph = () => ({
        markers: database.queryAll("SELECT * FROM graph_ingested_transcripts WHERE transcript_id = 'prior-tx'"),
        sources: database.queryAll("SELECT * FROM graph_edge_sources WHERE recording_id = 'prior-rec' ORDER BY edge_id"),
        responses: database.queryAll("SELECT * FROM provider_checkpoints WHERE recording_id = 'prior-rec'")
      })
      const baseline = priorGraph()
      expect(baseline.markers).toHaveLength(1)
      expect(baseline.sources.length).toBeGreaterThan(0)
      expect(baseline.responses).toHaveLength(1)
      vi.mocked(complete).mockClear()

      seed()
      configureHost()
      generateOnHost.mockResolvedValueOnce(FAKE_JSON)
      expect(await ingestFromRecording('host-rec')).toMatchObject({ ingested: 1 })
      expect(await ingestFromRecording('prior-rec')).toMatchObject({ skipped: 1 })
      expect(priorGraph()).toEqual(baseline)
      expect(generateOnHost).toHaveBeenCalledTimes(1)
      expect(complete).not.toHaveBeenCalled()
    })

    it('never calls Gemini if disabled, unavailable or malformed, and permits a later retry', async () => {
      configureHost(false)
      seed()
      await expect(ingestFromRecording('host-rec')).rejects.toThrow('Enable and bind')
      expect(generateOnHost).not.toHaveBeenCalled()
      configureHost()
      generateOnHost.mockRejectedValueOnce(new Error('Host unavailable')).mockResolvedValueOnce('{}')
      expect((await ingestFromRecording('host-rec')).errors[0].error).toBe('Host unavailable')
      expect((await ingestFromRecording('host-rec')).errors[0].error).toContain('returned no entities')
      expect(database.queryAll('SELECT transcript_id FROM graph_ingested_transcripts')).toEqual([])
      expect(database.queryAll("SELECT fingerprint FROM stage_checkpoints WHERE stage = 'graph-extract'")).toEqual([])
      generateOnHost.mockResolvedValueOnce(JSON.stringify({ topics: ['Sparse subject'] }))
      expect((await ingestFromRecording('host-rec')).ingested).toBe(1)
      expect(database.queryAll("SELECT label FROM graph_nodes WHERE type = 'topic'")).toEqual([{ label: 'Sparse subject' }])
      expect(generateOnHost).toHaveBeenCalledTimes(3)
      expect(complete).not.toHaveBeenCalled()
    })

    it.each([
      ['object', '[]'],
      ['people', JSON.stringify({ topics: ['Safe subject'], people: [{ name: 'Fixture', skills: [3] }] }),
        ' expected skills to be omitted or an array of nonempty strings.'],
      ['people', JSON.stringify({ people: [{ skills: [] }] }), ' expected a nonempty person name.'],
      ['people', JSON.stringify({ people: { name: 'Fixture' } }), ' expected an array of person objects.'],
      ['people', JSON.stringify({ people: [42] }), ' expected a person object.'],
      ['projects', JSON.stringify({ topics: ['Safe subject'], projects: null })],
      ['action_items', JSON.stringify({ topics: ['Safe subject'], action_items: [{ text: 'Synthetic task', owner: 2 }] })],
      ['risks', JSON.stringify({ topics: ['Safe subject'], risks: [{ raised_by: 'Fixture' }] })],
      ['next_steps', JSON.stringify({ topics: ['Safe subject'], next_steps: [' '] })]
    ])('rejects malformed %s without exposing or publishing a partially valid response', async (field, response, detail = '') => {
      configureHost()
      seed()
      getKnowledgeGraphStore()
      generateOnHost.mockResolvedValueOnce(response).mockResolvedValueOnce(response)
      expect(await ingestFromRecording('host-rec')).toEqual({ ingested: 0, skipped: 0, errors: [{
        transcriptId: 'host-tx', error: `Model Host graph extraction returned an invalid result (${field}).${detail}`
      }] })
      expect(database.queryAll('SELECT * FROM graph_nodes')).toEqual([])
      expect(database.queryAll('SELECT * FROM graph_ingested_transcripts')).toEqual([])
      expect(database.queryAll("SELECT fingerprint FROM stage_checkpoints WHERE stage = 'graph-extract'")).toEqual([])
      expect(generateOnHost).toHaveBeenCalledTimes(2)
      expect(complete).not.toHaveBeenCalled()
    })

    it('requests a people-specific correction without publishing the invalid result', async () => {
      configureHost()
      seed()
      generateOnHost.mockResolvedValueOnce(JSON.stringify({
        topics: ['Unpublished fixture'], people: [{ name: 'Fixture', skills: 'Testing' }]
      })).mockResolvedValueOnce(JSON.stringify({ people: ['Fixture', { name: 'Reviewer', skills: ['Testing'] }] }))
      expect(await ingestFromRecording('host-rec')).toEqual({ ingested: 1, skipped: 0, errors: [] })
      expect(generateOnHost).toHaveBeenCalledTimes(2)
      const [[original, originalOptions], [repair, repairOptions]] = generateOnHost.mock.calls
      expect(repair[0].content).toContain('People: return names as nonempty strings')
      expect(repair[0].content).toContain('"people": ["string"]')
      expect(repair[0].content).not.toContain('Unpublished fixture')
      expect(Buffer.byteLength(JSON.stringify(repair), 'utf8')).toBeLessThanOrEqual(
        Buffer.byteLength(JSON.stringify(original), 'utf8')
      )
      expect(repairOptions).toEqual(originalOptions)
      expect(database.queryAll("SELECT label FROM graph_nodes WHERE type = 'topic'")).toEqual([])
      expect(database.queryAll("SELECT label FROM graph_nodes WHERE type = 'person' ORDER BY label"))
        .toEqual([{ label: 'Fixture' }, { label: 'Reviewer' }])
    })

    it('accepts null optional attribution without a correction call', async () => {
      configureHost()
      seed()
      generateOnHost.mockResolvedValueOnce(JSON.stringify({
        action_items: [{ text: 'Verify configuration', owner: null }],
        risks: [{ text: 'Schedule slip', raised_by: null }]
      }))
      expect(await ingestFromRecording('host-rec')).toEqual({ ingested: 1, skipped: 0, errors: [] })
      expect(generateOnHost).toHaveBeenCalledTimes(1)
      expect(database.queryAll("SELECT label FROM graph_nodes WHERE type IN ('risk', 'action_item') ORDER BY label"))
        .toEqual([{ label: 'Schedule slip' }, { label: 'Verify configuration' }])
      expect(database.queryAll("SELECT label FROM graph_nodes WHERE type = 'person'")).toEqual([])
    })

    it('corrects a rejected fragment once with the same source and caches only the valid answer', async () => {
      configureHost()
      seed()
      readGraphHostCapability.mockResolvedValue({
        ready: true, model: 'fixture-model', modelVersion: 'fixture-model-v1',
        maxContextTokens: 2048, maxOutputTokens: 384
      })
      const invalid = JSON.stringify({ topics: ['Unpublished fixture'], risks: [{ raised_by: 'Fixture' }] })
      const corrected = JSON.stringify({ risks: [{ text: 'Schedule slip' }] })
      generateOnHost.mockResolvedValueOnce(invalid).mockResolvedValueOnce(corrected)
      getKnowledgeGraphStore()
      dbRun("CREATE TRIGGER fail_corrected_marker BEFORE INSERT ON graph_ingested_transcripts BEGIN SELECT RAISE(ABORT, 'fixture'); END")
      expect(await ingestFromRecording('host-rec')).toMatchObject({ ingested: 0, errors: [{ error: 'fixture' }] })
      expect(generateOnHost).toHaveBeenCalledTimes(2)
      const [[original, originalOptions], [repair, repairOptions]] = generateOnHost.mock.calls
      const unchangedPrompt = original[0].content.split('- Use empty arrays')[0]
      expect(repair).toEqual([{ role: 'user', content: expect.stringContaining(unchangedPrompt) }])
      expect(repair[0].content).toContain('Correct JSON shape')
      expect(repair[0].content).toContain('Risks: use objects with nonempty text. Omit unknown raised_by.')
      expect(repair[0].content).not.toContain('Unpublished fixture')
      expect(repairOptions).toEqual(originalOptions)
      expect(Buffer.byteLength(JSON.stringify(repair), 'utf8') + MANAGED_CHAT_RESERVE + repairOptions.maxTokens)
        .toBeLessThanOrEqual(2048)
      expect(database.queryAll('SELECT * FROM graph_nodes')).toEqual([])
      expect(database.queryAll('SELECT * FROM graph_ingested_transcripts')).toEqual([])
      expect(database.queryAll("SELECT result_json FROM stage_checkpoints WHERE stage = 'graph-extract'"))
        .toEqual([{ result_json: JSON.stringify(corrected) }])
      dbRun('DROP TRIGGER fail_corrected_marker')
      expect(await ingestFromRecording('host-rec')).toEqual({ ingested: 1, skipped: 0, errors: [] })
      expect(generateOnHost).toHaveBeenCalledTimes(2)
      expect(database.queryAll("SELECT label FROM graph_nodes WHERE type IN ('risk', 'topic')"))
        .toEqual([{ label: 'Schedule slip' }])
      expect(complete).not.toHaveBeenCalled()
    })

    it('checkpoints a truncated fragment as a split and resumes only its unfinished child', async () => {
      configureHost()
      seed()
      const { ModelHostGenerationError } = await import('../brains/model-host-generate-brain')
      const source = 'Synthetic source and more details. '.repeat(25)
      dbRun('UPDATE transcripts SET full_text = ? WHERE id = ?', [source, 'host-tx'])
      const submitted: string[] = []
      generateOnHost.mockImplementation(async (messages: Array<{ content: string }>) => {
        const part = messages[0].content.split('\nTRANSCRIPT:\n')[1].split('\n\nReturn ONLY valid JSON')[0]
        submitted.push(part)
        if (submitted.length === 1) throw new ModelHostGenerationError('truncated-json')
        if (submitted.length === 3) throw new Error('fixture interruption')
        return JSON.stringify({ topics: [submitted.length === 2 ? 'Left' : 'Right'] })
      })
      expect(await ingestFromRecording('host-rec')).toMatchObject({ ingested: 0 })
      expect(submitted[0]).toBe(source)
      expect(submitted[1] + submitted[2]).toBe(source)
      expect(database.queryAll('SELECT * FROM graph_ingested_transcripts')).toEqual([])
      expect(await ingestFromRecording('host-rec')).toEqual({ ingested: 1, skipped: 0, errors: [] })
      expect(submitted.slice(3)).toEqual([submitted[2]])
      expect(database.queryAll("SELECT label FROM graph_nodes WHERE type = 'topic' ORDER BY label"))
        .toEqual([{ label: 'Left' }, { label: 'Right' }])
      expect(database.queryAll('SELECT * FROM graph_ingested_transcripts')).toHaveLength(1)
    })

    it('resumes a long managed extraction after 503 and commits the entire graph once', async () => {
      configureHost()
      seed()
      readGraphHostCapability.mockResolvedValue({
        ready: true, model: 'fixture-model', modelVersion: 'fixture-model-v1',
        maxContextTokens: 2048, maxOutputTokens: 384
      })
      const source = Array.from({ length: 50 }, (_, index) =>
        `Fragmento sintético ${index}. Alicia habló de la región de 東京 🙂.\r\n`).join('')
      dbRun('UPDATE transcripts SET full_text = ? WHERE id = ?', [source, 'host-tx'])
      const submitted: string[] = []
      let unavailable = true
      generateOnHost.mockImplementation(async (messages: Array<{ content: string }>, options: { maxTokens: number }) => {
        expect(options.maxTokens).toBe(384)
        expect(Buffer.byteLength(JSON.stringify(messages), 'utf8') + MANAGED_CHAT_RESERVE + options.maxTokens)
          .toBeLessThanOrEqual(2048)
        const prompt = messages[0].content
        const part = prompt.split('\nTRANSCRIPT:\n')[1].split('\n\nReturn ONLY valid JSON')[0]
        submitted.push(part)
        if (unavailable && submitted.length === 2) throw new Error('Managed generation failed (503); no fallback')
        const first = part.startsWith('Fragmento sintético 0.')
        if (submitted.length === 3) return '{}'
        return JSON.stringify({
          topics: [first ? 'Shared subject' : 'shared  subject', first ? 'First subject' : 'Later subject'],
          people: [{ name: first ? 'Alice' : 'alice', skills: [first ? 'Planning' : 'Review'] }]
        })
      })

      expect(await ingestFromRecording('host-rec')).toMatchObject({
        ingested: 0, skipped: 0, errors: [{ transcriptId: 'host-tx', error: expect.stringContaining('503') }]
      })
      expect(submitted).toHaveLength(2)
      for (const table of ['graph_nodes', 'graph_edges', 'graph_edge_sources', 'graph_ingested_transcripts']) {
        expect(database.queryAll(`SELECT * FROM ${table}`)).toEqual([])
      }
      expect(database.queryAll("SELECT fingerprint FROM stage_checkpoints WHERE stage = 'graph-extract'")).toHaveLength(1)

      unavailable = false
      expect(await ingestFromRecording('host-rec')).toEqual({ ingested: 1, skipped: 0, errors: [] })
      expect(submitted[2]).toBe(submitted[1])
      expect(submitted.slice(2)).not.toContain(submitted[0])
      expect([submitted[0], ...submitted.slice(2)].join('')).toBe(source)
      expect(database.queryAll("SELECT label FROM graph_nodes WHERE type = 'topic' ORDER BY label")).toEqual([
        { label: 'First subject' }, { label: 'Later subject' }, { label: 'Shared subject' }
      ])
      expect(database.queryAll("SELECT label FROM graph_nodes WHERE type = 'skill' ORDER BY label")).toEqual([
        { label: 'Planning' }, { label: 'Review' }
      ])
      expect(database.queryAll('SELECT DISTINCT weight FROM graph_edges')).toEqual([{ weight: 1 }])
      expect(database.queryAll('SELECT DISTINCT recording_id, transcript_id FROM graph_edge_sources')).toEqual([
        { recording_id: 'host-rec', transcript_id: 'host-tx' }
      ])
      const attempted = submitted.length
      expect(await ingestFromRecording('host-rec')).toEqual({ ingested: 0, skipped: 1, errors: [] })
      expect(submitted).toHaveLength(attempted)
      expect(complete).not.toHaveBeenCalled()
    })

    it.each([
      [{ people: [{ name: 'Alice', skills: [null] }] }, 2],
      [{ action_items: [{ text: 'Follow up', owner: { name: 'Alice' } }] }, 2],
      [{ risks: [null] }, 2],
      [{ topics: [42] }, 2],
      [{ people: [], topics: [], projects: [], decisions: [], action_items: [], risks: [], next_steps: [] }, 1]
    ] as const)('rejects malformed or meeting-only extraction: %j', async (overrides, attempts) => {
      configureHost()
      seed()
      const response = JSON.stringify({ ...JSON.parse(FAKE_JSON), ...overrides })
      for (let i = 0; i < attempts; i++) generateOnHost.mockResolvedValueOnce(response)
      const rejected = await ingestFromRecording('host-rec')
      expect(rejected).toMatchObject({ ingested: 0, skipped: 0, errors: [{ transcriptId: 'host-tx' }] })
      expect(database.queryAll('SELECT * FROM graph_nodes')).toEqual([])
      expect(database.queryAll('SELECT * FROM graph_ingested_transcripts')).toEqual([])
      expect(generateOnHost).toHaveBeenCalledTimes(attempts)

      generateOnHost.mockResolvedValueOnce(FAKE_JSON)
      expect(await ingestFromRecording('host-rec')).toMatchObject({ ingested: 1 })
      expect(generateOnHost).toHaveBeenCalledTimes(attempts + 1)
      expect(complete).not.toHaveBeenCalled()
    })

    it('only publishes a committed extraction from the current transcript text', async () => {
      configureHost()
      seed()
      const markerAtPublication = vi.fn()
      const unsubscribe = getEventBus().onDomainEvent('graph:ingested', (event) => {
        markerAtPublication(event.payload, database.queryAll('SELECT transcript_id FROM graph_ingested_transcripts'))
      })
      try {
        generateOnHost.mockImplementationOnce(async () => {
          dbRun("UPDATE transcripts SET full_text = 'Replacement synthetic text.' WHERE id = 'host-tx'")
          return FAKE_JSON
        })
        expect(await ingestFromRecording('host-rec')).toEqual({ ingested: 0, skipped: 1, errors: [] })
        expect(database.queryAll('SELECT * FROM graph_nodes')).toEqual([])
        expect(database.queryAll('SELECT * FROM graph_ingested_transcripts')).toEqual([])
        expect(markerAtPublication).not.toHaveBeenCalled()

        generateOnHost.mockResolvedValueOnce(JSON.stringify({ ...JSON.parse(FAKE_JSON), topics: ['Replacement'] }))
        expect(await ingestFromRecording('host-rec')).toEqual({ ingested: 1, skipped: 0, errors: [] })
        expect(await ingestFromRecording('host-rec')).toEqual({ ingested: 0, skipped: 1, errors: [] })
        expect(generateOnHost).toHaveBeenCalledTimes(2)
        expect(generateOnHost.mock.calls[1]?.[0][0].content).toContain('Replacement synthetic text.')
        expect(markerAtPublication).toHaveBeenCalledExactlyOnceWith({ ingested: 1 }, [{ transcript_id: 'host-tx' }])
        expect(complete).not.toHaveBeenCalled()
      } finally {
        unsubscribe()
      }
    })

    it('rechecks source eligibility after generation and never commits an excluded result', async () => {
      configureHost()
      seed()
      generateOnHost.mockImplementationOnce(async () => {
        dbRun("UPDATE recordings SET personal = 1 WHERE id = 'host-rec'")
        return FAKE_JSON
      })
      expect(await ingestFromRecording('host-rec')).toEqual({ ingested: 0, skipped: 1, errors: [] })
      expect(database.queryAll('SELECT transcript_id FROM graph_ingested_transcripts')).toEqual([])
      expect(database.queryAll('SELECT recording_id FROM graph_edge_sources')).toEqual([])
      expect(complete).not.toHaveBeenCalled()
    })

    it.each(['cleared', 'bound model changed'])('discards an in-flight result when selection is %s', async (change) => {
      const legacy = getConfig()
      configureHost()
      const selected = getConfig()
      seed()
      generateOnHost.mockImplementationOnce(async () => {
        const nextConfig = change === 'cleared' ? legacy : {
          ...selected,
          brains: { ...selected.brains, modelHostGeneration: { modelVersion: 'fixture-model-v2' } }
        }
        vi.mocked(getConfig).mockReturnValue(nextConfig)
        return FAKE_JSON
      })
      expect((await ingestFromRecording('host-rec')).errors).toHaveLength(1)
      expect(database.queryAll('SELECT transcript_id FROM graph_ingested_transcripts')).toEqual([])
      expect(complete).not.toHaveBeenCalled()
    })
  })

  it('shares in-flight claims and rechecks fresh markers across overlapping snapshots', async () => {
    for (const id of ['overlap-a', 'overlap-b']) {
      dbRun('INSERT INTO recordings (id, filename, date_recorded) VALUES (?, ?, ?)', [id, `${id}.hda`, '2026-01-01'])
      dbRun('INSERT INTO transcripts (id, recording_id, full_text) VALUES (?, ?, ?)', [`tx-${id}`, id, `Alice discussed ${id}.`])
    }
    let release!: (text: string) => void
    let entered!: () => void
    const started = new Promise<void>((resolve) => { entered = resolve })
    vi.mocked(complete).mockImplementationOnce(() => {
      entered()
      return new Promise<string>((resolve) => { release = resolve })
    })
    const slow = ingestFromDbTranscripts()
    await started
    const fast = await ingestFromDbTranscripts()
    release(FAKE_JSON)
    const first = await slow
    expect(first.ingested + fast.ingested).toBe(2)
    expect(complete).toHaveBeenCalledTimes(2)
  })
  it('returns the pending cloud status without recording another failure or preventing unrelated ingestion', async () => {
    dbRun('INSERT INTO recordings (id, filename, date_recorded) VALUES (?, ?, ?)', ['retry-claim', 'retry.hda', '2026-01-01'])
    dbRun('INSERT INTO transcripts (id, recording_id, full_text) VALUES (?, ?, ?)', ['retry-claim-t', 'retry-claim', 'Alice discussed TypeScript.'])
    vi.mocked(complete).mockRejectedValueOnce(new Error('provider unavailable'))
    expect((await ingestFromDbTranscripts()).errors).toHaveLength(1)
    const runsForBlockedRecording = () => database.queryAll(
      "SELECT id, status FROM processing_runs WHERE recording_id = 'retry-claim' AND stage = 'graph-sync'"
    )
    const originalRuns = runsForBlockedRecording()
    expect(originalRuns).toEqual([expect.objectContaining({ status: 'failed' })])

    dbRun("INSERT INTO recordings (id, filename, date_recorded) VALUES ('other', 'other.hda', '2026-01-02')")
    dbRun("INSERT INTO transcripts (id, recording_id, full_text) VALUES ('other-t', 'other', 'A new meeting.')")
    const result = await ingestFromDbTranscripts()
    expect(result.ingested).toBe(1)
    expect(result.errors).toEqual([{
      transcriptId: 'retry-claim-t',
      error: expect.stringContaining('explicit new transcription required')
    }])
    expect(await ingestFromDbTranscripts()).toMatchObject({ ingested: 0, errors: result.errors })
    expect(runsForBlockedRecording()).toEqual(originalRuns)
    expect(complete).toHaveBeenCalledTimes(2)
    expect(database.queryAll('SELECT transcript_id FROM graph_ingested_transcripts')).toEqual([
      { transcript_id: 'other-t' }
    ])
  })

  it('holds new Google graph calls after a 402, replays a paid response and admits a replacement key', async () => {
    const config = getConfig()
    const refusedKey = 'synthetic-graph-billing-key'
    const replacementKey = 'synthetic-graph-replacement-key'
    function useKey(geminiApiKey: string) {
      vi.mocked(getConfig).mockReturnValue({ ...config, transcription: { ...config.transcription, geminiApiKey } })
    }
    useKey(refusedKey)
    const date = '2026-01-01'
    const transcript = 'Team discussed a release.'
    function addRecording(id: string) {
      dbRun('INSERT INTO recordings (id, filename, date_recorded) VALUES (?, ?, ?)', [id, `${id}.hda`, date])
      dbRun('INSERT INTO transcripts (id, recording_id, full_text) VALUES (?, ?, ?)', [`${id}-t`, id, transcript])
    }
    addRecording('billing')
    vi.mocked(complete).mockRejectedValueOnce(Object.assign(new Error(`Rejected key ${refusedKey}`), { statusCode: 402 }))
    const first = await ingestFromDbTranscripts()
    expect(first).toMatchObject({ ingested: 0, errors: [{ transcriptId: 'billing-t',
      error: expect.stringMatching(/HTTP 402.*Restore Google API credit or update the Gemini API key/) }] })
    expect(database.queryAll("SELECT state FROM provider_checkpoints WHERE recording_id = 'billing'")).toEqual([])

    const ledger = readFileSync(join(app.getPath('userData'), 'graph-credential-refusals.json'), 'utf8')
    expect(ledger).not.toContain(refusedKey)
    expect(ledger).toContain('HTTP 402 Payment Required')
    const folder = join(app.getPath('userData'), 'graph-inputs')
    mkdirSync(folder)
    writeFileSync(join(folder, 'notes.txt'), transcript)
    expect(await ingestFromFolder(folder)).toMatchObject({ ingested: 0, errors: [{ transcriptId: 'notes.txt',
      error: first.errors[0].error }] })
    addRecording('paid')
    const prompt = buildGraphExtractionPrompt(transcript, { meetingId: 'paid', date })
    const paidKey = JSON.stringify(['graph-extract-v1', 'google', config.chat.geminiModel, prompt])
    await providerCheckpoints('paid').execute(paidKey, async () => FAKE_JSON)
    expect(await ingestFromDbTranscripts()).toMatchObject({ ingested: 1, errors: first.errors })
    expect(await ingestFromDbTranscripts()).toMatchObject({ ingested: 0, errors: first.errors })
    expect(complete).toHaveBeenCalledTimes(1)
    expect(database.queryAll("SELECT status FROM processing_runs WHERE recording_id = 'billing' AND stage = 'graph-sync'"))
      .toEqual([{ status: 'failed' }])

    useKey(replacementKey)
    expect(await ingestFromDbTranscripts()).toMatchObject({ ingested: 1, errors: [] })
    expect(complete).toHaveBeenCalledTimes(2)
    expect(complete).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining({ apiKey: replacementKey }))
  })

  it('keeps a Google rate limit separate from the billing refusal', async () => {
    dbRun("INSERT INTO recordings (id, filename, date_recorded) VALUES ('rate', 'rate.hda', '2026-01-01')")
    dbRun("INSERT INTO transcripts (id, recording_id, full_text) VALUES ('rate-t', 'rate', 'Release discussion.')")
    vi.mocked(complete).mockRejectedValueOnce(Object.assign(new Error('Too Many Requests'), { status: 429 }))
    expect((await ingestFromDbTranscripts()).errors).toEqual([{ transcriptId: 'rate-t', error: 'Too Many Requests' }])
    expect(await ingestFromDbTranscripts()).toMatchObject({ ingested: 1, errors: [] })
    expect(complete).toHaveBeenCalledTimes(2)
  })

  it.each(['transcript', 'configured model', 'prompt date'])(
    'admits a new cloud request after changing the %s without clearing the old checkpoint',
    async change => {
      dbRun("INSERT INTO recordings (id, filename, date_recorded) VALUES ('updated', 'updated.hda', '2026-01-01')")
      dbRun("INSERT INTO transcripts (id, recording_id, full_text) VALUES ('updated-t', 'updated', 'Original text.')")
      vi.mocked(complete).mockRejectedValueOnce(new Error('provider unavailable'))
      expect((await ingestFromDbTranscripts()).errors).toHaveLength(1)
      const original = database.queryOne(
        "SELECT request_key, state FROM provider_checkpoints WHERE recording_id = 'updated'"
      )
      expect(original).toMatchObject({ state: 'pending' })

      if (change === 'transcript') {
        dbRun("UPDATE transcripts SET full_text = 'Revised text.' WHERE id = 'updated-t'")
      } else if (change === 'configured model') {
        const config = getConfig()
        vi.mocked(getConfig).mockReturnValue({ ...config, chat: { ...config.chat, geminiModel: 'alternate-model' } })
      } else {
        dbRun("UPDATE recordings SET date_recorded = '2026-01-02' WHERE id = 'updated'")
      }

      expect(await ingestFromDbTranscripts()).toMatchObject({ ingested: 1, errors: [] })
      expect(complete).toHaveBeenCalledTimes(2)
      expect(database.queryAll("SELECT request_key, state FROM provider_checkpoints WHERE recording_id = 'updated'"))
        .toEqual(expect.arrayContaining([original, expect.objectContaining({ state: 'received' })]))
    }
  )

  it('filters incremental candidates in SQL and reads text only for extraction', async () => {
    getKnowledgeGraphStore()
    dbRun('INSERT INTO recordings (id, filename, date_recorded) VALUES (?, ?, ?)', ['filtered', 'filtered.hda', '2025-10-10'])
    dbRun('INSERT INTO transcripts (id, recording_id, full_text) VALUES (?, ?, ?)', ['filtered-t', 'filtered', 'x'.repeat(40_000)])
    dbRun('INSERT INTO graph_ingested_transcripts (transcript_id, ingested_at) VALUES (?, ?)', ['filtered-t', new Date().toISOString()])
    const reads = vi.spyOn(database, 'queryOne')
    try {
      expect(database.getGraphIngestCandidates()).toEqual({ rows: [], skipped: 1 })
      expect((await ingestFromDbTranscripts()).skipped).toBe(1)
      const transcriptReads = reads.mock.calls.filter(([sql]) => /FROM transcripts t/i.test(sql))
      expect(transcriptReads.every(([sql]) => !sql.includes('t.full_text'))).toBe(true)
      expect(complete).not.toHaveBeenCalled()
    } finally {
      reads.mockRestore()
    }
  })
  it('bounds an incremental pass over 2,150 transcripts with 40 KB bodies', async () => {
    getKnowledgeGraphStore()
    database.runInTransaction(() => {
      for (let i = 0; i < 2150; i++) {
        dbRun('INSERT INTO recordings (id, filename, date_recorded) VALUES (?, ?, ?)', [`load-${i}`, `load-${i}.hda`, '2025-10-10'])
        dbRun('INSERT INTO transcripts (id, recording_id, full_text) VALUES (?, ?, ?)', [`load-t-${i}`, `load-${i}`, 'x'.repeat(40_000)])
        dbRun('INSERT INTO graph_ingested_transcripts (transcript_id, ingested_at) VALUES (?, ?)', [`load-t-${i}`, '2026-10-04'])
      }
    })
    const before = performance.now()
    // The previous hot path: eager bodies and one marker point-read per row.
    const legacy = database.queryAll<{ id: string; full_text: string }>('SELECT t.id, t.full_text FROM transcripts t JOIN recordings r ON r.id=t.recording_id WHERE COALESCE(r.personal,0)=0 AND r.deleted_at IS NULL')
    for (const row of legacy) database.queryOne('SELECT transcript_id FROM graph_ingested_transcripts WHERE transcript_id=?', [row.id])
    const legacyHold = performance.now() - before
    const after = performance.now()
    const result = await ingestFromDbTranscripts()
    const optimizedHold = performance.now() - after
    process.stdout.write(`GRAPH FIXTURE 2150 x 40000 bytes: legacy hold ${legacyHold.toFixed(1)}ms; filtered pass ${optimizedHold.toFixed(1)}ms\n`)
    expect(result).toEqual({ ingested: 0, skipped: 2150, errors: [] })
    expect(optimizedHold).toBeLessThan(100)
  })
  // =========================================================================
  // ingestFromDbTranscripts()
  // =========================================================================
  describe('ingestFromDbTranscripts()', () => {
    it('writes only the selected graph categories and rejects names absent from the source', async () => {
      vi.mocked(getConfig).mockReturnValue({ ...getConfig(), processingTasks: {
        graph: { entities: 'people-projects', evidence: 'quotes' }
      } })
      dbRun("INSERT INTO recordings (id, filename, date_recorded) VALUES ('graph-output', 'fixture.wav', '2026-06-01')")
      dbRun("INSERT INTO transcripts (id, recording_id, full_text) VALUES ('graph-output-tx', 'graph-output', 'Alice discussed Project Alpha.')")
      expect(await ingestFromDbTranscripts()).toMatchObject({ ingested: 1, errors: [] })
      expect(complete).toHaveBeenCalledWith(expect.stringContaining('Return people and projects only'), expect.anything())
      const store = getKnowledgeGraphStore()
      expect(store.findNodes({ type: 'person' }).map(node => node.label)).toEqual(['Alice'])
      expect(store.findNodes({ type: 'topic' })).toEqual([])
    })

    it('ingests a transcript and creates graph nodes', async () => {
      dbRun(`INSERT OR IGNORE INTO recordings (id, filename, date_recorded, meeting_id) VALUES (?, ?, ?, ?)`,
        ['rec-1', 'test.hda', '2026-06-01', null])
      dbRun(`INSERT OR IGNORE INTO transcripts (id, recording_id, full_text, language) VALUES (?, ?, ?, ?)`,
        ['tx-1', 'rec-1', 'Alice discussed TypeScript.', 'en'])

      const result = await ingestFromDbTranscripts()

      expect(result.ingested).toBe(1)
      expect(result.skipped).toBe(0)
      expect(result.errors).toHaveLength(0)

      const store = getKnowledgeGraphStore()
      const people = store.findNodes({ type: 'person' })
      const names = people.map((n) => n.label)
      expect(names).toContain('Alice')
      expect(names).toContain('Bob')
    })

    it('skips already-ingested transcripts (incremental)', async () => {
      dbRun(`INSERT OR IGNORE INTO recordings (id, filename, date_recorded, meeting_id) VALUES (?, ?, ?, ?)`,
        ['rec-2', 'test2.hda', '2026-06-01', null])
      dbRun(`INSERT OR IGNORE INTO transcripts (id, recording_id, full_text, language) VALUES (?, ?, ?, ?)`,
        ['tx-2', 'rec-2', 'Bob discussed Python ML.', 'en'])

      const r1 = await ingestFromDbTranscripts()
      expect(r1.ingested).toBe(1)
      expect(r1.skipped).toBe(0)

      // Second run — same transcript must be skipped
      const r2 = await ingestFromDbTranscripts()
      expect(r2.ingested).toBe(0)
      expect(r2.skipped).toBe(1)
    })

    it('throws "No AI provider configured" when no API key is set', async () => {
      ;(getConfig as any).mockReturnValue({
        chat: { provider: 'gemini', geminiModel: 'gemini-2.0-flash' },
        transcription: { geminiApiKey: '' },
      })

      await expect(ingestFromDbTranscripts()).rejects.toThrow('No AI provider configured')
    })

    it('collects per-transcript errors without crashing the whole run', async () => {
      dbRun(`INSERT OR IGNORE INTO recordings (id, filename, date_recorded, meeting_id) VALUES (?, ?, ?, ?)`,
        ['rec-3', 'test3.hda', '2026-06-01', null])
      dbRun(`INSERT OR IGNORE INTO transcripts (id, recording_id, full_text, language) VALUES (?, ?, ?, ?)`,
        ['tx-3', 'rec-3', 'Some text', 'en'])

      ;(complete as any).mockRejectedValue(new Error('API rate limit'))

      const result = await ingestFromDbTranscripts()

      expect(result.ingested).toBe(0)
      expect(result.errors).toHaveLength(1)
      expect(result.errors[0].error).toContain('API rate limit')
    })

    it('retains a provider response after graph persistence fails without calling it twice', async () => {
      dbRun("INSERT INTO recordings (id, filename, date_recorded) VALUES ('rec-invalid', 'invalid.hda', '2026-06-01')")
      dbRun("INSERT INTO transcripts (id, recording_id, full_text, language) VALUES ('tx-invalid', 'rec-invalid', 'Alice discussed TypeScript.', 'en')")
      getKnowledgeGraphStore()
      dbRun("CREATE TRIGGER fail_graph_marker BEFORE INSERT ON graph_ingested_transcripts BEGIN SELECT RAISE(ABORT, 'injected persistence failure'); END")
      const first = await ingestFromDbTranscripts()
      dbRun('DROP TRIGGER fail_graph_marker')
      const second = await ingestFromDbTranscripts()
      expect(first.errors).toHaveLength(1)
      expect(second.errors).toHaveLength(0)
      expect(second.ingested).toBe(1)
      expect(complete).toHaveBeenCalledTimes(1)
      const { queryAll } = await import('../database')
      expect(queryAll("SELECT state FROM provider_checkpoints WHERE recording_id='rec-invalid'")).toEqual([{ state: 'received' }])
      // Insertion order: processing_runs ids are random UUIDs, so without an
      // ORDER BY the two rows came back in either order (flaky, 25-nov-2026).
      expect(queryAll("SELECT status FROM processing_runs WHERE recording_id='rec-invalid' AND stage='graph-sync' ORDER BY rowid"))
        .toEqual([{ status: 'failed' }, { status: 'completed' }])
    })

    it('concurrent ingest runs do not double-ingest or inflate edge weights', async () => {
      dbRun(`INSERT OR IGNORE INTO recordings (id, filename, date_recorded, meeting_id) VALUES (?, ?, ?, ?)`,
        ['rec-race', 'race.hda', '2026-06-01', null])
      dbRun(`INSERT OR IGNORE INTO transcripts (id, recording_id, full_text, language) VALUES (?, ?, ?, ?)`,
        ['tx-race', 'rec-race', 'Alice discussed TypeScript.', 'en'])

      // Hold BOTH extractions on one gate so both runs pass the
      // pre-extraction marker check before either can commit — the exact
      // race between debounced graph-sync and a manual graph:ingestAll.
      let release!: (v: string) => void
      const gate = new Promise<string>((r) => { release = r })
      ;(complete as any).mockImplementation(() => gate)

      const p1 = ingestFromDbTranscripts()
      const p2 = ingestFromDbTranscripts()
      // Let both runs reach the awaited extraction before releasing it.
      await new Promise((r) => setImmediate(r))
      release(FAKE_JSON)
      const [r1, r2] = await Promise.all([p1, p2])

      // Exactly one run ingests; the loser detects the committed marker
      // inside its transaction and skips cleanly — no error, no rollback.
      expect(r1.ingested + r2.ingested).toBe(1)
      expect(r1.skipped + r2.skipped).toBe(1)
      expect([...r1.errors, ...r2.errors]).toHaveLength(0)

      // Single ingest's worth of graph writes: no edge weight was
      // re-incremented by the losing run.
      const store = getKnowledgeGraphStore()
      const weights = store.db.queryAll<{ weight: number }>('SELECT weight FROM graph_edges')
      expect(weights.length).toBeGreaterThan(0)
      expect(Math.max(...weights.map((w) => w.weight))).toBe(1)
    })
  })

  // =========================================================================
  // ingestFromFolder()
  // =========================================================================
  describe('ingestFromFolder()', () => {
    it('ingests .txt and .md files, skips other extensions', async () => {
      const tempDir = join(tmpdir(), `hidock-kg-folder-${Date.now()}`)
      mkdirSync(tempDir, { recursive: true })
      writeFileSync(join(tempDir, 'meeting1.txt'), 'Alice discussed TypeScript.')
      writeFileSync(join(tempDir, 'notes.md'), 'Bob discussed Python.')
      writeFileSync(join(tempDir, 'config.json'), '{"ignored": true}')

      try {
        const result = await ingestFromFolder(tempDir)
        expect(result.ingested).toBe(2) // txt + md only
        expect(result.errors).toHaveLength(0)
      } finally {
        rmSync(tempDir, { recursive: true, force: true })
      }
    })

    it('rejects path traversal (.. segments)', async () => {
      await expect(ingestFromFolder('/some/path/../../../etc')).rejects.toThrow('Path traversal not allowed')
    })

    it('rejects a path that does not exist', async () => {
      await expect(
        ingestFromFolder(join(tmpdir(), 'nonexistent-kg-folder-xyz-abc'))
      ).rejects.toThrow('does not exist')
    })
  })

  // =========================================================================
  // Query wrappers (run after seeding)
  // =========================================================================
  describe('query wrappers', () => {
    beforeEach(async () => {
      // Seed one transcript for all query tests
      dbRun(`INSERT OR IGNORE INTO recordings (id, filename, date_recorded) VALUES (?, ?, ?)`,
        ['rec-q', 'query.hda', '2026-06-01'])
      dbRun(`INSERT OR IGNORE INTO transcripts (id, recording_id, full_text, language) VALUES (?, ?, ?, ?)`,
        ['tx-q', 'rec-q', 'Alice and Bob met to discuss Project Alpha.', 'en'])
      await ingestFromDbTranscripts()
    })

    it('queryStats returns node and edge counts > 0 after ingestion', () => {
      const stats = queryStats()
      expect(stats.nodes).toBeGreaterThan(0)
      expect(stats.edges).toBeGreaterThan(0)
      expect(stats.nodesByType).toHaveProperty('person')
    })

    it('queryListNodes returns all nodes; filtered by type returns correct subset', () => {
      const all = queryListNodes()
      const people = queryListNodes('person')
      expect(all.length).toBeGreaterThanOrEqual(people.length)
      expect(people.every((n) => n.type === 'person')).toBe(true)
    })

    it('queryTopAttendees returns ranked results for known project', () => {
      const results = queryTopAttendees('Project Alpha')
      expect(Array.isArray(results)).toBe(true)
      if (results.length > 0) {
        expect(results[0]).toHaveProperty('person')
        expect(results[0]).toHaveProperty('meetings')
      }
    })

    it('queryTopSkill returns results for known skill', () => {
      const results = queryTopSkill('TypeScript')
      expect(Array.isArray(results)).toBe(true)
    })

    it('queryPersonProfile returns profile for known person', () => {
      const profile = queryPersonProfile('Alice')
      if (profile) {
        expect(profile.personLabel).toBe('Alice')
        expect(Array.isArray(profile.meetings)).toBe(true)
        expect(Array.isArray(profile.skills)).toBe(true)
        expect(Array.isArray(profile.actionItems)).toBe(true)
      }
    })

    it('queryMeetingGraph returns structure with nodes and edges arrays', () => {
      const graph = queryMeetingGraph('rec-q')
      expect(graph).toHaveProperty('nodes')
      expect(graph).toHaveProperty('edges')
      expect(Array.isArray(graph.nodes)).toBe(true)
      expect(Array.isArray(graph.edges)).toBe(true)
    })
  })
})

// ---------------------------------------------------------------------------
// Phase 2b: every extraction call leaves a ledger row
// ---------------------------------------------------------------------------

describe('graph extraction leaves a ledger row (phase 2b)', () => {
  let rows: CallRecord[]
  const graphRows = () => rows.filter((r) => r.step === 'graph-extract')

  beforeEach(() => {
    rows = []
    setCallSink((_id, record) => {
      rows.push(record)
    })
  })

  afterEach(() => {
    setCallSink(null)
  })

  const seedTranscript = (recId: string, txId: string) => {
    dbRun(`INSERT OR IGNORE INTO recordings (id, filename, date_recorded, meeting_id) VALUES (?, ?, ?, ?)`, [recId, `${recId}.hda`, '2026-06-01', null])
    dbRun(`INSERT OR IGNORE INTO transcripts (id, recording_id, full_text, language) VALUES (?, ?, ?, ?)`, [txId, recId, 'Alice discussed TypeScript.', 'en'])
  }

  it('writes one completed row for each transcript sent to the model, naming its recording and the tokens reported', async () => {
    seedTranscript('rec-g1', 'tx-g1')
    seedTranscript('rec-g2', 'tx-g2')
    ;(complete as any).mockImplementation(async () => {
      recordHarnessUsage({ harness: 'gemini-api', model: 'gemini-2.0-flash', inputTokens: 700, outputTokens: 90, durationMs: 400 })
      return FAKE_JSON
    })
    await ingestFromDbTranscripts()
    expect(graphRows()).toHaveLength(2)
    expect(graphRows().map((r) => r.recordingId).sort()).toEqual(['rec-g1', 'rec-g2'])
    expect(graphRows()[0]).toMatchObject({ route: 'direct:ai-sdk', provider: 'gemini-api', model: 'gemini-2.0-flash', status: 'completed' })
    expect(graphRows()[0].usage).toMatchObject({ calls: 1, tokens: { input: 700, output: 90 } })
  })

  it('writes a failed row for a transcript whose extraction throws, and the pass still records the error and goes on, as before', async () => {
    seedTranscript('rec-g3', 'tx-g3')
    ;(complete as any).mockRejectedValue(new Error('429 quota'))
    const result = await ingestFromDbTranscripts()
    expect(result.ingested).toBe(0)
    expect(result.errors).toHaveLength(1)
    expect(graphRows()).toHaveLength(1)
    expect(graphRows()[0]).toMatchObject({ status: 'failed', recordingId: 'rec-g3', errorMessage: expect.stringMatching(/429 quota/) })
  })

  it('writes no row for a transcript that was already ingested, because no call is made', async () => {
    seedTranscript('rec-g4', 'tx-g4')
    await ingestFromDbTranscripts()
    const callsAfterFirstPass = graphRows().length
    await ingestFromDbTranscripts()
    expect(graphRows()).toHaveLength(callsAfterFirstPass)
  })
})

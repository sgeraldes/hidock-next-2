vi.mock('../feature-gate',()=>({isFeatureEnabled:()=>true}))
/**
 * Vector-store PROVIDER PARTITIONS (2026-07).
 *
 * Uses a REAL sql.js database (same pattern as the rag suites) so the schema
 * repair, provider-label backfill, and SQL persistence run for real:
 * - initialize() adds embed_provider/embed_dims columns and backfills
 *   pre-partition rows by dimension (3072⇒gemini-api, 2048⇒local-onnx-embed,
 *   768⇒ollama; unknown dims stay unservable).
 * - indexTranscript stamps every chunk with the ACTIVE provider + dims.
 * - The "already indexed" dedup is PER PARTITION: re-indexing under a second
 *   provider is the provider-switch reindex path (old partition untouched).
 * - search() scores ONLY the active provider's partition — a provider switch
 *   empties results without touching the stored chunks (instant backup).
 * - backfillMissingTranscripts targets only recordings missing FROM THE
 *   ACTIVE PARTITION.
 *
 * @vitest-environment node
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import initSqlJs from 'sql.js'
import { join } from 'path'
import { tmpdir } from 'os'
import { existsSync, mkdtempSync, rmSync } from 'fs'
import { VECTOR_CACHE_FILENAME } from '../vector-cache'
import * as vectorCache from '../vector-cache'
import * as vectorModule from '../vector-store'
import { SemanticIndexMaintenance } from '../semantic-index-maintenance'
vi.mock('../config',()=>({getConfig:()=>({processingTasks:{search:{execution:deps.execution}},brains:{taskRouting:{embed:'model-host-embed'},enabled:{'model-host-embed':true},modelHostEmbedding:{spaceId:'test-space'}},transcription:{modelHostUrl:'https://fixture:8766'}})}))
vi.mock('../../recovery-mode',()=>({isRecoveryMode:()=>false}))
vi.mock('../brains/model-host-embed-brain', async importOriginal => ({
  ...await importOriginal<typeof import('../brains/model-host-embed-brain')>(),
  readRemoteEmbeddingSpace: async () => ({ spaceId: 'test-space' })
}))

let CACHE_DIR: string
let CACHE_FILE: string

const deps = vi.hoisted(() => ({
  activeProvider: 'gemini-api' as string | null,
  execution: undefined as 'local' | 'remote' | undefined,
  embedCalls: [] as Array<{ texts: string[]; opts: { purpose?: string; expectedProviderId?: string | null } }>,
  queryEmbedding: [1, 0, 0] as number[],
  indexEmbedding: [1, 0, 0] as number[],
  onBatch: undefined as undefined | (() => void),
}))

vi.mock('../embeddings', () => ({
  getEmbeddingsService: () => ({
    generateEmbedding: async (text: string, opts?: { purpose?: string; expectedProviderId?: string | null }) => {
      deps.embedCalls.push({ texts: [text], opts: opts ?? {} })
      return deps.queryEmbedding
    },
    generateEmbeddings: async (texts: string[], opts?: { purpose?: string; expectedProviderId?: string | null }) => {
      deps.embedCalls.push({ texts, opts: opts ?? {} })
      deps.onBatch?.()
      return texts.map(() => deps.indexEmbedding)
    },
    activeProviderId: async () => deps.activeProvider,
  }),
}))

// Eligibility boundary: everything eligible in this suite.
vi.mock('../recording-eligibility', () => ({
  filterEligibleRecordingIds: (ids: Iterable<string>) => ({
    eligible: new Set(ids),
    failClosed: false,
  }),
  filterEligibleProvenanceRows: (rows: unknown[]) => rows,
  isRecordingEligible: () => true,
}))

let dbInstance: import('sql.js').Database | null = null
vi.mock('../database', () => ({
  runMany: (sql: string, rows: any[][]) => { for (const row of rows) dbInstance!.run(sql, row) },
  acquireOrganizationCheckpointBudget: () => () => {},
  getDatabase: () => dbInstance,
  queryAll: (sql:string, params:unknown[]=[]) => { const stmt=dbInstance!.prepare(sql);try{stmt.bind(params as any);const rows: Record<string, unknown>[]=[];while(stmt.step())rows.push(stmt.getAsObject());return rows}finally{stmt.free()} },
  queryOne: (sql:string, params:unknown[]=[]) => { const stmt=dbInstance!.prepare(sql);try{stmt.bind(params as any);return stmt.step()?stmt.getAsObject():undefined}finally{stmt.free()} },
  getDatabasePath: () => join(CACHE_DIR, 'test.db'),
  isRecordingProcessable: () => true,
}))

import { VectorStore } from '../vector-store'

let SQL: initSqlJs.SqlJsStatic
const stores: VectorStore[] = []

function createStore(): VectorStore {
  const store = new VectorStore()
  stores.push(store)
  return store
}

beforeEach(async () => {
  CACHE_DIR = mkdtempSync(join(tmpdir(), 'vs-partitions-cache-test-'))
  CACHE_FILE = join(CACHE_DIR, VECTOR_CACHE_FILENAME)
  deps.activeProvider = 'gemini-api'
  deps.execution = undefined
  deps.embedCalls = []
  deps.queryEmbedding = [1, 0, 0]
  deps.indexEmbedding = [1, 0, 0]
  deps.onBatch = undefined
  SQL = await initSqlJs()
  dbInstance = new SQL.Database()
})

afterEach(async () => {
  await Promise.all(stores.splice(0).map((store) => store.waitForIdle()))
  dbInstance?.close()
  dbInstance = null
  rmSync(CACHE_DIR, { recursive: true, force: true })
  vi.restoreAllMocks()
})

async function freshStore(): Promise<VectorStore> {
  const store = createStore()
  await store.initialize()
  return store
}

describe('VectorStore provider partitions', () => {
  const longTranscript = Array.from({ length: 10 }, (_, i) => `Section ${i} ${'relevant meeting detail '.repeat(20)}`).join('. ')

  it('commits 16 remote chunks and resumes only the 17th after reopening the SQLite ledger', async () => {
    deps.activeProvider='model-host-embed:test-space'
    const transcript = Array.from({ length: 17 }, (_, i) => `Section ${i} ${'meeting detail '.repeat(30)}`).join('. ')
    dbInstance!.run("CREATE TABLE recordings(id TEXT);CREATE TABLE transcripts(recording_id TEXT,full_text TEXT);INSERT INTO recordings VALUES ('fixture')")
    dbInstance!.run('INSERT INTO transcripts VALUES (?,?)',['fixture',transcript])
    const store=await freshStore()
    vi.spyOn(vectorModule,'getVectorStore').mockReturnValue(store)
    const maintenance=new SemanticIndexMaintenance()
    const run=maintenance.start({maxBatches:1})
    await maintenance.waitForIdle();await store.waitForIdle()
    expect(maintenance.status()).toMatchObject({state:'paused',batches:1,indexedChunks:16})
    expect(deps.embedCalls.map(call => call.texts.length)).toEqual([16])
    expect(dbInstance!.exec('SELECT COUNT(*) FROM vector_embeddings')[0].values[0][0]).toBe(16)
    expect(dbInstance!.exec('SELECT recording_id, embed_provider FROM vector_index_pending')[0].values)
      .toEqual([['fixture', deps.activeProvider]])
    const saved=deps.embedCalls.flatMap(call=>call.texts)
    const bytes=dbInstance!.export();dbInstance!.close();dbInstance=new SQL.Database(bytes)
    const resumed=new SemanticIndexMaintenance()
    expect(resumed.status().state).toBe('paused')
    deps.embedCalls=[]
    resumed.control('resume',run.runId!);await resumed.waitForIdle()
    expect(resumed.status()).toMatchObject({state:'paused',batches:2,indexedChunks:17,completedRecordings:1})
    expect(deps.embedCalls.map(call => call.texts.length)).toEqual([1])
    expect(deps.embedCalls[0].texts.some(text=>saved.includes(text))).toBe(false)
    expect(dbInstance!.exec('SELECT COUNT(*), COUNT(DISTINCT chunk_index) FROM vector_embeddings')[0].values[0])
      .toEqual([17, 17])
    expect(dbInstance!.exec('SELECT COUNT(*) FROM vector_index_pending')[0].values[0][0]).toBe(0)
  })

  it('budgets remote batches by serialized UTF-8 bytes and resumes at the first uncommitted chunk', async () => {
    deps.activeProvider = 'model-host-embed:test-space'
    const store = await freshStore()
    const text = '界'.repeat(16000 * 5)
    const metadata = { recordingId: 'multibyte', maxBatches: 2 }
    expect(await store.indexTranscript(text, metadata)).toBe(4)
    expect(deps.embedCalls.map(call => call.texts.length)).toEqual([2, 2])
    expect(await store.indexTranscript(text, metadata)).toBe(1)
    expect(deps.embedCalls.map(call => call.texts.length)).toEqual([2, 2, 1])
    for (const { texts } of deps.embedCalls) {
      expect(Buffer.byteLength(JSON.stringify(texts), 'utf8')).toBeLessThanOrEqual(131072)
    }
    expect(deps.embedCalls.flatMap(call => call.texts).join('')).toBe(text)
  })

  it('keeps local ONNX batches at four chunks', async () => {
    deps.activeProvider = 'local-onnx-embed'
    const store = await freshStore()
    expect(await store.indexTranscript(longTranscript, { recordingId: 'local', maxBatches: 1 })).toBe(4)
    expect(deps.embedCalls.map(call => call.texts.length)).toEqual([4])
  })

  it('counts JSON escaping and stops before sending the next remote batch after exclusion', async () => {
    deps.activeProvider = 'model-host-embed:test-space'
    const store = await freshStore()
    let eligible = true
    const text = '"'.repeat(16000 * 5)
    const result = await store.indexTranscript(text, {
      recordingId: 'escaped',
      shouldGenerate: () => eligible,
      shouldPersist: () => eligible,
      onBatchCommitted: () => { eligible = false }
    })
    expect(result).toBe(0)
    expect(deps.embedCalls.map(call => call.texts.length)).toEqual([4])
    expect(dbInstance!.exec('SELECT COUNT(*) FROM vector_embeddings')[0].values[0][0]).toBe(4)
    expect(dbInstance!.exec('SELECT COUNT(*) FROM vector_index_pending')[0].values[0][0]).toBe(1)
  })

  it('bounds oversized paragraphs and persists only the requested batch budget', async () => {
    const store = await freshStore()
    const text = 'x'.repeat(100000)
    expect(await store.indexTranscript(text, { recordingId: 'large', maxBatches: 1 })).toBe(4)
    expect(deps.embedCalls).toHaveLength(1)
    expect(deps.embedCalls[0].texts.every(text => text.length <= 16000)).toBe(true)
    expect(dbInstance!.exec('SELECT COUNT(*) FROM vector_index_pending')[0].values[0][0]).toBe(1)
    await store.indexTranscript(text, { recordingId: 'large', maxBatches: 1 })
    const stored = dbInstance!.exec("SELECT content FROM vector_embeddings WHERE recording_id='large' ORDER BY chunk_index")[0].values.flat().join('')
    expect(stored).toBe(text)
  })

  it('evicts resident old vectors and restores the old SQL partition when switching back', async () => {
    const store = await freshStore()
    await store.indexTranscript('Stored original text', {recordingId:'scope'})
    expect((store as any).documents.size).toBe(1)
    deps.activeProvider='local-onnx-embed'
    await store.ensureActivePartition()
    expect((store as any).documents.size).toBe(0)
    expect((store as any).partitionArena).toBeNull()
    expect((store as any).cacheBuffers).toBeNull()
    deps.activeProvider='gemini-api'
    await store.ensureActivePartition()
    expect((store as any).documents.size).toBe(1)
    expect(deps.embedCalls).toHaveLength(1)
    expect((await store.search('query'))[0].document.metadata.recordingId).toBe('scope')
  })

  it('startup backfill resumes a persisted partial batch and clears its pending marker', async () => {
    dbInstance!.run(`CREATE TABLE transcripts (recording_id TEXT, full_text TEXT);
      CREATE TABLE recordings (id TEXT, date_recorded TEXT, filename TEXT, personal INTEGER, deleted_at TEXT);
      INSERT INTO recordings (id, personal) VALUES ('resume-boot', 0);`)
    dbInstance!.run('INSERT INTO transcripts VALUES (?, ?)', ['resume-boot', longTranscript])
    const store = await freshStore()
    deps.onBatch = () => { if (deps.embedCalls.length === 2) throw new Error('interrupted') }
    await expect(store.indexTranscript(longTranscript, { recordingId: 'resume-boot' })).rejects.toThrow('interrupted')
    const first = dbInstance!.exec("SELECT content FROM vector_embeddings WHERE recording_id='resume-boot'")[0].values.flat()
    expect(first).toHaveLength(4)
    expect(dbInstance!.exec('SELECT recording_id, embed_provider FROM vector_index_pending')[0].values)
      .toEqual([['resume-boot', 'gemini-api']])
    deps.onBatch = undefined
    deps.embedCalls = []
    const restarted = await freshStore()
    expect(await restarted.backfillMissingTranscripts()).toEqual({ indexed: 1, skipped: 0 })
    const sent = deps.embedCalls.flatMap(call => call.texts)
    for (const content of first) expect(sent).not.toContain(content)
    expect(dbInstance!.exec('SELECT COUNT(*) FROM vector_index_pending')[0].values[0][0]).toBe(0)
    deps.embedCalls = []
    expect(await restarted.backfillMissingTranscripts()).toEqual({ indexed: 0, skipped: 0 })
    expect(deps.embedCalls).toHaveLength(0)
  })

  it('resumes missing chunks after interruption without reembedding the first persisted batch', async () => {
    const store = await freshStore()
    deps.onBatch = () => { if (deps.embedCalls.length === 2) throw new Error('worker interrupted') }
    await expect(store.indexTranscript(longTranscript, { recordingId: 'resume' })).rejects.toThrow('interrupted')
    const first = dbInstance!.exec("SELECT chunk_index, content FROM vector_embeddings WHERE recording_id='resume' ORDER BY chunk_index")[0].values
    expect(first).toHaveLength(4)
    deps.onBatch = undefined
    deps.embedCalls = []
    const count = await store.indexTranscript(longTranscript, { recordingId: 'resume' })
    expect(count).toBeGreaterThan(0)
    const sent = deps.embedCalls.flatMap(call => call.texts)
    for (const [, content] of first) expect(sent).not.toContain(content)
    expect(dbInstance!.exec("SELECT COUNT(*), COUNT(DISTINCT chunk_index) FROM vector_embeddings WHERE recording_id='resume'")[0].values[0])
      .toEqual([count + 4, count + 4])
  })

  it('admits only one request per recording and partition, then reuses the saved vectors', async () => {
    const store = await freshStore()
    let overlap: Promise<number> | undefined
    deps.onBatch = () => {
      overlap ??= store.indexTranscript('Same recording content', { recordingId: 'overlap' })
      // The provider stub is synchronous; observe rejection before the first request settles.
      void overlap.catch(() => {})
    }
    expect(await store.indexTranscript('Same recording content', { recordingId: 'overlap' })).toBe(1)
    await expect(overlap).rejects.toThrow('already being indexed')
    deps.onBatch = undefined
    expect(await store.indexTranscript('Same recording content', { recordingId: 'overlap' })).toBe(0)
    expect(deps.embedCalls).toHaveLength(1)
    expect(dbInstance!.exec("SELECT COUNT(*) FROM vector_embeddings WHERE recording_id='overlap'")[0].values)
      .toEqual([[1]])
  })

  it('replaces changed text at the same index instead of keeping the old vector', async () => {
    const store = await freshStore()
    await store.indexTranscript('Original meeting decision', { recordingId: 'edited' })
    deps.embedCalls = []
    expect(await store.indexTranscript('Corrected meeting decision', { recordingId: 'edited' })).toBe(1)
    expect(deps.embedCalls[0].texts).toEqual(['Corrected meeting decision'])
    expect(dbInstance!.exec("SELECT chunk_index, content FROM vector_embeddings WHERE recording_id='edited'")[0].values)
      .toEqual([[0, 'Corrected meeting decision']])
  })

  it('removes old tail chunks only in the replaced provider partition', async () => {
    const store = await freshStore()
    await store.indexTranscript(longTranscript, { recordingId: 'shortened' })
    deps.activeProvider = 'local-onnx-embed'
    await store.indexTranscript(longTranscript, { recordingId: 'shortened' })
    const oldCount = dbInstance!.exec("SELECT COUNT(*) FROM vector_embeddings WHERE embed_provider='gemini-api'")[0].values[0][0]
    expect(await store.indexTranscript('Short replacement', { recordingId: 'shortened' })).toBe(1)
    expect(dbInstance!.exec('SELECT embed_provider, COUNT(*) FROM vector_embeddings GROUP BY embed_provider ORDER BY embed_provider')[0].values)
      .toEqual([['gemini-api', oldCount], ['local-onnx-embed', 1]])
  })

  it('stops before the next provider batch when privacy eligibility changes after persisted progress', async () => {
    const store = await freshStore()
    const eligible = () => {
      const count = dbInstance!.exec("SELECT COUNT(*) FROM vector_embeddings WHERE recording_id='excluded'")[0].values[0][0]
      return Number(count) < 4
    }
    expect(await store.indexTranscript(longTranscript, { recordingId: 'excluded', shouldGenerate: eligible, shouldPersist: eligible })).toBe(0)
    expect(deps.embedCalls).toHaveLength(1)
    expect(deps.embedCalls[0].texts).toHaveLength(4)
    expect(dbInstance!.exec("SELECT COUNT(*) FROM vector_embeddings WHERE recording_id='excluded'")[0].values[0][0]).toBe(4)
  })

  it('finishes a delayed cache publication before closing the database', async () => {
    let published = false
    const realWrite = vectorCache.writeVectorCacheAsync
    vi.spyOn(vectorCache, 'writeVectorCacheAsync').mockImplementationOnce(async (...args) => {
      await new Promise((resolve) => setTimeout(resolve, 30))
      const result = await realWrite(...args)
      published = true
      return result
    })
    const realClose = dbInstance!.close.bind(dbInstance)
    vi.spyOn(dbInstance!, 'close').mockImplementationOnce(() => {
      try {
        expect(published).toBe(true)
      } finally {
        realClose()
      }
    })
    await freshStore()
    // The afterEach hook must drain the real writer before invoking close.
  })

  it('stamps chunks with the active provider + dims on insert', async () => {
    const store = await freshStore()
    const n = await store.indexTranscript('some meeting transcript text', { recordingId: 'rec-1' })
    expect(n).toBeGreaterThan(0)

    const rows = dbInstance!.exec(
      "SELECT embed_provider, embed_dims FROM vector_embeddings WHERE recording_id = 'rec-1'"
    )
    expect(rows[0].values.length).toBe(n)
    for (const [provider, dims] of rows[0].values) {
      expect(provider).toBe('gemini-api')
      expect(dims).toBe(3) // mock embedding [1,0,0]
    }
    // passage-side embedding for indexing
    expect(deps.embedCalls[0].opts.purpose).toBe('passage')
  })

  it('dedups PER PARTITION — a second provider re-indexes the same recording', async () => {
    const store = await freshStore()
    const first = await store.indexTranscript('transcript A', { recordingId: 'rec-1' })
    expect(first).toBeGreaterThan(0)
    // same provider → deduped
    expect(await store.indexTranscript('transcript A', { recordingId: 'rec-1' })).toBe(0)

    // provider switch → the recording is NOT indexed for the new partition
    deps.activeProvider = 'local-onnx-embed'
    const second = await store.indexTranscript('transcript A', { recordingId: 'rec-1' })
    expect(second).toBe(first)

    const counts = dbInstance!.exec(
      'SELECT embed_provider, COUNT(*) FROM vector_embeddings GROUP BY embed_provider ORDER BY embed_provider'
    )
    expect(counts[0].values).toEqual([
      ['gemini-api', first],
      ['local-onnx-embed', second],
    ])
  })

  it('keeps freshly indexed vectors compact like restored vectors', async () => {
    const store = await freshStore()
    await store.indexTranscript('transcript about action items and deadlines', { recordingId: 'rec-compact' })
    const hits = await store.search('action items', 5)
    expect(hits.length).toBeGreaterThan(0)
    expect(hits[0].document.embedding).toBeInstanceOf(Float32Array)
    expect(Array.from(hits[0].document.embedding)).toEqual([1, 0, 0])
  })

  it('search() scores only the ACTIVE partition — switch hides, switch back restores', async () => {
    const store = await freshStore()
    await store.indexTranscript('transcript about action items and deadlines', { recordingId: 'rec-1' })

    // active = gemini-api ⇒ results
    const hits = await store.search('action items', 5)
    expect(hits.length).toBeGreaterThan(0)
    expect(deps.embedCalls.at(-1)!.opts.purpose).toBe('query')

    // switch to a provider with no partition ⇒ empty, chunks untouched
    deps.activeProvider = 'local-onnx-embed'
    expect(await store.search('action items', 5)).toEqual([])
    expect(dbInstance!.exec('SELECT COUNT(*) FROM vector_embeddings')[0].values[0][0]).toBeGreaterThan(0)

    // switch back ⇒ results again (the backup path)
    deps.activeProvider = 'gemini-api'
    expect((await store.search('action items', 5)).length).toBeGreaterThan(0)
  })

  it('getEligibleDocumentCount is partition-aware', async () => {
    const store = await freshStore()
    await store.indexTranscript('transcript A', { recordingId: 'rec-1' })
    deps.activeProvider = 'local-onnx-embed'
    await store.indexTranscript('transcript A', { recordingId: 'rec-1' })

    const total = store.getEligibleDocumentCount()
    expect(store.getEligibleDocumentCount('gemini-api')).toBe(0)
    expect(store.getEligibleDocumentCount('local-onnx-embed')).toBe(total)
    expect(store.getEligibleDocumentCount('ollama')).toBe(0)
  })

  it('backfills provider labels on pre-partition rows by dimension', async () => {
    // Hand-craft a pre-partition schema + rows (no embed_provider column).
    dbInstance!.run(`
      CREATE TABLE vector_embeddings (
        id TEXT PRIMARY KEY, content TEXT NOT NULL, embedding BLOB NOT NULL,
        meeting_id TEXT, recording_id TEXT, chunk_index INTEGER,
        timestamp TEXT, subject TEXT, source_type TEXT, capture_id TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      )
    `)
    const blob = (dims: number) => new Uint8Array(dims * 4)
    dbInstance!.run('INSERT INTO vector_embeddings (id, content, embedding, recording_id, chunk_index) VALUES (?, ?, ?, ?, ?)', [
      'g1', 'gemini chunk', blob(3072), 'rec-g', 0,
    ])
    dbInstance!.run('INSERT INTO vector_embeddings (id, content, embedding, recording_id, chunk_index) VALUES (?, ?, ?, ?, ?)', [
      'o1', 'ollama chunk', blob(768), 'rec-o', 0,
    ])
    dbInstance!.run('INSERT INTO vector_embeddings (id, content, embedding, recording_id, chunk_index) VALUES (?, ?, ?, ?, ?)', [
      'x1', 'mystery chunk', blob(512), 'rec-x', 0,
    ])

    const store = await freshStore() // initialize runs the column repair + backfill
    // the hand-crafted docs are 3072-dim — the query embedding must match dims
    deps.queryEmbedding = new Array(3072).fill(0.01)

    const rows = dbInstance!.exec('SELECT id, embed_provider, embed_dims FROM vector_embeddings ORDER BY id')
    expect(rows[0].values).toEqual([
      ['g1', 'gemini-api', 3072],
      ['o1', 'ollama', 768],
      ['x1', null, 512], // unknown dims ⇒ labelled dims but NO provider (unservable)
    ])

    // and the partition filter honours the labels: gemini finds g1 only
    const hits = await store.search('chunk', 10)
    expect(hits.map((h) => h.document.id)).toEqual(['g1'])
  })

  it('backfillMissingTranscripts targets only the ACTIVE partition', async () => {
    dbInstance!.run(`
      CREATE TABLE transcripts (recording_id TEXT, full_text TEXT);
      CREATE TABLE recordings (id TEXT, date_recorded TEXT, filename TEXT, personal INTEGER, deleted_at TEXT);
      INSERT INTO transcripts VALUES ('rec-1', 'full transcript one');
      INSERT INTO transcripts VALUES ('rec-2', 'full transcript two');
      INSERT INTO recordings (id, personal) VALUES ('rec-1', 0), ('rec-2', 0);
    `)
    const store = await freshStore()

    // rec-1 already indexed for gemini-api
    await store.indexTranscript('full transcript one', { recordingId: 'rec-1' })
    deps.embedCalls = []

    // gemini backfill: only rec-2 is missing FROM THE GEMINI PARTITION
    let result = await store.backfillMissingTranscripts()
    expect(result.indexed).toBe(1)
    const indexedForGemini = deps.embedCalls.length
    expect(indexedForGemini).toBe(1)

    // switch provider: BOTH recordings are missing from the new partition
    deps.activeProvider = 'local-onnx-embed'
    deps.embedCalls = []
    result = await store.backfillMissingTranscripts()
    expect(result.indexed).toBe(2)
    expect(deps.embedCalls.length).toBe(2)

    // and now nothing is missing in either partition
    deps.embedCalls = []
    result = await store.backfillMissingTranscripts()
    expect(result.indexed).toBe(0)
  })

  it('second boot loads from the binary cache (same docs, zero-copy vectors, searchable)', async () => {
    const store = await freshStore()
    await store.indexTranscript('cache me please', { recordingId: 'rec-cache' })

    // Indexing now yields: do not rely on racing initialize's empty cache write.
    // Publish a boot cache from the persisted corpus, and await its real completion.
    await store.waitForIdle()
    const publisher = createStore()
    await publisher.initialize()
    await publisher.waitForIdle()
    expect(existsSync(CACHE_FILE)).toBe(true)

    const store2 = createStore()
    await store2.initialize()
    expect(store2.isCacheBacked()).toBe(true)
    expect(store2.getDocumentCount()).toBe(store.getEligibleDocumentCount('gemini-api'))

    const hits = await store2.search('cache me', 5)
    expect(hits.length).toBeGreaterThan(0)
    expect(hits[0].document.embedding).toBeInstanceOf(Float32Array)
    expect(hits[0].document.metadata.embedProvider).toBe('gemini-api')
  })

  it('a table mutation invalidates the cache and falls back to the SQL load', async () => {
    const store = await freshStore()
    await store.indexTranscript('first transcript', { recordingId: 'rec-a' })
    for (let i = 0; i < 100 && !existsSync(CACHE_FILE); i++) {
      await new Promise((r) => setTimeout(r, 10))
    }
    // mutate the table AFTER the cache was written
    await store.indexTranscript('second transcript', { recordingId: 'rec-b' })

    const store2 = createStore()
    await store2.initialize()
    expect(store2.isCacheBacked()).toBe(false) // fingerprint drift ⇒ SQL fallback
    expect(store2.getDocumentCount()).toBe(store.getDocumentCount())
  })

  it('allows event-loop work to run before a multi-page SQL restore finishes', async () => {
    const seed = createStore()
    seed.ensureSchema()
    const insert = dbInstance!.prepare(
      'INSERT INTO vector_embeddings (id, content, embedding, embed_provider, embed_dims) VALUES (?, ?, ?, ?, ?)'
    )
    for (let i = 0; i < 2049; i++) {
      insert.run([String(i).padStart(5, '0'), 'test', '[1,0,0]', 'gemini-api', 3])
    }
    insert.free()
    const restored = createStore()
    const observed: number[] = []
    await restored.initialize((loaded) => {
      if (loaded < 2049) setImmediate(() => observed.push(restored.getDocumentCount()))
    })
    expect(restored.getDocumentCount()).toBe(2049)
    expect(observed.some((count) => count > 0 && count < 2049)).toBe(true)
  })

  it('rejects cached dimensions that changed without changing row count or ids', async () => {
    const store = await freshStore()
    await store.indexTranscript('dimension change', { recordingId: 'rec-dims' })
    // Indexing yields, so initialize's empty cache write can race it. Publish a
    // boot cache from the persisted corpus and wait for it to finish.
    await store.waitForIdle()
    const publisher = createStore()
    await publisher.initialize()
    await publisher.waitForIdle()
    expect(existsSync(CACHE_FILE)).toBe(true)
    dbInstance!.run('UPDATE vector_embeddings SET embed_dims = 2')
    const restored = createStore()
    await restored.initialize()
    expect(restored.isCacheBacked()).toBe(false)
    expect(restored.getDocumentCount()).toBe(store.getDocumentCount())
  })

  it('backfill is a no-op when NO provider is usable', async () => {
    deps.activeProvider = null
    dbInstance!.run(`
      CREATE TABLE transcripts (recording_id TEXT, full_text TEXT);
      CREATE TABLE recordings (id TEXT, date_recorded TEXT, filename TEXT, personal INTEGER, deleted_at TEXT);
      INSERT INTO transcripts VALUES ('rec-1', 'full transcript one');
      INSERT INTO recordings (id, personal) VALUES ('rec-1', 0);
    `)
    const store = await freshStore()
    const result = await store.backfillMissingTranscripts()
    expect(result).toEqual({ indexed: 0, skipped: 0 })
    expect(deps.embedCalls.length).toBe(0)
  })
})

it('carries a captured fingerprint through indexing instead of stamping a newly selected remote space', async () => {
  deps.activeProvider = 'model-host-embed:space-a'
  const store = await freshStore()
  deps.onBatch = () => { deps.activeProvider = 'model-host-embed:space-b' }
  await expect(store.indexTranscript('safe fixture', { recordingId: 'remote-race' })).rejects.toThrow('Embedding route changed')
  expect(deps.embedCalls[0].opts.expectedProviderId).toBe('model-host-embed:space-a')
  const rows = dbInstance!.exec("SELECT embed_provider FROM vector_embeddings WHERE recording_id='remote-race'")
  expect(rows).toEqual([])
})

it('rejects a different embedding space before submitting a strict search query', async () => {
  deps.activeProvider = 'model-host-embed:old-space'
  deps.queryEmbedding = deps.indexEmbedding = Array.from({ length: 2048 }, (_, index) => index === 0 ? 1 : 0)
  const store = await freshStore()
  await store.indexTranscript('Old embedding space fixture', { recordingId: 'old-space-source' })
  deps.activeProvider = 'local-onnx-embed'
  deps.execution = 'local'
  deps.embedCalls = []
  await expect(store.searchEmbeddingIndexIssue()).resolves.toContain('cannot search the existing index')
  await expect(store.search('query fixture')).rejects.toThrow('cannot search the existing index')
  await expect(store.searchWithinMeeting('missing-meeting', 'query fixture')).rejects.toThrow('cannot search the existing index')
  expect(deps.embedCalls).toEqual([])
})

it('indexes and searches the selected separated space without replacing the earlier partition', async () => {
  deps.activeProvider = 'model-host-embed:old-space'
  deps.queryEmbedding = deps.indexEmbedding = Array.from({ length: 2048 }, (_, index) => index === 0 ? 1 : 0)
  const store = await freshStore()
  await store.indexTranscript('Older version of the embedding space fixture', { recordingId: 'shared-recording' })
  deps.execution = 'remote'
  deps.activeProvider = 'model-host-embed:current-space'
  await store.indexTranscript('Current version of the embedding space fixture', { recordingId: 'shared-recording' })
  const results = await store.search('fixture')
  expect(results.map(result => result.document.metadata.embedProvider)).toEqual(['model-host-embed:current-space'])
  const rows = dbInstance!.exec(
    "SELECT DISTINCT embed_provider FROM vector_embeddings WHERE recording_id='shared-recording' ORDER BY embed_provider"
  )
  expect(rows[0].values).toEqual([['model-host-embed:current-space'], ['model-host-embed:old-space']])
  expect(deps.embedCalls.at(-1)?.opts).toMatchObject({
    purpose: 'query', expectedProviderId: 'model-host-embed:current-space', expectedExecution: 'remote',
  })
})

it('loads a compatible persisted partition for the first strict query before background startup', async () => {
  deps.activeProvider = 'model-host-embed:qualified-space'
  deps.queryEmbedding = deps.indexEmbedding = Array.from({ length: 2048 }, (_, index) => index === 0 ? 1 : 0)
  const writer = await freshStore()
  await writer.indexTranscript('A fixture already stored in the selected space.', { recordingId: 'restored-source' })
  deps.execution = 'remote'
  const cold = createStore()
  await expect(cold.search('fixture')).resolves.toHaveLength(1)
  expect(deps.embedCalls.at(-1)?.opts).toMatchObject({
    purpose: 'query', expectedProviderId: 'model-host-embed:qualified-space', expectedExecution: 'remote',
  })
})

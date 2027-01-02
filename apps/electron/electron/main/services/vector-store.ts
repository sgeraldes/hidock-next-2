/**
 * Vector Store Service
 * Simple in-memory vector store with SQLite persistence for meeting transcript embeddings
 */

import { getDatabase, getDatabasePath, isRecordingProcessable, queryOne, runMany, acquireOrganizationCheckpointBudget } from './database'
import { dirname, join } from 'path'
import { existsSync, unlinkSync } from 'fs'
import {
  markVectorStartupFailed,
  markVectorStartupLoading,
  markVectorStartupReady,
  updateVectorStartupProgress,
} from './vector-startup-state'
import {
  cancelVectorCacheWrites,
  createVectorWorkBudget,
  readVectorCacheAsync,
  waitForVectorCacheWrites,
  writeVectorCacheAsync,
  VECTOR_CACHE_FILENAME,
} from './vector-cache'
import {
  filterEligibleRecordingIds,
  filterEligibleProvenanceRows,
  isRecordingEligible
} from './recording-eligibility'
import { getEmbeddingsService } from './embeddings'
import { HOST_EMBED_BATCH_BYTES, HOST_EMBED_BATCH_CHUNKS } from './brains/model-host-embed-brain'
import { ragSettings } from './rag-settings'
import { isIncrementalSearchRefreshEnabled } from './search-refresh-policy'
import {
  SEARCH_EMBEDDING_DIMENSIONS,
  searchEmbeddingExecution,
  SearchEmbeddingIndexError,
  unavailableSearchEmbedding,
} from './search-embedding-policy'
import { yieldToEventLoop, mainThreadBudget } from './event-loop'

// 2026-10-04: 1024-row metadata scans kept the copied-library restore's
// longest stretch at 40 ms without the timer overhead of 128-row scans.
const RESTORE_SCAN_BATCH = 1024

function fitHostBatch(batch: number[], chunks: string[]): number[] {
  let bytes = 2 // JSON array brackets
  for (let i = 0; i < batch.length; i++) {
    bytes += Buffer.byteLength(JSON.stringify(chunks[batch[i]]), 'utf8') + (i ? 1 : 0)
    if (bytes > HOST_EMBED_BATCH_BYTES) {
      if (!i) throw new Error('Remote embedding chunk exceeds the request size limit')
      return batch.slice(0, i)
    }
  }
  return batch
}

interface VectorDocument {
  id: string
  /**
   * Chunk text. ABSENT on documents straight out of the index.
   *
   * The boot load holds 237,920 chunks; their text is ~98 MB on disk and ~206 MB
   * as JS strings, resident for the whole session to serve the handful of chunks
   * a search actually returns. It is no longer loaded: `search()`,
   * `searchByMeeting()` and `getChunkNeighbors()` hydrate the documents they are
   * about to hand out, and anything else asks {@link VectorStore.hydrateContent}.
   *
   * Optional ON PURPOSE. Making it `string` and filling in '' would let a
   * consumer that forgot to hydrate read empty text and silently return an
   * answer with no evidence in it. As `string | undefined`, the compiler stops
   * at every read and forces the decision.
   */
  content?: string
  /** Float32Array for DB-loaded docs (zero-copy view, no 338M-value boxing);
   *  float32 views for freshly indexed transcripts too; number[] remains accepted
   *  for single-document callers. Both are indexable array-likes. */
  embedding: number[] | Float32Array
  metadata: {
    meetingId?: string
    recordingId?: string
    chunkIndex: number
    timestamp?: string
    subject?: string
    /**
     * Non-transcript origin of the chunk (e.g. 'image' for a screenshot capture).
     * Absent/undefined for the legacy meeting-transcript chunks. Lets RAG label
     * an image-capture excerpt as "[Screenshot: …]" instead of "[Meeting: …]".
     */
    sourceType?: string
    /** knowledge_capture id backing this chunk, so a citation can link the source. */
    captureId?: string
    /**
     * PROVIDER PARTITION — the brain that embedded this chunk ('gemini-api',
     * 'local-onnx-embed', 'ollama'). Cosine scores are only comparable WITHIN
     * a partition: search() filters to the ACTIVE provider's partition so a
     * provider switch can never silently zero retrieval (2026-07 incident:
     * a dim/provider mismatch made every score 0 with zero user signal).
     * Undefined ⇒ legacy/unknown provenance ⇒ never served (fail-closed).
     */
    embedProvider?: string
    /** Embedding dimension, stamped at insert (integrity cross-check). */
    embedDims?: number
  }
}

/**
 * Persist an embedding as a compact binary Float32 BLOB (4 bytes/dimension)
 * rather than a JSON text array (~13 bytes/dimension). For the 3072-dim vectors
 * this app stores that is a ~3x size reduction and was the fix for the P0 where
 * vector_embeddings alone reached 1.7 GB and crashed the database (schema v36).
 */
function embeddingToBlob(embedding: number[] | Float32Array): Buffer {
  return Buffer.from(new Float32Array(embedding).buffer)
}

/**
 * Decode a stored embedding back to a float vector. Accepts the binary Float32
 * BLOB (Buffer/Uint8Array, current format) and legacy JSON text (rows written
 * before the v36 migration, or not yet compacted). Returns [] on anything
 * unparseable so a single bad row can never break RAG load.
 *
 * PERF (boot load): the BLOB path returns a Float32Array VIEW over the source
 * buffer — NOT a boxed JS number[]. At 110k × 3072-dim, Array.from() allocated
 * ~338M boxed numbers (multi-second GC churn — the dominant boot freeze).
 */
function blobToEmbedding(value: unknown): number[] | Float32Array {
  if (value == null) return []
  if (typeof value === 'string') {
    try {
      const arr = JSON.parse(value)
      return Array.isArray(arr) ? (arr as number[]) : []
    } catch {
      return []
    }
  }
  const bytes =
    value instanceof Uint8Array ? value : Buffer.isBuffer(value) ? (value as Buffer) : null
  if (!bytes) return []
  // Copy into a standalone Float32Array (the sql.js row buffer is transient).
  return new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + Math.floor(bytes.byteLength / 4) * 4))
}

interface SearchResult {
  document: VectorDocument
  score: number
}

/** One slice of the eligible corpus — see {@link VectorStore.getDocumentPage}. */
interface DocumentPage {
  /** Eligible documents in the whole corpus, not in this page. */
  total: number
  /** The offset actually served, after clamping into [0, total]. */
  offset: number
  /** The page size actually served. */
  limit: number
  /**
   * The corpus revision this page was cut from. It changes whenever a document
   * is added or removed, which is what shifts the offsets a caller is paging
   * by; a caller comparing it across pages can tell that its traversal spans a
   * changed corpus instead of silently skipping or repeating a row.
   */
  revision: number
  /** Shallow copies of the page's documents, hydrated. */
  documents: VectorDocument[]
}

// Cosine similarity between two vectors (any indexable array-like)
function cosineSimilarity(a: number[] | Float32Array, b: number[] | Float32Array): number {
  if (a.length !== b.length) return 0

  let dotProduct = 0
  let normA = 0
  let normB = 0

  for (let i = 0; i < a.length; i++) {
    dotProduct += a[i] * b[i]
    normA += a[i] * a[i]
    normB += b[i] * b[i]
  }

  const denominator = Math.sqrt(normA) * Math.sqrt(normB)
  return denominator === 0 ? 0 : dotProduct / denominator
}

// Split text into chunks for embedding
function chunkText(text: string, chunkSize = 500, overlap = 50): string[] {
  const chunks: string[] = []
  const sentences = text.split(/[.!?]+/).filter((s) => s.trim().length > 0)

  let currentChunk = ''

  for (const sentence of sentences) {
    const trimmed = sentence.trim()
    if (currentChunk.length + trimmed.length > chunkSize && currentChunk.length > 0) {
      chunks.push(currentChunk.trim())
      // Keep overlap from end of previous chunk
      const words = currentChunk.split(' ')
      const overlapWords = words.slice(-Math.ceil(overlap / 10))
      currentChunk = overlapWords.join(' ') + ' ' + trimmed
    } else {
      currentChunk += (currentChunk.length > 0 ? '. ' : '') + trimmed
    }
  }

  if (currentChunk.trim().length > 0) {
    chunks.push(currentChunk.trim())
  }

  // A punctuation-free source can exceed the remote model input bound even
  // when the configured target chunk size is small. Preserve every character.
  return chunks.flatMap(chunk => {
    const pieces: string[] = []
    for (let start = 0; start < chunk.length;) {
      let end = Math.min(start + 16000, chunk.length)
      if (end < chunk.length && /[\uD800-\uDBFF]/.test(chunk[end - 1])) end--
      pieces.push(chunk.slice(start, end)); start = end
    }
    return pieces
  })
}

/** Diversity reranking knobs (F5 PixelRAG — see {@link diversifyResults}). */
const DIVERSITY_CANDIDATE_MIN = 20
const DIVERSITY_CANDIDATE_FACTOR = 4
const MAX_CHUNKS_PER_CAPTURE = 2

/**
 * Light, deterministic diversity reranking over a score-sorted result list
 * (no LLM, O(candidates)). Raw cosine top-K over the shared corpus lets a few
 * near-duplicate screenshot descriptions consume the whole context window, so:
 *
 *  - a larger candidate set is considered (topK*4, min 20);
 *  - image-capture chunks are capped at {@link MAX_CHUNKS_PER_CAPTURE} per
 *    capture (near-identical chunks of one screenshot never stack);
 *  - when BOTH modalities are among the candidates, ceil(topK/2) slots are
 *    reserved for transcript chunks (images take at most topK - ceil(topK/2));
 *  - if the caps leave slots unfilled (e.g. transcripts are scarce), the
 *    best-scoring skipped chunks fill them, so topK results still come back.
 *
 * Pure-transcript queries are unchanged: with no image chunks in the candidate
 * set every cap is a no-op and the raw top-K order is returned.
 */
function diversifyResults(sorted: SearchResult[], topK: number): SearchResult[] {
  const candidates = sorted.slice(0, Math.max(topK * DIVERSITY_CANDIDATE_FACTOR, DIVERSITY_CANDIDATE_MIN))
  const hasTranscript = candidates.some((r) => r.document.metadata.sourceType !== 'image')
  const hasImage = candidates.some((r) => r.document.metadata.sourceType === 'image')
  if (!hasImage) return candidates.slice(0, topK)

  const maxImageSlots = hasTranscript ? Math.max(1, topK - Math.ceil(topK / 2)) : topK

  const selected: SearchResult[] = []
  const skipped: SearchResult[] = []
  const perCapture = new Map<string, number>()
  let imageCount = 0

  for (const result of candidates) {
    if (selected.length >= topK) break
    const meta = result.document.metadata
    if (meta.sourceType === 'image') {
      const captureKey = meta.captureId ?? meta.recordingId ?? result.document.id
      const captureCount = perCapture.get(captureKey) ?? 0
      if (imageCount >= maxImageSlots || captureCount >= MAX_CHUNKS_PER_CAPTURE) {
        skipped.push(result)
        continue
      }
      perCapture.set(captureKey, captureCount + 1)
      imageCount++
    }
    selected.push(result)
  }

  // Fill any slots the caps left open with the best skipped candidates so the
  // caller still receives topK results when the corpus allows.
  for (const result of skipped) {
    if (selected.length >= topK) break
    selected.push(result)
  }

  selected.sort((a, b) => b.score - a.score)
  return selected
}

class VectorStore {
  private indexing = new Set<string>()

  getActiveIndexCount(): number { return this.indexing.size }
  private documents: Map<string, VectorDocument> = new Map()
  private initialized = false
  private restoredProvider: string | null | undefined
  private partitionReload: Promise<void> | null = null
  private schemaReady = false
  private initialization: Promise<void> | null = null
  private labelRepair: Promise<void> | null = null
  private cacheWrite: Promise<void> | null = null

  /** Drain initialization and its deferred cache write before closing owned resources. */
  async waitForIdle(): Promise<void> {
    await this.partitionReload
    await this.initialization
    await this.cacheWrite
  }

  async initialize(onProgress?: (loaded: number, total: number) => void): Promise<void> {
    if (this.initialized) { await this.ensureActivePartition(); return }
    if (!this.initialization) {
      markVectorStartupLoading()
      const reportProgress = (loaded: number, total: number): void => {
        updateVectorStartupProgress(loaded, total)
        onProgress?.(loaded, total)
      }
      this.initialization = this.initializeInternal(reportProgress)
        .then(() => markVectorStartupReady(this.documents.size))
        .catch((error) => {
          markVectorStartupFailed(error)
          throw error
        })
        .finally(() => {
          this.initialization = null
        })
    }
    await this.initialization
  }

  /** Reload only resident state when a previously initialized store changes provider. */
  async ensureActivePartition(): Promise<void> {
    if (this.partitionReload) await this.partitionReload
    if (this.initialization) await this.initialization
    if (!this.initialized) return
    const selected = await getEmbeddingsService().activeProviderId()
    if (selected === this.restoredProvider) return
    if (!this.partitionReload) {
      this.partitionReload = (async () => {
        cancelVectorCacheWrites(this.vectorCachePath())
        await this.cacheWrite
        this.documents = new Map()
        this.cacheBuffers = null
        this.partitionArena = null
        this.stableOrderCache = null
        this.corpusRevision++
        this.initialized = false
        await this.initialize()
        if (await getEmbeddingsService().activeProviderId() !== this.restoredProvider) {
          throw new Error('Embedding route changed during partition restore')
        }
      })().finally(() => { this.partitionReload = null })
    }
    await this.partitionReload
  }

  private async initializeInternal(onProgress?: (loaded: number, total: number) => void): Promise<void> {
    if (this.initialized) return

    this.ensureSchema(false)
    this.labelRepair = this.backfillProviderLabelsYielding()
    try {
      await this.labelRepair
      // Provider-scoped absence queries are safe only after legacy labels exist.
      this.schemaReady = true
    } finally {
      this.labelRepair = null
    }

    const activeProvider = await getEmbeddingsService().activeProviderId()
    this.restoredProvider = activeProvider
    if (!activeProvider) {
      this.initialized = true
      console.warn('[VectorStore] No active embedding provider — semantic index remains empty')
      return
    }

    const t0 = Date.now()
    if (await this.tryLoadFromCache(activeProvider, onProgress)) {
      this.initialized = true
      console.log(
        `Vector store initialized with ${this.documents.size} documents (binary cache, ${Date.now() - t0}ms)`
      )
      return
    }

    await this.loadFromDatabase(activeProvider, onProgress)

    this.initialized = true
    console.log(`Vector store initialized with ${this.documents.size} documents`)
    this.scheduleCacheWrite()
  }

  /**
   * Prepare the vector table without hydrating every embedding into RAM.
   * Boot-time backfills need schema/query access, not a multi-gigabyte in-memory
   * search index. Keeping this seam separate prevents 200k+ vectors from being
   * restored merely to discover there is no missing transcript to index.
   */
  ensureSchema(backfillLabels = true): void {
    if (this.schemaReady) return

    const db = getDatabase()

    db.run(`CREATE TABLE IF NOT EXISTS vector_index_pending (
      recording_id TEXT NOT NULL, embed_provider TEXT NOT NULL,
      PRIMARY KEY(recording_id, embed_provider))`)
    // Older builds could leave pending markers after permanently removing a recording.
    if (queryOne("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'recordings'")) {
      db.run(`DELETE FROM vector_index_pending
        WHERE NOT EXISTS (SELECT 1 FROM recordings WHERE id = vector_index_pending.recording_id)`)
    }

    // Create vector_embeddings table (separate from database.ts embeddings table)
    db.run(`
      CREATE TABLE IF NOT EXISTS vector_embeddings (
        id TEXT PRIMARY KEY,
        content TEXT NOT NULL,
        embedding TEXT NOT NULL,
        meeting_id TEXT,
        recording_id TEXT,
        chunk_index INTEGER,
        timestamp TEXT,
        subject TEXT,
        source_type TEXT,
        capture_id TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      )
    `)

    // Add F5 (PixelRAG) columns to a pre-existing table. This table is owned here
    // (CREATE TABLE IF NOT EXISTS, NOT the database.ts migration runner), so the
    // ALTERs are guarded by a PRAGMA check and stay idempotent on every boot.
    // FAIL-CLOSED: throws when any column is still missing afterwards, so
    // `initialized` is never set on a half-upgraded table (every later INSERT
    // references these columns — a swallowed ALTER failure would silently break
    // ALL indexing for the whole process). A throw here leaves `initialized`
    // false, so the next initialize() call retries the repair.
    this.ensureColumns(db, ['source_type', 'capture_id', 'embed_provider', { name: 'embed_dims', type: 'INTEGER' }])

    // Backfill partition labels for pre-partition rows (see method docs).
    if (backfillLabels) this.backfillProviderLabels(db)

    // Create index for faster lookups
    db.run(`CREATE INDEX IF NOT EXISTS idx_vector_embeddings_meeting ON vector_embeddings(meeting_id)`)
    db.run(`CREATE INDEX IF NOT EXISTS idx_vector_embeddings_recording ON vector_embeddings(recording_id)`)
    db.run(`CREATE INDEX IF NOT EXISTS idx_vector_embeddings_provider_id ON vector_embeddings(embed_provider, id)`)
    // Synchronous callers still complete repair themselves if restore is paused.
    // Schema creation alone must not advertise repaired provider partitions.
    this.schemaReady = backfillLabels
  }

  /** Chunk buffers backing the cache-loaded Float32Array views (kept alive). */
  private cacheBuffers: Buffer[] | null = null

  /**
   * Single contiguous arena backing the DB-loaded Float32Array views, when the
   * partition has a uniform dimension. Every document's `embedding` is a
   * `subarray` into this, so the reference keeps it alive; dropping documents
   * does NOT reclaim its bytes until the whole store is reloaded. That is the
   * intended trade: one ~1 GB allocation instead of 125k fragmenting ones.
   */
  private partitionArena: Float32Array | null = null

  /**
   * Bumped on every add/remove in {@link documents}. It invalidates
   * {@link stableOrderCache} and is handed to callers on a
   * {@link DocumentPage} so they can tell a paging traversal spanned a corpus
   * that changed under them. Incremented per mutation rather than per batch so
   * a future mutation site cannot forget to invalidate.
   */
  private corpusRevision = 0

  /** Memoized {@link documentsInStableOrder} result for one corpus revision. */
  private stableOrderCache: { revision: number; documents: VectorDocument[] } | null = null

  /** True when this boot's embeddings are views over one contiguous arena
   *  rather than per-row allocations (diagnostics/tests). */
  isArenaBacked(): boolean {
    return this.partitionArena !== null
  }

  /**
   * Fill in `content` for the given documents, reading it from SQLite.
   *
   * The index holds no chunk text (see {@link VectorDocument.content}); this is
   * how a caller about to USE documents gets it. Intended for bounded sets —
   * a search's top-K, one meeting's chunks, a chunk's neighbours. Handing it
   * the whole index re-materializes the ~206 MB this change removed, which is
   * a legitimate thing to do deliberately and a bug to do by accident.
   *
   * Returns NEW document objects; the indexed documents are never touched.
   * The first version mutated them in place, which quietly undid the whole
   * change: every hydrated chunk stayed resident in the index for the rest of
   * the session, and one `rag:get-chunks` call put all ~100 MB of text back
   * for good. Callers must use the returned array. A row that no longer
   * exists (deleted between the search and this read) leaves `content`
   * undefined rather than throwing — callers already handle an absent value.
   */
  hydrateContent<T extends { id: string; content?: string }>(docs: T[]): T[] {
    const missing = docs.filter((d) => d.content === undefined)
    if (missing.length === 0) return docs

    const db = getDatabase()
    // Chunked IN(...) — SQLite's default parameter limit is 999, and a caller
    // may legitimately pass more than that (one long meeting's chunks).
    const CHUNK = 500
    const text = new Map<string, string>()
    for (let i = 0; i < missing.length; i += CHUNK) {
      const slice = missing.slice(i, i + CHUNK)
      const placeholders = slice.map(() => '?').join(',')
      const rows = db.exec(
        `SELECT id, content FROM vector_embeddings WHERE id IN (${placeholders})`,
        slice.map((d) => d.id)
      )
      if (rows.length === 0) continue
      for (const row of rows[0].values) {
        text.set(row[0] as string, (row[1] as string | null) ?? '')
      }
    }

    return docs.map((doc) => {
      if (doc.content !== undefined) return doc
      const found = text.get(doc.id)
      // Shallow copy: `embedding` stays a view into the shared arena and
      // `metadata` is shared; only the text lives on the copy.
      return found === undefined ? doc : { ...doc, content: found }
    })
  }

  /** True when this boot's embeddings are zero-copy views over the binary
   *  cache buffer (diagnostics/tests). */
  isCacheBacked(): boolean {
    return this.cacheBuffers !== null
  }

  /**
   * Delete the binary vector cache file. Called on HARD PURGE: the cache
   * holds deleted recordings' embedding vectors on disk, and "permanent
   * deletion" must not leave recoverable vectors behind until the next
   * boot's fingerprint invalidation. The next boot SQL-loads (sans purged
   * rows) and rewrites the cache clean. In-memory docs are unaffected.
   */
  invalidateCache(): void {
    try {
      const path = this.vectorCachePath()
      cancelVectorCacheWrites(path)
      if (existsSync(path)) {
        unlinkSync(path)
        console.log('[VectorStore] Binary vector cache invalidated (hard purge)')
      }
    } catch (e) {
      console.warn('[VectorStore] cache invalidation failed (non-fatal):', e)
    }
  }

  private vectorCachePath(): string {
    return join(dirname(getDatabasePath()), VECTOR_CACHE_FILENAME)
  }

  /**
   * Boot accelerator: load metadata from SQL (no blobs) + embeddings as
   * zero-copy views over the binary cache. Valid ONLY when the live table's
   * provider count matches the cache AND every row id/provider/dimension
   * matches during paged metadata validation — mismatches fall
   * back to the SQL load (false). Unknown-provider rows are unservable by
   * design and excluded from BOTH the cache and its fingerprint.
   */
  private async tryLoadFromCache(
    activeProvider: string,
    onProgress?: (loaded: number, total: number) => void
  ): Promise<boolean> {
    const pause = createVectorWorkBudget()
    const db = getDatabase()
    // Count through the provider index, without reading the multi-GB vector
    // table for a dimensions GROUP BY. Verify dimensions per row below.
    const countRows = db.exec(
      'SELECT COUNT(*) FROM vector_embeddings WHERE embed_provider = ?',
      [activeProvider]
    )
    const liveCount = Number(countRows[0]?.values[0]?.[0] ?? 0)
    if (liveCount === 0) return false

    const cachePath = this.vectorCachePath()
    await waitForVectorCacheWrites(cachePath)
    const cache = await readVectorCacheAsync(cachePath, activeProvider, liveCount)
    if (!cache) return false
    if (cache.rows.length !== liveCount) return false

    const BATCH = RESTORE_SCAN_BATCH
    const byId = new Map<string, (typeof cache.rows)[number]>()
    for (let start = 0; start < cache.rows.length; start += RESTORE_SCAN_BATCH) {
      for (const row of cache.rows.slice(start, start + RESTORE_SCAN_BATCH)) byId.set(row.id, row)
      await pause()
    }
    let loaded = 0
    let afterId = ''
    let matched = 0
    for (;;) {
      const rows = db.exec(
        // `content` is NOT selected — see the VectorDocument.content docs. The
        // cache path skipped it too and still paid for it here.
        `SELECT id, meeting_id, recording_id, chunk_index, timestamp, subject, source_type, capture_id, embed_provider, embed_dims
         FROM vector_embeddings
         WHERE embed_provider = ? AND embed_dims IS NOT NULL AND id > ?
         ORDER BY id
         LIMIT ?`,
        [activeProvider, afterId, BATCH]
      )
      if (rows.length === 0 || rows[0].values.length === 0) break
      for (const row of rows[0].values) {
        const id = row[0] as string
        const cached = byId.get(id)
        if (!cached || cached.provider !== row[8] || cached.dims !== row[9]) {
          // Table changed between the fingerprint and the row scan — do not
          // serve a half-fresh store; fall back to the authoritative SQL load.
          this.documents.clear()
          this.corpusRevision++
          return false
        }
        this.corpusRevision++
        this.documents.set(id, {
          id,
          embedding: cached.vector,
          metadata: {
            meetingId: (row[1] as string | undefined) || undefined,
            recordingId: (row[2] as string | undefined) || undefined,
            chunkIndex: row[3] as number,
            timestamp: (row[4] as string | undefined) || undefined,
            subject: (row[5] as string | undefined) || undefined,
            sourceType: (row[6] as string | undefined) || undefined,
            captureId: (row[7] as string | undefined) || undefined,
            embedProvider: cached.provider,
            embedDims: cached.dims,
          },
        })
        matched++
      }
      loaded += rows[0].values.length
      afterId = rows[0].values[rows[0].values.length - 1][0] as string
      onProgress?.(Math.min(loaded, cache.rows.length), cache.rows.length)
      await pause()
      if (rows[0].values.length < BATCH) break
    }
    if (matched !== cache.rows.length) {
      this.documents.clear()
      this.corpusRevision++
      return false
    }
    this.cacheBuffers = cache.buffers
    return true
  }

  /**
   * Persist the binary cache for the next boot without monopolizing Electron's
   * main event loop. Unknown-provider rows are excluded (unservable by design).
   */
  private scheduleCacheWrite(): void {
    this.cacheWrite = (async () => {
      await new Promise((resolve) => setImmediate(resolve))
      try {
        const documents = this.documents
        const revision = this.corpusRevision
        function* cacheDocuments() {
          for (const document of documents.values()) {
            if (!document.metadata.embedProvider || !document.metadata.embedDims) continue
            yield {
              id: document.id,
              embedding: document.embedding,
              provider: document.metadata.embedProvider,
              dims: document.metadata.embedDims,
            }
          }
        }
        const { totalCount } = await writeVectorCacheAsync(this.vectorCachePath(), cacheDocuments(), () => this.corpusRevision === revision && this.documents === documents)
        console.log(`[VectorStore] Binary vector cache written (${totalCount} rows)`)
      } catch (e) {
        console.warn('[VectorStore] Binary vector cache write failed (next boot uses the SQL load):', e)
      }
    })()
  }

  /**
   * Stamp embed_provider / embed_dims on rows written before the provider
   * partition existed. Dimension implies provider for every model this app
   * has ever used: 3072 ⇒ gemini-api (gemini-embedding-001), 2048 ⇒
   * local-onnx-embed (Nemotron-3), 768 ⇒ ollama (nomic-embed-text). Rows
   * whose dims match NO known model stay NULL — unknown provenance is never
   * served (fail-closed, same as pre-partition behaviour where they scored 0
   * against every query). Legacy JSON-text rows are dimensioned in JS.
   * Idempotent: only NULL rows are touched.
   */
  private backfillProviderLabels(db: ReturnType<typeof getDatabase>): void {
    // Cheap NULL probe first: after the first post-partition boot these UPDATEs
    // are no-ops, but an unconditional UPDATE still full-scans every blob
    // (~1.3 GB at 110k rows) on EVERY boot.
    const pendingRes = db.exec(
      'SELECT COUNT(*) FROM vector_embeddings WHERE embed_dims IS NULL OR embed_provider IS NULL'
    )
    const pending = pendingRes.length > 0 ? (pendingRes[0].values[0][0] as number) : 0
    if (pending === 0) return
    console.log(`[VectorStore] Backfilling provider labels on ${pending} pre-partition rows…`)
    db.run(
      "UPDATE vector_embeddings SET embed_dims = LENGTH(embedding) / 4 WHERE embed_dims IS NULL AND typeof(embedding) = 'blob'"
    )
    // Legacy JSON-text rows (pre-v36 format) — parse in JS to get the length.
    const textRows = db.exec(
      "SELECT id, embedding FROM vector_embeddings WHERE embed_dims IS NULL AND typeof(embedding) = 'text'"
    )
    if (textRows.length > 0) {
      for (const [id, raw] of textRows[0].values) {
        const dims = blobToEmbedding(raw).length
        if (dims > 0) {
          db.run('UPDATE vector_embeddings SET embed_dims = ? WHERE id = ?', [dims, id as string])
        }
      }
    }
    const PROVIDER_BY_DIMS: Record<number, string> = {
      3072: 'gemini-api',
      2048: 'local-onnx-embed',
      768: 'ollama',
    }
    for (const [dims, provider] of Object.entries(PROVIDER_BY_DIMS)) {
      db.run('UPDATE vector_embeddings SET embed_provider = ? WHERE embed_provider IS NULL AND embed_dims = ?', [
        provider,
        Number(dims),
      ])
    }
  }

  private async backfillProviderLabelsYielding(): Promise<void> {
    const pause = createVectorWorkBudget()
    const db = getDatabase()
    const providers: Record<number, string> = { 3072: 'gemini-api', 2048: 'local-onnx-embed', 768: 'ollama' }
    let afterRowid: number | null = null
    // 2026-10-04: the NULL-label probe scanned the whole 2.9 GB copy in
    // 4436 ms. Bound rows SCANNED, not just missing labels returned; an empty
    // repair pass must yield too. Fetch vector bytes only for missing dims.
    for (;;) {
      const rows = db.exec(
        `SELECT id, embed_provider, embed_dims,
                CASE WHEN embed_dims IS NULL THEN embedding ELSE NULL END, rowid
           FROM vector_embeddings ${afterRowid === null ? '' : 'WHERE rowid > ?'}
          ORDER BY rowid LIMIT ?`,
        afterRowid === null ? [RESTORE_SCAN_BATCH] : [afterRowid, RESTORE_SCAN_BATCH]
      )[0]?.values ?? []
      if (rows.length === 0) break
      let repairs = 0
      for (const [id, provider, storedDims, raw] of rows) {
        let dims = storedDims as number | null
        if (dims === null) {
          if (raw instanceof Uint8Array) dims = Math.floor(raw.byteLength / 4)
          else {
            const parsed = blobToEmbedding(raw).length
            if (parsed > 0) dims = parsed
          }
        }
        const label = provider ?? (dims === null ? null : providers[dims] ?? null)
        if (dims !== storedDims || label !== provider) {
          // A writer may replace labels while this materialized page yields.
          // Only repair the values we read, preserving the writer's fresh labels.
          db.run('UPDATE vector_embeddings SET embed_dims = ?, embed_provider = ? WHERE id = ? AND embed_dims IS ? AND embed_provider IS ?', [dims, label, id, storedDims, provider])
          // Legacy repairs include synchronous commits, unlike metadata reads.
          // Give IPC a turn after at most 128 writes within the scanned page.
          if (++repairs % 128 === 0) await pause()
        }
      }
      afterRowid = rows[rows.length - 1][4] as number
      await pause()
      if (rows.length < RESTORE_SCAN_BATCH) break
    }
  }

  /**
   * Idempotently add nullable TEXT columns to vector_embeddings, FAIL-CLOSED.
   *
   * Each ALTER is guarded by a PRAGMA check (a re-run or a DB created with the
   * column already present is a no-op — matches the database-migrations rule for
   * guarded ALTERs). After the repairs the column list is RE-READ and, if any
   * required column is still absent, this THROWS so initialize() fails before
   * setting `initialized` and can retry later. Per-column idempotence also makes
   * a partial upgrade (one of two ALTERs failed) recoverable: the next attempt
   * only adds the column that is still missing.
   */
  private ensureColumns(db: ReturnType<typeof getDatabase>, columns: Array<string | { name: string; type: string }>): void {
    const readColumns = (): string[] => {
      const info = db.exec('PRAGMA table_info(vector_embeddings)')
      return info.length > 0 ? info[0].values.map((row) => row[1] as string) : []
    }

    const specs = columns.map((c) => (typeof c === 'string' ? { name: c, type: 'TEXT' } : c))
    const existing = readColumns()
    for (const spec of specs.filter((c) => !existing.includes(c.name))) {
      try {
        db.run(`ALTER TABLE vector_embeddings ADD COLUMN ${spec.name} ${spec.type}`)
      } catch (e) {
        // Logged for diagnosis; the verification below decides pass/fail so a
        // transient error on one column cannot leave a silent partial upgrade.
        console.error(`[VectorStore] ALTER ADD COLUMN ${spec.name} failed:`, e)
      }
    }

    // Verification — fail closed if the table still lacks a required column.
    const after = readColumns()
    const stillMissing = specs.map((c) => c.name).filter((c) => !after.includes(c))
    if (stillMissing.length > 0) {
      throw new Error(
        `[VectorStore] vector_embeddings is missing required column(s) after repair: ${stillMissing.join(', ')}. ` +
          'Initialization aborted so it can be retried; indexing would otherwise fail on every insert.'
      )
    }
  }

  /**
   * Column order for the partition load. Explicit rather than `SELECT *` so the
   * per-row index lookup is a constant, and so adding a column to the table
   * never silently widens what boot pulls into RAM.
   */
  private static readonly LOAD_COLUMNS = [
    'id',
    'embedding',
    'meeting_id',
    'recording_id',
    'chunk_index',
    'timestamp',
    'subject',
    'source_type',
    'capture_id',
    'embed_provider',
    'embed_dims'
  ] as const

  private async loadFromDatabase(
    activeProvider: string,
    onProgress?: (loaded: number, total: number) => void
  ): Promise<void> {
    const pause = createVectorWorkBudget()
    const db = getDatabase()
    // The row count sizes the arena and the
    // dimension makes every row's offset arithmetic, not a per-row allocation.
    // MIN/MAX disagree only on a corrupt partition, which falls back below.
    // 2026-10-04: COUNT/MIN/MAX held the loop for 5137 ms on the backup.
    // Preserve SQLite's NULL-ignoring aggregates, but page the dimension read.
    let total = 0
    let minDims: number | null = null
    let maxDims: number | null = null
    let statsAfterId: string | null = null
    for (;;) {
      const rows = db.exec(
        `SELECT id, embed_dims FROM vector_embeddings
          WHERE embed_provider = ? AND id IS NOT NULL ${statsAfterId === null ? '' : 'AND id > ?'}
          ORDER BY id LIMIT ?`,
        statsAfterId === null ? [activeProvider, RESTORE_SCAN_BATCH] : [activeProvider, statsAfterId, RESTORE_SCAN_BATCH]
      )[0]?.values ?? []
      if (rows.length === 0) break
      // Never reuse the first-page sentinel or a stalled cursor, even if a
      // malformed database adapter returns rows outside the keyset predicate.
      const nextStatsId = rows[rows.length - 1][0]
      if (typeof nextStatsId !== 'string' || (statsAfterId !== null && nextStatsId === statsAfterId)) {
        throw new Error('[VectorStore] Statistics paging cursor did not advance')
      }
      total += rows.length
      for (const [, value] of rows) {
        if (value === null) continue
        const dims = value as number
        minDims = minDims === null ? dims : Math.min(minDims, dims)
        maxDims = maxDims === null ? dims : Math.max(maxDims, dims)
      }
      statsAfterId = nextStatsId
      await pause()
      if (rows.length < RESTORE_SCAN_BATCH) break
    }

    // PERF (the 2026-09 OOM): the previous loader called blobToEmbedding per
    // row, and that does `bytes.buffer.slice(...)` — a FRESH ArrayBuffer for
    // every row. At 125k rows × 2048 dims that is 125k separate ~8 KB native
    // allocations, each with malloc overhead, fragmenting the native heap. The
    // live vectors are ~1 GB; the process was committing 8.4 GB.
    //
    // A uniform partition instead gets ONE contiguous arena and every document
    // holds a `subarray` VIEW into it. Same bytes, one allocation, no
    // fragmentation. A partition with mixed or unknown dimensions keeps the
    // old per-row path — correctness first, and it is the rare case.
    const uniformDims =
      minDims !== null && maxDims !== null && minDims === maxDims && minDims > 0 ? minDims : null
    let arena: Float32Array | null = null
    let arenaOffset = 0
    if (uniformDims !== null && total > 0) {
      try {
        arena = new Float32Array(total * uniformDims)
        this.partitionArena = arena
      } catch (e) {
        // A single allocation this large can fail where many small ones would
        // not. Degrade to the per-row path rather than failing the boot.
        console.warn(
          `[VectorStore] contiguous arena (${total}×${uniformDims}) allocation failed, using per-row load:`,
          e
        )
        arena = null
        this.partitionArena = null
      }
    }

    const cols = VectorStore.LOAD_COLUMNS
    const columnList = cols.join(', ')
    // `content` is deliberately absent — see the VectorDocument.content docs.
    const I = {
      id: 0,
      embedding: 1,
      meetingId: 2,
      recordingId: 3,
      chunkIndex: 4,
      timestamp: 5,
      subject: 6,
      sourceType: 7,
      captureId: 8,
      embedProvider: 9,
      embedDims: 10
    }

    // Batched load with event-loop yields: a single SELECT of 110k+ rows (and
    // the blob→float parse loop) blocks the main process for seconds at boot
    // (BootScheduler SLOW-task warnings). Bound each page to roughly 1.5 MB
    // for 3072-dim vectors rather than copying ~60 MB before each yield.
    const BATCH = 128
    let loaded = 0
    let afterId = ''
    for (;;) {
      const rows = db.exec(
        `SELECT ${columnList} FROM vector_embeddings
         WHERE embed_provider = ? AND id > ?
         ORDER BY id
         LIMIT ?`,
        [activeProvider, afterId, BATCH]
      )
      if (rows.length === 0 || rows[0].values.length === 0) break

      for (const row of rows[0].values) {
        // No intermediate `Record<string, unknown>` per row: the old loader
        // built a throwaway 13-key object 125k times purely to index it by
        // name. Fixed indices read straight off the row tuple.
        const embedding = this.readEmbeddingInto(row[I.embedding], uniformDims, arena, arenaOffset)
        if (embedding.usedArena) arenaOffset += uniformDims as number

        this.corpusRevision++
        this.documents.set(row[I.id] as string, {
          id: row[I.id] as string,
          embedding: embedding.vector,
          metadata: {
            meetingId: (row[I.meetingId] as string | undefined) || undefined,
            recordingId: (row[I.recordingId] as string | undefined) || undefined,
            chunkIndex: row[I.chunkIndex] as number,
            timestamp: (row[I.timestamp] as string | undefined) || undefined,
            subject: (row[I.subject] as string | undefined) || undefined,
            sourceType: (row[I.sourceType] as string | undefined) || undefined,
            captureId: (row[I.captureId] as string | undefined) || undefined,
            embedProvider: (row[I.embedProvider] as string | undefined) || undefined,
            embedDims: (row[I.embedDims] as number | undefined) || undefined
          }
        })
      }

      loaded += rows[0].values.length
      afterId = rows[0].values[rows[0].values.length - 1][I.id] as string
      onProgress?.(Math.min(loaded, total), total)
      await pause()
      if (rows[0].values.length < BATCH) break
    }
  }

  /**
   * Place one stored BLOB into the partition arena and return a view over it.
   *
   * Falls back to the standalone per-row decode when there is no arena, when
   * the arena is full (rows inserted after the COUNT that sized it), or when
   * this row's byte length disagrees with the partition dimension. The caller
   * advances the arena offset only when `usedArena` is true, so a fallback row
   * never leaves a hole or shifts every later row.
   */
  private readEmbeddingInto(
    value: unknown,
    dims: number | null,
    arena: Float32Array | null,
    offset: number
  ): { vector: number[] | Float32Array; usedArena: boolean } {
    if (arena === null || dims === null || offset + dims > arena.length) {
      return { vector: blobToEmbedding(value), usedArena: false }
    }
    const bytes =
      value instanceof Uint8Array ? value : Buffer.isBuffer(value) ? (value as Buffer) : null
    if (!bytes || Math.floor(bytes.byteLength / 4) !== dims) {
      return { vector: blobToEmbedding(value), usedArena: false }
    }
    // Byte-wise copy into the arena, then hand back a view over it.
    //
    // This deliberately does NOT build a Float32Array over the source buffer:
    // Node hands out Buffers carved from a shared pool, so `bytes.byteOffset`
    // is rarely 4-byte aligned and `new Float32Array(buf, offset, dims)` would
    // throw RangeError on most rows. Uint8Array has no alignment requirement,
    // and both sides are little-endian, so the copy is byte-exact.
    const dst = new Uint8Array(arena.buffer, arena.byteOffset + offset * 4, dims * 4)
    dst.set(bytes.subarray(0, dims * 4))
    return { vector: arena.subarray(offset, offset + dims), usedArena: true }
  }

  /**
   * The partition label stamped on newly embedded chunks: the brain the
   * router says WOULD serve embeddings now, with a dims-based inference
   * fallback (the label must never be null for a successfully embedded chunk
   * or the row becomes unservable). A mid-call provider switch can mislabel
   * a batch by one row-set — harmless: the chunk is real and searchable
   * under the partition it is stamped with (scores stay within-model).
   */
  private async activePartitionLabel(dims: number): Promise<string | undefined> {
    const active = await getEmbeddingsService().activeProviderId()
    if (active) return active
    const BY_DIMS: Record<number, string> = { 3072: 'gemini-api', 2048: 'local-onnx-embed', 768: 'ollama' }
    return BY_DIMS[dims]
  }

  async addDocument(
    content: string,
    metadata: VectorDocument['metadata']
  ): Promise<string | null> {
    const execution = searchEmbeddingExecution()
    const capturedProvider = await getEmbeddingsService().activeProviderId()
    if (execution && !capturedProvider) throw unavailableSearchEmbedding(execution)
    const embedding = await getEmbeddingsService().generateEmbedding(content, {
      expectedProviderId: capturedProvider, ...(execution ? { expectedExecution: execution } : {})
    })
    if (!embedding) {
      console.error('Failed to generate embedding for document')
      return null
    }

    const partition = capturedProvider ?? await this.activePartitionLabel(embedding.length)
    const id = `${metadata.recordingId || 'doc'}_${metadata.chunkIndex}_${partition ?? 'unknown'}_${Date.now()}`

    const doc: VectorDocument = {
      id,
      // No `content`: the in-memory index does not hold chunk text (see
      // VectorDocument.content). Keeping it here only for freshly inserted
      // rows would make a backfill re-accumulate exactly what the boot load
      // stopped holding — a 125k-chunk reindex would end at the old figure.
      // The text is in the row being written a few lines below.
      embedding,
      metadata: { ...metadata, embedProvider: partition, embedDims: embedding.length }
    }

    // Store in memory
    this.corpusRevision++
    this.documents.set(id, doc)

    // Persist to database
    const db = getDatabase()
    db.run(
      `INSERT OR REPLACE INTO vector_embeddings
       (id, content, embedding, meeting_id, recording_id, chunk_index, timestamp, subject, source_type, capture_id, embed_provider, embed_dims)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        content,
        embeddingToBlob(embedding),
        metadata.meetingId || null,
        metadata.recordingId || null,
        metadata.chunkIndex,
        metadata.timestamp || null,
        metadata.subject || null,
        metadata.sourceType || null,
        metadata.captureId || null,
        partition ?? null,
        embedding.length
      ]
    )

    return id
  }

  async indexTranscript(
    transcript: string,
    metadata: {
      meetingId?: string
      recordingId?: string
      timestamp?: string
      subject?: string
      /** Tags every chunk with a non-transcript origin (e.g. 'image' for a screenshot). */
      sourceType?: string
      /** knowledge_capture id backing the source, carried onto every chunk. */
      captureId?: string
      /**
       * RE-1 (Codex adversarial re-review round 2) — optional eligibility gate
       * re-checked AFTER embeddings are generated (an async await) and
       * immediately BEFORE the synchronous write loop. Returns false ⇒ the
       * caller's recording became ineligible (hard purge / trash / personal)
       * while embeddings ran, so nothing is persisted (returns 0). Not stored on
       * any chunk's metadata.
       */
      signal?: AbortSignal
      shouldPersist?: () => boolean
      /**
       * ADV41-2 (round-43) — PRE-PROVIDER eligibility gate. `shouldPersist`
       * above runs only AFTER the embeddings await (post-provider), so it can
       * block the WRITE but cannot un-send content to the external embeddings
       * provider. This callback is invoked in the SAME synchronous step
       * IMMEDIATELY BEFORE the embeddings provider call; returning false ⇒
       * indexTranscript returns 0 WITHOUT calling the provider. Every caller
       * whose recording can become excluded mid-run should pass it (the boot
       * backfill does). Not stored on any chunk's metadata.
       */
      shouldGenerate?: () => boolean
      expectedProviderId?: string
      explicitRefresh?: boolean
      maxBatches?: number
      onBatchCommitted?: (chunks: number) => void
    }
  ): Promise<number> {
    if (!metadata.explicitRefresh && !isIncrementalSearchRefreshEnabled()) return 0
    const execution = searchEmbeddingExecution()
    await this.ensureActivePartition()
    this.ensureSchema()
    // Destructure the gates out so they never land on a stored chunk's metadata.
    const { shouldPersist, shouldGenerate, signal, expectedProviderId, explicitRefresh, maxBatches, onBatchCommitted, ...chunkMeta } = metadata
    if (signal?.aborted) return 0
    // Check if already indexed FOR THE ACTIVE PROVIDER'S PARTITION. Chunks
    // embedded by another provider do NOT count — that is exactly the
    // provider-switch reindex path (the same recording gets a second set of
    // chunks under the new partition; the old set stays as the backup).
    const partitionProvider = await getEmbeddingsService().activeProviderId()
    if (execution && !partitionProvider) throw unavailableSearchEmbedding(execution)
    if (!explicitRefresh && !isIncrementalSearchRefreshEnabled()) return 0
    if (expectedProviderId && partitionProvider !== expectedProviderId) throw new Error('Embedding route changed')
    const { chunkSize, chunkOverlap } = ragSettings()
    const chunks = chunkText(transcript, chunkSize, chunkOverlap)
    const db = getDatabase()
    const claim = chunkMeta.recordingId && partitionProvider
      ? JSON.stringify([chunkMeta.recordingId, partitionProvider])
      : null
    if (claim && this.indexing.has(claim)) {
      throw new Error('This recording is already being indexed. Retry after the current indexing request finishes.')
    }
    // Small WAL checkpoints for the whole recording: every batch and the
    // pending-marker writes commit between them (PR #175).
    const release = acquireOrganizationCheckpointBudget()
    if (claim) this.indexing.add(claim)
    try {
      // Check actual chunk text as well as index: an interrupted or edited transcript
      // must not become complete merely because one old chunk exists.
      const rows = chunkMeta.recordingId && partitionProvider ? db.exec(
        'SELECT id, chunk_index, content FROM vector_embeddings WHERE recording_id=? AND embed_provider=?',
        [chunkMeta.recordingId, partitionProvider])[0]?.values || [] : []
      const saved = new Set<number>()
      for (const row of rows) if (chunks[Number(row[1])] === row[2]) saved.add(Number(row[1]))
      const missing = chunks.map((_, index) => index).filter(index => !saved.has(index))
      if (missing.length && chunkMeta.recordingId && partitionProvider) {
        db.run('INSERT OR IGNORE INTO vector_index_pending VALUES (?, ?)', [chunkMeta.recordingId, partitionProvider])
      }
      let indexed = 0
      let recordingArena: { dims: number; values: Float32Array; used: number } | undefined
      const checkpoint = mainThreadBudget('VectorIndex')
      // Persist bounded batches. A failed later batch resumes at the first missing
      // chunk instead of regenerating vectors that already reached SQLite.
      const remote = partitionProvider?.startsWith('model-host-embed:')
      const batchLimit = remote ? HOST_EMBED_BATCH_CHUNKS : 4
      let batches = 0
      while (indexed < missing.length) {
        if (!explicitRefresh && !isIncrementalSearchRefreshEnabled()) return indexed
        if (maxBatches !== undefined && batches >= maxBatches) return indexed
        const candidates = missing.slice(indexed, indexed + batchLimit)
        const batch = remote ? fitHostBatch(candidates, chunks) : candidates
        // ADV41-2 (round-43) — PRE-PROVIDER gate, adjacent to the provider call with
        // NO await between here and generateEmbeddings. A top-of-function or batch
        // snapshot is defeated when an owner exclusion commits while an EARLIER
        // caller/row was awaiting; re-validate immediately before sending this
        // content to the external embeddings provider. Fail-closed callers return
        // false ⇒ nothing is sent, nothing is persisted (returns 0). Stop aborts
        // the same way.
        if (signal?.aborted || (shouldGenerate && !shouldGenerate())) {
          console.log(
            `[VectorStore] ${chunkMeta.recordingId ?? 'doc'} not eligible — skipping index (pre-provider)`
          )
          return 0
        }

        // ADV42-2 (round-44) — also forward shouldGenerate INTO the embeddings call so
        // the BrainRouter re-checks eligibility before the Gemini PRIMARY and the
        // Ollama FALLBACK embed attempts. The pre-provider guard above only covers
        // the moment before entering the router; if Gemini then fails and the router
        // falls back to Ollama, an exclusion committed during that window must not
        // reach the fallback provider either.
        const embeddings = await getEmbeddingsService().generateEmbeddings(batch.map(index => chunks[index]), {
          shouldGenerate, purpose: 'passage', expectedProviderId: partitionProvider,
          ...(execution ? { expectedExecution: execution } : {}), ...(signal ? { signal } : {})
        })
        // The provider wait is not a main-thread hold.
        checkpoint.reset()

        // RE-1 — re-check eligibility ADJACENT to the write, with no await between
        // here and the synchronous INSERT below. A hard purge that committed
        // while embeddings were generated must not leave orphaned vector rows.
        if (signal?.aborted || (shouldPersist && !shouldPersist())) {
          console.log(`[VectorStore] ${chunkMeta.recordingId ?? 'doc'} no longer eligible — skipping index persist`)
          return 0
        }

        if (await getEmbeddingsService().activeProviderId() !== partitionProvider) throw new Error('Embedding route changed')
        checkpoint.reset()
        const partition = partitionProvider ?? (await this.activePartitionLabel(embeddings.find(Boolean)?.length ?? 0))
        if (signal?.aborted || (shouldPersist && !shouldPersist())) return 0
        // Retain float32 views over one recording-sized arena, not the provider's
        // boxed number arrays nor one buffer per batch: fresh backfills must have
        // the same footprint as restore, and 50,000 small buffers made one major
        // GC hold the main thread for over 100 ms (rag-ingest-responsiveness).
        const dims = embeddings.find(Boolean)?.length ?? 0
        if (!recordingArena || recordingArena.dims !== dims) {
          // Only the chunks this call will index: maxBatches can stop it early.
          const remaining = missing.length - indexed
          const planned = maxBatches === undefined ? remaining : Math.min(remaining, (maxBatches - batches) * batchLimit)
          recordingArena = { dims, values: new Float32Array(dims * planned), used: 0 }
        }
        const arena = recordingArena.values
        let arenaOffset = recordingArena.used
        const added: VectorDocument[] = []
        const pendingRows: unknown[][] = []
        const replaced: string[] = []
        for (let batchIndex = 0; batchIndex < batch.length; batchIndex++) {
          const i = batch[batchIndex]
          const generated = embeddings[batchIndex]
          if (!generated) throw new Error('Embedding provider omitted a requested chunk')
          if (generated.length !== dims) throw new Error('Embedding provider returned mixed dimensions for one recording')
          arena.set(generated, arenaOffset)
          const embedding = arena.subarray(arenaOffset, arenaOffset + generated.length)
          arenaOffset += generated.length

          // The partition is part of the id: the same recording+chunk indexed
          // under two providers must NEVER collide (INSERT OR REPLACE would
          // silently overwrite the other partition's row).
          const id = `${chunkMeta.recordingId || 'doc'}_${i}_${partition ?? 'unknown'}_${Date.now()}`
          added.push({
            id,
            // No `content` — see addDocument. This is the path a full backfill
            // takes, so holding the text here is exactly what would undo the
            // change: 125k chunks reindexed would rebuild the ~206 MB.
            embedding,
            metadata: { ...chunkMeta, chunkIndex: i, embedProvider: partition, embedDims: embedding.length }
          })
          // Replace a changed chunk only once its new embedding exists.
          for (const row of rows) if (Number(row[1]) === i) replaced.push(String(row[0]))
          pendingRows.push([
            id,
            chunks[i],
            Buffer.from(embedding.buffer, embedding.byteOffset, embedding.byteLength),
            chunkMeta.meetingId || null,
            chunkMeta.recordingId || null,
            i,
            chunkMeta.timestamp || null,
            chunkMeta.subject || null,
            chunkMeta.sourceType || null,
            chunkMeta.captureId || null,
            partition ?? null,
            embedding.length
          ])
        }

        // The commit can run a WAL checkpoint (tens of ms with its fsync). Yield
        // first when the turn is already long, so the two holds do not add up,
        // then recheck eligibility beside the write.
        await checkpoint()
        if (signal?.aborted || (shouldPersist && !shouldPersist())) return 0
        // One atomic batch; no await inside this savepoint.
        db.run('SAVEPOINT vector_transcript')
        try {
          for (const id of replaced) db.run('DELETE FROM vector_embeddings WHERE id=?', [id])
          // Reuse one native statement for the batch instead of preparing one per chunk.
          runMany(
            `INSERT OR REPLACE INTO vector_embeddings
             (id, content, embedding, meeting_id, recording_id, chunk_index, timestamp, subject, source_type, capture_id, embed_provider, embed_dims)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            pendingRows
          )
          db.run('RELEASE SAVEPOINT vector_transcript')
        } catch (error) {
          db.run('ROLLBACK TO SAVEPOINT vector_transcript')
          db.run('RELEASE SAVEPOINT vector_transcript')
          throw error
        }
        for (const id of replaced) { this.corpusRevision++; this.documents.delete(id) }
        for (const doc of added) { this.corpusRevision++; this.documents.set(doc.id, doc) }
        recordingArena.used = arenaOffset
        indexed += added.length
        batches++
        onBatchCommitted?.(batch.length)
        // Provider adapters may resolve synchronously (local/cache), so a long
        // transcript is many batches in one turn. The shared budget yields once
        // the hold reaches 20 ms instead of paying a timer per batch.
        await checkpoint()
      }
      if (signal?.aborted || (shouldPersist && !shouldPersist())) return 0
      // Remove obsolete tail chunks after the replacement transcript is complete.
      for (const row of rows) if (Number(row[1]) >= chunks.length) {
        db.run('DELETE FROM vector_embeddings WHERE id=?', [row[0]])
        this.documents.delete(String(row[0]))
        this.corpusRevision++
      }

      if (chunkMeta.recordingId && partitionProvider) {
        db.run('DELETE FROM vector_index_pending WHERE recording_id=? AND embed_provider=?', [chunkMeta.recordingId, partitionProvider])
      }
      console.log(`Indexed ${indexed} chunks for transcript`)
      return indexed
    } finally {
      if (claim) this.indexing.delete(claim)
      release()
    }
  }

  /**
   * Round-6 (RE6-1) — THE single choke-point every vector read primitive routes
   * through, so all consumers (global chat, meeting-scoped chat, summarize-
   * Meeting, meeting-scoped findActionItems, the rag:get-chunks chunk viewer)
   * inherit the same fail-closed eligibility policy.
   *
   * ADV23-1 (round-24) — POSITIVE PROVENANCE. Earlier the boundary KEPT any doc
   * that lacked a recordingId ("no recordingId ⇒ keep"). Legacy rows from the
   * removed optional-metadata rag:index-transcript path can carry NEITHER a
   * recordingId NOR a captureId, so they were unassociable — they survived every
   * recording exclusion / hard purge and still reached RAG + rag:get-chunks. A
   * doc is now kept ONLY if it has POSITIVE, resolvable, eligible provenance:
   * its recordingId resolves to an ELIGIBLE recording, OR its captureId resolves
   * to an ELIGIBLE capture. A doc with NEITHER (incl. the legacy neither-id rows)
   * is DROPPED. This is fail-closed and NON-DESTRUCTIVE — the rows stay in the
   * store, they are simply never served (a reindex/purge migration is a separate
   * follow-up). No legitimate doc lacks both: all four main-process indexers set
   * recordingId, and artifacts additionally set captureId (round 17).
   */
  private filterEligibleDocs(docs: VectorDocument[]): VectorDocument[] {
    // ADV11 (round-12) — POSITIVE PROVENANCE RESOLUTION against the DB.
    //
    // Round-11 discriminated recording-backed-ness by `captureId` PRESENCE
    // (`recordingId && !captureId`). That TRUSTED an UNTRUSTED field: the
    // `rag:index-transcript` IPC forwarded renderer-supplied metadata straight
    // into indexTranscript with no runtime stripping (the TS type omitting
    // captureId is compile-time only). A malicious/buggy renderer could index
    // `{recordingId: <excludedId>, captureId: <anything>}` → those chunks skipped
    // the recording allowlist and leaked an excluded recording's content back
    // into search / meeting retrieval / chunk display / the LLM. A doc's
    // `captureId` therefore cannot be a security discriminator.
    //
    // Instead, resolve provenance POSITIVELY: does `recordingId` name a REAL
    // recording row (any state)? Then it is recording-backed and MUST obey the
    // eligibility allowlist — a forged captureId cannot exempt a real excluded
    // recording. If `recordingId` does NOT resolve to a recording, the doc is a
    // genuine artifact ONLY when its `captureId` names an ELIGIBLE
    // knowledge_captures row; otherwise it is a forged chunk, a hard-purged
    // recording orphan, or an EXCLUDED artifact capture and is DROPPED (fail
    // closed). Docs with no `recordingId` are never gated here.
    //
    // ADV16-3 (round-17): the artifact branch previously kept a doc when its
    // captureId merely EXISTED (getExistingCaptureIds). Existence includes
    // soft-deleted + garbage/low-value captures, so excluded pdf/md/txt/image
    // artifact chunks reached global chat / meeting retrieval / chunk display.
    // Require ELIGIBILITY via the shared capture boundary instead of existence —
    // this still subsumes the forged-provenance protection (an ineligible/forged
    // captureId is absent from the eligible set ⇒ dropped) while keeping genuine
    // eligible artifacts (round-11 regression).
    //
    // ADV44 (round-46) — this positive-provenance logic is now the shared
    // {@link filterEligibleProvenanceRows} so the Today briefing's eligible-chunk
    // COUNT derives from the SAME implementation this read boundary uses (no
    // drift between what search serves and what the count claims).
    return filterEligibleProvenanceRows(
      docs,
      (d) => d.metadata.recordingId,
      (d) => d.metadata.captureId
    )
  }

  async searchEmbeddingIndexIssue(): Promise<string | null> {
    const execution = searchEmbeddingExecution()
    if (!execution) return null
    await this.ensureActivePartition()
    const provider = await getEmbeddingsService().activeProviderId()
    try {
      this.hasSearchEmbeddingIndex(provider, execution)
      return null
    } catch (error) {
      if (error instanceof SearchEmbeddingIndexError) return error.message
      throw error
    }
  }

  private hasSearchEmbeddingIndex(activeProvider: string | null, execution: ReturnType<typeof searchEmbeddingExecution>): boolean {
    if (!execution) return true
    if (!activeProvider) throw unavailableSearchEmbedding(execution)
    if (!this.initialized) return false

    for (const doc of this.documents.values()) {
      if (doc.metadata.embedProvider === activeProvider && doc.embedding.length === SEARCH_EMBEDDING_DIMENSIONS) return true
    }
    const hasStoredVectors = this.documents.size > 0 || !!queryOne(
      'SELECT 1 AS present FROM vector_embeddings LIMIT 1'
    )
    if (hasStoredVectors) {
      throw new SearchEmbeddingIndexError(
        'The selected embedding space cannot search the existing index. Index this space in Settings → Embeddings.'
      )
    }
    return false
  }

  async search(query: string, topK = 5, rerank = true): Promise<SearchResult[]> {
    const execution = searchEmbeddingExecution()
    // An explicit query can arrive before the background index restore starts.
    // Load its selected partition before classifying the index as missing.
    if (execution) await this.initialize()
    else await this.ensureActivePartition()
    const activeProvider = await getEmbeddingsService().activeProviderId()
    if (!this.hasSearchEmbeddingIndex(activeProvider, execution)) return []
    const queryEmbedding = await getEmbeddingsService().generateEmbedding(query, {
      purpose: 'query', expectedProviderId: activeProvider, ...(execution ? { expectedExecution: execution } : {})
    })
    if (!queryEmbedding) {
      if (execution) throw new Error('The selected embedding provider could not embed the query.')
      console.error('Failed to generate query embedding')
      return []
    }

    // PROVIDER PARTITION — score only chunks embedded by the ACTIVE provider.
    // Cosine similarity is meaningless ACROSS models (different dims ⇒ 0 by
    // construction; same-dims-different-model ⇒ garbage). Pre-partition this
    // was the silent-dead-RAG failure mode (2026-07: Ollama-embedded queries
    // vs a Gemini-embedded store). Other partitions stay intact as the
    // instant backup when the user switches providers back.
    // Calculate similarity scores over ELIGIBLE docs only (RE6-1 boundary).
    const revision = this.corpusRevision
    const results: SearchResult[] = []
    const candidateLimit = Math.max(topK * DIVERSITY_CANDIDATE_FACTOR, DIVERSITY_CANDIDATE_MIN)
    let page: VectorDocument[] = []
    const scorePage = (): void => {
      for (const doc of this.filterEligibleDocs(page)) {
        const score = cosineSimilarity(queryEmbedding, doc.embedding)
        // Stable insertion preserves the old descending stable-sort order on
        // ties. Diversity only reads this bounded candidate prefix anyway.
        let low = 0, high = results.length
        while (low < high) {
          const middle = (low + high) >>> 1
          if (results[middle].score >= score) low = middle + 1
          else high = middle
        }
        if (low < candidateLimit) {
          results.splice(low, 0, { document: doc, score })
          if (results.length > candidateLimit) results.pop()
        }
      }
      page = []
    }
    let scanned = 0
    let sliceStarted = performance.now()
    for (const doc of this.documents.values()) {
      if (doc.metadata.embedProvider === activeProvider && doc.embedding.length === queryEmbedding.length) page.push(doc)
      if (++scanned % 128 === 0) {
        scorePage()
        // Windows timers can round a zero delay up substantially. Yield on a
        // small time budget, with a scan bound even when scoring is cheap.
        if (performance.now() - sliceStarted >= 4 || scanned % 2048 === 0) {
          await yieldToEventLoop()
          // Do not combine two changing corpus snapshots or iterate newly
          // appended entries indefinitely while indexing runs concurrently.
          if (this.corpusRevision !== revision) return []
          sliceStarted = performance.now()
        }
      }
    }
    scorePage()
    if (await getEmbeddingsService().activeProviderId() !== activeProvider || this.corpusRevision !== revision) return []

    // Sort by score descending, then apply light diversity reranking so a few
    // near-duplicate screenshot descriptions cannot evict all meeting evidence.
    // A privacy change may have committed during any yield. No await separates
    // this final eligibility check from reading the surviving chunk text.
    const eligible = new Set(this.filterEligibleDocs(results.map(r => r.document)))
    const ranked = results.filter(r => eligible.has(r.document))
    const top = rerank ? diversifyResults(ranked, topK) : ranked.slice(0, topK)
    // Hydrate only the survivors: topK is single digits in every caller, so
    // this is a handful of rows read against the ~100 MB the index no longer
    // keeps resident for all 237k chunks. hydrateContent returns copies; the
    // indexed documents stay text-free.
    const hydrated = this.hydrateContent(top.map((r) => r.document))
    return top.map((r, i) => ({ ...r, document: hydrated[i] }))
  }

  /**
   * Index every transcript that has no vector embeddings yet. Runs in the
   * background after startup so the assistant's memory covers the whole
   * knowledge base, not just newly transcribed recordings.
   */
  async backfillMissingTranscripts(): Promise<{ indexed: number; skipped: number }> {
    if (!isIncrementalSearchRefreshEnabled()) return { indexed: 0, skipped: 0 }
    // Waiting preserves bounded restore work and avoids treating legacy rows as
    // missing while the yielding repair has only labelled its first page.
    if (this.labelRepair) await this.labelRepair
    this.ensureSchema()
    const db = getDatabase()
    // PROVIDER PARTITION — "missing" means missing FOR THE ACTIVE PROVIDER.
    // After a provider switch this re-embeds the whole library into the new
    // partition (the old partition is untouched — the instant backup).
    const activeProvider = await getEmbeddingsService().activeProviderId()
    if (!activeProvider) {
      console.log('[VectorStore] Backfill skipped — no usable embedding provider')
      return { indexed: 0, skipped: 0 }
    }
    const stmt = db.prepare(`
      SELECT t.recording_id, r.date_recorded, r.filename
      FROM transcripts t
      LEFT JOIN recordings r ON r.id = t.recording_id
      WHERE COALESCE(r.personal, 0) = 0
        AND r.deleted_at IS NULL
        AND (NOT EXISTS (
          SELECT 1 FROM vector_embeddings v WHERE v.recording_id = t.recording_id AND v.embed_provider = ?
        ) OR EXISTS (
          SELECT 1 FROM vector_index_pending p WHERE p.recording_id = t.recording_id AND p.embed_provider = ?
        ))
    `)
    stmt.bind([activeProvider, activeProvider])
    const rows: Array<{ recording_id: string; date_recorded?: string; filename?: string }> = []
    while (stmt.step()) {
      rows.push(stmt.getAsObject() as never)
    }
    stmt.free()

    // ADV40 sweep (round-42) — route the candidate ids through THE shared
    // fail-closed boundary BEFORE the embeddings provider call. The SELECT above
    // only filters personal/deleted at the recording level, and its LEFT JOIN
    // treats a HARD-PURGED recording's orphaned transcript (r.* all NULL) as
    // eligible — so that content would be sent to the external embeddings
    // provider on boot. filterEligibleRecordingIds additionally excludes
    // value-excluded recordings and, being a positive allowlist, drops
    // hard-purged orphans. Fail-closed: on any lookup error index NOTHING this
    // pass (the RE-1 shouldPersist gate below remains for mid-run transitions).
    // The eligibility lookup is synchronous and costs ~25 us an id: 2,150 ids
    // in one call held the main thread for 55 ms, so it runs in slices.
    const checkpoint = mainThreadBudget('VectorBackfill')
    const eligibleRows: typeof rows = []
    let failClosed = false
    for (let start = 0; start < rows.length && !failClosed; start += 200) {
      await checkpoint()
      const slice = rows.slice(start, start + 200)
      const result = filterEligibleRecordingIds(slice.map((r) => r.recording_id))
      if (result.failClosed) failClosed = true
      else for (const r of slice) if (result.eligible.has(r.recording_id)) eligibleRows.push(r)
    }
    if (failClosed) eligibleRows.length = 0

    let indexed = 0
    let skipped = rows.length - eligibleRows.length
    for (const row of eligibleRows) {
      await checkpoint()
      try {
        // ADV41-2 (round-43) — `eligibleRows` snapshotted eligibility ONCE
        // before the loop. While an EARLIER row's indexTranscript awaited its
        // embeddings, the owner can exclude a LATER row (delete / personal /
        // value-exclude); that row is still in `eligibleRows`. Re-check per row
        // in the SAME synchronous step immediately before the call so an
        // excluded recording is never sent to the embeddings provider.
        if (!isRecordingEligible(row.recording_id)) {
          skipped++
          continue
        }
        const transcript = queryOne<{ full_text: string }>('SELECT full_text FROM transcripts WHERE recording_id = ?', [row.recording_id])
        if (!transcript?.full_text?.trim()) { skipped++; continue }
        const count = await this.indexTranscript(transcript.full_text, {
          recordingId: row.recording_id,
          timestamp: row.date_recorded,
          subject: row.filename,
          // ADV41-2 (round-43) — PRE-PROVIDER gate: re-validated by
          // indexTranscript IMMEDIATELY before the embeddings provider call, so
          // an exclusion committing during THIS row's own chunking window also
          // blocks the send (the per-row check above closes the window opened by
          // PRIOR rows' awaits; this closes the window inside indexTranscript).
          shouldGenerate: () => isRecordingEligible(row.recording_id),
          // P2 (round-3) — post-await defense: a hard purge / trash /
          // mark-personal landing DURING the embeddings await is re-checked
          // adjacent to the write (inside indexTranscript, after embeddings,
          // before the INSERT loop) so nothing orphaned is persisted.
          shouldPersist: () => isRecordingProcessable(row.recording_id)
        }).finally(async () => {
          // Give even cached/failed providers a timer turn. Their wait is not a hold.
          await yieldToEventLoop()
          checkpoint.reset()
        })
        if (count > 0) indexed++
        else skipped++
      } catch (e) {
        skipped++
        console.error(`[VectorStore] Backfill failed for ${row.recording_id}:`, e)
      }
    }
    if (rows.length > 0) {
      console.log(`[VectorStore] Backfill complete: ${indexed} transcripts indexed, ${skipped} skipped (of ${rows.length})`)
    }
    return { indexed, skipped }
  }

  /**
   * Neighbor re-attachment (Cerebras KB lesson): the chunks ADJACENT to a
   * matched chunk (chunkIndex±1, same recording) so an excerpt carries its
   * surrounding conversation. Restricted to the ACTIVE provider's partition
   * (neighbors must come from the same embedding run as the match) and routed
   * through the same eligibility boundary as every other read.
   */
  getChunkNeighbors(recordingId: string, chunkIndexes: Iterable<number>, providerId?: string): VectorDocument[] {
    const wanted = new Set<number>()
    for (const i of chunkIndexes) {
      wanted.add(i - 1)
      wanted.add(i + 1)
    }
    // Bounded by the neighbours of the chunks asked for; callers read the text.
    return this.hydrateContent(
      this.filterEligibleDocs(
        Array.from(this.documents.values()).filter(
          (d) =>
            d.metadata.recordingId === recordingId &&
            wanted.has(d.metadata.chunkIndex) &&
            (!providerId || d.metadata.embedProvider === providerId)
        )
      )
    )
  }

  async searchByMeeting(meetingId: string): Promise<VectorDocument[]> {
    await this.ensureActivePartition()
    // RE6-1 — meeting-scoped reads (meeting chat, summarizeMeeting, meeting-
    // scoped findActionItems) route through the SAME eligibility boundary.
    // PROVIDER PARTITION (see search()) — the re-ranker's query embedding is
    // only comparable within the active provider's model.
    const activeProvider = await getEmbeddingsService().activeProviderId()
    const docs = this.filterEligibleDocs(
      Array.from(this.documents.values()).filter(
        (d) => d.metadata.meetingId === meetingId && d.metadata.embedProvider === activeProvider
      )
    ).sort((a, b) => a.metadata.chunkIndex - b.metadata.chunkIndex)
    // Bounded by one meeting's chunks — the callers read the text.
    return this.hydrateContent(docs)
  }

  /**
   * Score ONE meeting's chunks against a query and return the best `topK`.
   *
   * This lived in rag.ts as a hand-rolled cosine loop over `doc.embedding`,
   * a second implementation of {@link cosineSimilarity} that happened to agree
   * with this one. Scoring belongs next to the vectors: it is the only reason
   * anything outside this file needed to read a raw embedding, and once the
   * vectors move to their own process a caller could not read them anyway.
   *
   * Matches the old rag.ts behaviour exactly, including its fallbacks: a
   * missing query embedding, or a chunk whose dimension disagrees with it,
   * scores 0.5 so the meeting's chunks are still returned in a sensible order
   * rather than disappearing from a meeting-scoped chat.
   */
  async searchWithinMeeting(
    meetingId: string,
    query: string,
    topK = 5,
    tolerateUnavailableEmbedding = true
  ): Promise<SearchResult[]> {
    const execution = searchEmbeddingExecution()
    if (execution) await this.initialize()
    const docs = await this.searchByMeeting(meetingId)
    const activeProvider = docs[0]?.metadata.embedProvider ?? await getEmbeddingsService().activeProviderId()
    if (!this.hasSearchEmbeddingIndex(activeProvider, execution)) return []
    if ((!tolerateUnavailableEmbedding || execution) && !docs.length) return []
    if (execution && !docs.some(doc => doc.embedding.length === SEARCH_EMBEDDING_DIMENSIONS)) {
      throw new SearchEmbeddingIndexError('This meeting has no vectors compatible with the selected embedding space.')
    }
    const queryEmbedding = await getEmbeddingsService().generateEmbedding(query, {
      purpose: 'query', expectedProviderId: activeProvider, ...(execution ? { expectedExecution: execution } : {})
    })

    if (!queryEmbedding) {
      if (!tolerateUnavailableEmbedding || execution) throw new Error('Query embeddings are unavailable')
      return docs.slice(0, topK).map((document) => ({ document, score: 0.5 }))
    }

    if (execution && await getEmbeddingsService().activeProviderId() !== activeProvider) return []
    const compatible = tolerateUnavailableEmbedding && !execution
      ? docs : docs.filter(doc => doc.embedding.length === queryEmbedding.length)
    const scored = compatible.map((document) => ({
      document,
      score:
        document.embedding.length === queryEmbedding.length
          ? cosineSimilarity(queryEmbedding, document.embedding)
          : 0.5
    }))
    scored.sort((a, b) => b.score - a.score)
    return scored.slice(0, topK)
  }

  async deleteByRecording(recordingId: string): Promise<number> {
    const deleted = this.dropByRecordingFromMemory(recordingId)
    const db = getDatabase()
    db.run('DELETE FROM vector_embeddings WHERE recording_id = ?', [recordingId])
    return deleted
  }

  /**
   * Remove one recording's vectors from the live in-memory search corpus only.
   *
   * Transcript editing deletes the persisted rows in the same transaction as
   * the corrected source text, then calls this method after commit. Keeping the
   * memory mutation separate prevents a rolled-back database edit from leaving
   * the running assistant with a different corpus than SQLite.
   */
  dropByRecordingFromMemory(recordingId: string): number {
    let deleted = 0
    for (const [id, doc] of this.documents.entries()) {
      if (doc.metadata.recordingId !== recordingId) continue
      this.documents.delete(id)
      this.corpusRevision++
      deleted++
    }
    return deleted
  }

  /**
   * AI-06 FIX: Update meeting_id for all chunks belonging to a recording
   * Called when AI links a recording to a meeting after transcription
   */
  async updateMeetingIdForRecording(recordingId: string, meetingId: string, meetingSubject?: string): Promise<number> {
    let updated = 0
    const db = getDatabase()

    // Update in-memory documents
    for (const doc of this.documents.values()) {
      if (doc.metadata.recordingId === recordingId) {
        doc.metadata.meetingId = meetingId
        if (meetingSubject) {
          doc.metadata.subject = meetingSubject
        }
        updated++
      }
    }

    // Update in database
    if (meetingSubject) {
      db.run(
        'UPDATE vector_embeddings SET meeting_id = ?, subject = ? WHERE recording_id = ?',
        [meetingId, meetingSubject, recordingId]
      )
    } else {
      db.run(
        'UPDATE vector_embeddings SET meeting_id = ? WHERE recording_id = ?',
        [meetingId, recordingId]
      )
    }

    console.log(`Updated meeting_id for ${updated} vector chunks (recording ${recordingId} -> meeting ${meetingId})`)
    return updated
  }

  getDocumentCount(): number {
    return this.documents.size
  }

  getMeetingCount(): number {
    const meetingIds = new Set<string>()
    for (const doc of this.documents.values()) {
      if (doc.metadata.meetingId) {
        meetingIds.add(doc.metadata.meetingId)
      }
    }
    return meetingIds.size
  }

  /**
   * ADV44-1 (round-46) — the ELIGIBILITY-FILTERED document count for status
   * surfaces (rag:status, Today statistics). getDocumentCount above returns the
   * RAW in-memory corpus size; soft-delete / value-exclude / personal intentionally
   * RETAIN their vector rows (retrieval filters them dynamically), so the raw size
   * over-counts excluded chunks and can make Chat look "ready" with ZERO eligible
   * docs. Route through the SAME fail-closed eligibility boundary search uses
   * ({@link filterEligibleDocs}); a lookup failure yields 0 (fail-closed).
   */
  getEligibleDocumentCount(providerId?: string): number {
    const docs = this.filterEligibleDocs([...this.documents.values()])
    return providerId ? docs.filter((d) => d.metadata.embedProvider === providerId).length : docs.length
  }

  /**
   * ADV44-1 (round-46) — distinct meetings among ELIGIBLE documents only (see
   * {@link getEligibleDocumentCount}). Excluded recordings no longer inflate the
   * displayed meeting count; fail-closed to 0 on any eligibility lookup failure.
   */
  getEligibleMeetingCount(providerId?: string): number {
    const meetingIds = new Set<string>()
    for (const doc of this.filterEligibleDocs([...this.documents.values()]).filter(
      (d) => !providerId || d.metadata.embedProvider === providerId
    )) {
      if (doc.metadata.meetingId) {
        meetingIds.add(doc.metadata.meetingId)
      }
    }
    return meetingIds.size
  }

  getAllDocuments(): VectorDocument[] {
    // RE6-1 — the chunk viewer (rag:get-chunks) and any other consumer of the
    // full document set inherit the fail-closed eligibility boundary here.
    return this.filterEligibleDocs(Array.from(this.documents.values()))
  }

  /**
   * One page of the eligible document set, with chunk text hydrated for THAT
   * PAGE only.
   *
   * The chunk viewer (rag:get-chunks) used to take {@link getAllDocuments} and
   * hydrate all of it: on the 237,920-chunk library that is ~200 MB of strings
   * built per invocation, then serialized over IPC to the renderer. It only
   * ever shows a screenful, so only a screenful is read back.
   *
   * The page carries SHALLOW COPIES, not the index's own documents:
   * {@link hydrateContent} returns copies, so the viewer cannot re-grow the
   * resident chunk text one page at a time until the whole index is back in
   * memory — the exact cost the index stopped paying (see
   * {@link VectorDocument.content}).
   *
   * Eligibility is unchanged: the SAME fail-closed boundary getAllDocuments
   * applies runs over the whole corpus BEFORE the slice, so `total` counts
   * eligible documents and paging can never walk past the boundary into an
   * excluded one. `offset` is clamped into [0, total] and `limit` to >= 0; both
   * are echoed back so the caller pages from what it actually got.
   */
  getDocumentPage(offset: number, limit: number): DocumentPage {
    const eligible = this.filterEligibleDocs(this.documentsInStableOrder())
    const total = eligible.length
    const start = Math.min(Math.max(Math.trunc(offset) || 0, 0), total)
    const size = Math.max(Math.trunc(limit) || 0, 0)
    // hydrateContent returns shallow copies, so the page never aliases the
    // index's own documents and the index stays text-free.
    const documents = this.hydrateContent(eligible.slice(start, start + size))
    return { total, offset: start, limit: size, revision: this.corpusRevision, documents }
  }

  /**
   * Every document, in a TOTAL ORDER that does not depend on insertion history.
   *
   * Offset paging is only coherent if two requests agree on the order. The
   * backing Map iterates in insertion order, so a chunk deleted and reindexed
   * (a retranscribe, a provider switch) moves to the end and can be served
   * twice while another row is never served at all. Sorting by `id` — immutable
   * for the life of a chunk — makes a document's position depend on the corpus
   * CONTENTS rather than on the order it happened to arrive in.
   *
   * Sorting 237,920 rows costs ~0.5 s, which is not something to pay on every
   * Prev/Next, so the order is cached and rebuilt only when the corpus changes
   * ({@link corpusRevision}). The cache holds references, not text.
   *
   * What this does NOT do is make a traversal atomic: a document removed BEFORE
   * the caller's current offset still shifts the rest left by one. That is
   * inherent to paging by offset over a live corpus, which is why the page
   * carries {@link DocumentPage.revision} so the caller can see it happened.
   */
  private documentsInStableOrder(): VectorDocument[] {
    if (this.stableOrderCache?.revision === this.corpusRevision) {
      return this.stableOrderCache.documents
    }
    const documents = Array.from(this.documents.values()).sort((a, b) =>
      a.id < b.id ? -1 : a.id > b.id ? 1 : 0
    )
    this.stableOrderCache = { revision: this.corpusRevision, documents }
    return documents
  }
}

// Singleton instance
let vectorStoreInstance: VectorStore | null = null

export function getActiveVectorIndexCount(): number { return vectorStoreInstance?.getActiveIndexCount() ?? 0 }

export function getVectorStore(): VectorStore {
  if (!vectorStoreInstance) {
    vectorStoreInstance = new VectorStore()
  }
  return vectorStoreInstance
}

export { VectorStore, chunkText, cosineSimilarity, diversifyResults }
export type { VectorDocument, SearchResult, DocumentPage }

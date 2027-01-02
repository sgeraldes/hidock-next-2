/**
 * Embeddings Service
 *
 * Provider-routing for text embeddings used by the vector store / RAG:
 * - Gemini `gemini-embedding-001` (same API key as transcription) — primary.
 *   Verified live: 3072-dim vectors, batch endpoint supported.
 * - Local Nemotron-3-Embed (in-process ONNX, `local-onnx-embed` brain) —
 *   2048-dim, no network; asymmetric `query:`/`passage:` prefixes.
 * - Ollama (local) — fallback when no Gemini key is configured.
 *
 * The previous implementation was Ollama-only, so on machines without Ollama
 * every transcript indexed 0 chunks and the assistant had no memory.
 *
 * ASYMMETRIC RETRIEVAL — `purpose`: retrieval-trained models embed queries
 * and documents differently (Nemotron prefixes, Gemini task types). Indexing
 * passes 'passage', searching passes 'query'. The vector store partitions
 * chunks by the provider that embedded them (embed_provider column) and
 * searches only the ACTIVE provider's partition — a provider switch never
 * silently zeroes retrieval (the 2026-07 defaultBrain=codex incident), it
 * just changes which partition serves.
 */

import { getConfig } from './config'
import { SEARCH_EMBEDDING_DIMENSIONS, searchEmbeddingExecution, unavailableSearchEmbedding } from './search-embedding-policy'
import { getBrainRouter } from './brains'
import type { BrainId } from './brains'
import { GEMINI_EMBEDDING_MODEL } from './brains/gemini-api-brain'

/** The model the local-onnx-embed worker loads (local-embedder.ts, models/nemotron-3-embed-1b). */
const LOCAL_EMBEDDING_MODEL = 'Nemotron-3-Embed-1B'

/**
 * Per-provider RAG relevance gate (used by rag.ts). Cosine SCORE SCALES are
 * model-specific, not comparable across providers: with Gemini embeddings
 * relevant chunks score ~0.4-0.8, while Nemotron-3 relevant chunks score
 * ~0.15-0.3 (measured on the real 110k-chunk corpus 2026-07-19: top-of-120
 * random chunks = 0.273). A single 0.3 gate silently drops EVERY Nemotron
 * result — the gate must follow the ACTIVE embedding provider.
 */
const RELEVANCE_THRESHOLDS: Partial<Record<BrainId, number>> = {
  'gemini-api': 0.3,
  ollama: 0.3,
  'local-onnx-embed': 0.12,
}
const DEFAULT_RELEVANCE_THRESHOLD = 0.3

interface SearchEmbeddingOptions {
  shouldGenerate?: () => boolean
  purpose?: 'query' | 'passage'
  expectedProviderId?: string | null
  expectedExecution?: 'local' | 'remote'
  signal?: AbortSignal
}

class EmbeddingsService {
  modelForProvider(provider: string | null | undefined): string | null {
    if (provider === 'gemini-api') return GEMINI_EMBEDDING_MODEL
    if (provider === 'local-onnx-embed' || provider?.startsWith('model-host-embed:')) return LOCAL_EMBEDDING_MODEL
    if (provider === 'ollama') return getConfig().embeddings.ollamaModel
    if (provider === 'openai-compatible') return getConfig().brains.openaiCompatible?.embeddingModel || null
    return null
  }
  /** Which provider is currently active ('gemini' | 'ollama' | 'none'). */
  provider(): 'gemini' | 'ollama' | 'none' {
    if (getConfig().transcription.geminiApiKey) return 'gemini'
    return 'ollama'
  }

  /**
   * The brain that would serve an embed call right now — the vector store's
   * partition label for indexing (write path) and searching (read path).
   * Null when no embed provider is usable.
   */
  async activeProviderId(): Promise<string | null> {
    const execution = searchEmbeddingExecution()
    const router = getBrainRouter()
    const id = execution ? (await router.resolveSearchEmbeddingBrain(execution))?.id ?? null : await router.activeEmbedBrainId()
    if (searchEmbeddingExecution() !== execution) return null
    return id === 'model-host-embed' ? this.hostPartition() : id
  }

  private hostPartition(): string | null {
    const spaceId = getConfig().brains.modelHostEmbedding?.spaceId
    return spaceId ? `model-host-embed:${spaceId}` : null
  }

  /** Relevance gate for the ACTIVE provider (see RELEVANCE_THRESHOLDS). */
  async relevanceThreshold(): Promise<number> {
    const id = await this.activeProviderId()
    return (id?.startsWith('model-host-embed:nemotron-import-sha256:') ? 0.12 : id ? RELEVANCE_THRESHOLDS[id as BrainId] : undefined) ?? DEFAULT_RELEVANCE_THRESHOLD
  }

  async generateEmbedding(
    text: string,
    opts: SearchEmbeddingOptions = {}
  ): Promise<number[] | null> {
    const results = await this.generateEmbeddings([text], opts)
    return results[0] ?? null
  }

  async generateEmbeddings(
    texts: string[],
    opts: SearchEmbeddingOptions = {}
  ): Promise<(number[] | null)[]> {
    // Delegate to the BrainRouter: Gemini `gemini-embedding-001` first (when a
    // key is configured), else Ollama — the same routing as before, now shared
    // with chat-llm.ts and output-generator.ts via the brain seam.
    // ADV42-2 (round-44) — forward shouldGenerate so the router re-checks
    // eligibility before the PRIMARY and the Ollama FALLBACK embed attempts (the
    // vector/image backfill's per-row snapshot cannot see an exclusion committed
    // while the Gemini attempt is pending/failing — the router recheck can).
    const execution = searchEmbeddingExecution()
    if (opts.expectedExecution && opts.expectedExecution !== execution) throw new Error('Search embedding execution changed.')
    const shouldGenerate = () => searchEmbeddingExecution() === execution && (!opts.shouldGenerate || opts.shouldGenerate() === true)
    const router = getBrainRouter()
    if (!execution) return router.embed(texts, { ...opts, shouldGenerate })

    const empty = () => texts.map(() => null)
    if (!texts.length || opts.signal?.aborted || !shouldGenerate()) return empty()
    const remotePartition = execution === 'remote' ? this.hostPartition() : null
    const brain = await router.resolveSearchEmbeddingBrain(execution)
    if (opts.signal?.aborted || !shouldGenerate()) return empty()
    if (!brain?.embed) throw unavailableSearchEmbedding(execution)

    const partition = brain.id === 'model-host-embed' ? this.hostPartition() : brain.id
    if (!partition || (execution === 'remote' && remotePartition !== partition) ||
        (opts.expectedProviderId !== undefined && opts.expectedProviderId !== partition)) {
      throw new Error('Embedding selection changed; the captured index belongs to a different space.')
    }
    const vectors = await brain.embed(texts, { ...opts, expectedProviderId: partition, shouldGenerate })
    if (opts.signal?.aborted || !shouldGenerate()) return empty()
    if (vectors.some(vector => vector !== null && vector.length !== SEARCH_EMBEDDING_DIMENSIONS)) {
      throw new Error('Embedding dimensions do not match the selected search index.')
    }
    return vectors
  }
}

let instance: EmbeddingsService | null = null

export function getEmbeddingsService(): EmbeddingsService {
  if (!instance) instance = new EmbeddingsService()
  return instance
}

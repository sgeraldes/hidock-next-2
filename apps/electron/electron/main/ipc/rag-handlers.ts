/**
 * IPC handlers for RAG chatbot functionality
 */

import { ipcMain } from 'electron'
import { getRAGService } from '../services/rag'
import { hasEligibleKeywordSources, mergeTranscriptRetrieval, searchTranscriptKeywords } from '../services/rag-search-retrieval'
import { getConfig } from '../services/config'
import { SearchEmbeddingIndexError } from '../services/search-embedding-policy'
import { readProcessingTaskSettings } from '../../../src/shared/processing-task-settings'
import { getVectorStore } from '../services/vector-store'
import { getChatLLMService } from '../services/chat-llm'
import { getEmbeddingsService } from '../services/embeddings'
import { getVectorStartupState } from '../services/vector-startup-state'
import { getSemanticIndexMaintenance } from '../services/semantic-index-maintenance'

/** Badge-friendly short labels for embedding providers (long brain labels don't fit the chip). */
const EMBED_PROVIDER_LABELS: Record<string, string> = {
  'gemini-api': 'Gemini',
  ollama: 'Ollama',
  'local-onnx-embed': 'Nemotron Local',
}
import { success, error, Result } from '../types/api'
import { RAGFilterSchema } from '../validation/common'
import type { RAGFilter, RAGStatus, RAGChatResponse } from '../types/api'
import { getMeetingsForContact, getMeetingsForProject } from '../services/database'

/** Chunk-viewer page size when the renderer asks for none. */
const CHUNK_PAGE_DEFAULT = 100
/** Hard ceiling on one chunk-viewer page, whatever the renderer asks for. */
const CHUNK_PAGE_MAX = 500

// Helper to extract meeting IDs from RAGFilter
function extractMeetingIdsFromFilter(filter: RAGFilter): string[] | undefined {
  switch (filter.type) {
    case 'none':
      return undefined
    case 'meeting':
      return [filter.meetingId]
    case 'contact':
      return getMeetingsForContact(filter.contactId).map((m) => m.id)
    case 'project':
      return getMeetingsForProject(filter.projectId).map((m) => m.id)
    case 'dateRange':
      // Date range filtering is handled differently - would need vector store support
      return undefined
    default:
      return undefined
  }
}

export function registerRAGHandlers(): void {
  ipcMain.handle('semantic-index:status', () => getSemanticIndexMaintenance().status())
  ipcMain.handle('semantic-index:start', (_event, options: unknown) => {
    if (options !== undefined && (options === null || typeof options !== 'object' || Array.isArray(options))) throw new Error('Invalid maintenance options')
    const parsed = (options ?? {}) as Record<string, unknown>
    if (Object.keys(parsed).some(key => !['maxRecordings','maxBatches'].includes(key))) throw new Error('Invalid maintenance options')
    return getSemanticIndexMaintenance().start(parsed as {maxRecordings?: number; maxBatches?: number})
  })
  for (const action of ['pause','resume','cancel'] as const) ipcMain.handle(`semantic-index:${action}`, (_event, request: unknown) => {
    if (!request || typeof request !== 'object' || !('runId' in request) || typeof request.runId !== 'string') throw new Error('Invalid maintenance run')
    return getSemanticIndexMaintenance().control(action, request.runId)
  })
  const rag = getRAGService()
  const vectorStore = getVectorStore()

  // Check if RAG is ready (new Result pattern)
  ipcMain.handle('rag:status', async (): Promise<Result<RAGStatus>> => {
    try {
      // Chat is Gemini-first with Ollama fallback — availability reflects EITHER
      // a configured Gemini key OR a reachable Ollama (see chat-llm.ts).
      const chatStatus = await getChatLLMService().getStatus()
      // ADV44-1 (round-46) — status must reflect the ELIGIBLE corpus, not the raw
      // in-memory one. Soft-delete / value-exclude / personal RETAIN their vector
      // rows (retrieval filters them dynamically), so the raw counts over-report
      // excluded chunks and `ready` could be true with ZERO eligible documents —
      // making the deletion/value controls visibly dishonest. Route the counts
      // through the SAME fail-closed eligibility boundary search uses; base `ready`
      // on the ELIGIBLE document count (fail-closed ⇒ 0 ⇒ not ready).
      const { retrieval, execution } = readProcessingTaskSettings(getConfig().processingTasks, 'search')
      const embeddingIssue = execution && retrieval !== 'keyword' ? await vectorStore.searchEmbeddingIndexIssue() : null
      const docCount = vectorStore.getEligibleDocumentCount()
      const meetingCount = vectorStore.getEligibleMeetingCount()
      // PROVIDER PARTITIONS — the badge must show what retrieval can ACTUALLY
      // search: the active provider's partition, not the whole corpus. After
      // a provider switch this is 0 until the reindex fills it — honest "not
      // ready" instead of a green badge over an unservable partition.
      const keywordAvailable = (retrieval === 'keyword' || retrieval === 'hybrid') && hasEligibleKeywordSources()
      const embedProvider = retrieval === 'keyword' ? null : await getEmbeddingsService().activeProviderId()
      const embedDocumentCount = !embeddingIssue && embedProvider ? vectorStore.getEligibleDocumentCount(embedProvider) : 0
      const index = getVectorStartupState()

      return success({
        backend: chatStatus.backend,
        chatAvailable: chatStatus.backend !== 'none',
        ollamaAvailable: chatStatus.ollamaAvailable,
        documentCount: docCount,
        meetingCount: meetingCount,
        ready: chatStatus.backend !== 'none' && (embedDocumentCount > 0 || keywordAvailable),
        embedProvider,
        embedProviderLabel: embedProvider ? (EMBED_PROVIDER_LABELS[embedProvider] ?? embedProvider) : null,
        embedDocumentCount,
        indexState: index.phase,
        indexLoaded: index.loaded,
        indexTotal: index.total,
        indexError: embeddingIssue ?? index.error,
      })
    } catch (err) {
      console.error('rag:status error:', err)
      return error('INTERNAL_ERROR', 'Failed to get RAG status', err)
    }
  })

  // Send a chat message with optional filter (new Result pattern)
  ipcMain.handle(
    'rag:chat',
    async (
      _event,
      request: unknown
    ): Promise<Result<RAGChatResponse>> => {
      try {
        // Validate request
        if (!request || typeof request !== 'object') {
          return error('VALIDATION_ERROR', 'Invalid request')
        }

        const { sessionId, message, filter } = request as {
          sessionId?: string
          message?: string
          filter?: unknown
        }

        if (!sessionId || typeof sessionId !== 'string') {
          return error('VALIDATION_ERROR', 'Session ID is required')
        }
        if (!message || typeof message !== 'string') {
          return error('VALIDATION_ERROR', 'Message is required')
        }

        // Parse filter if provided
        let meetingFilter: string | undefined
        if (filter) {
          const parsedFilter = RAGFilterSchema.safeParse(filter)
          if (!parsedFilter.success) {
            // zod 4 deprecates ZodError.format(); the issues array is the
            // stable shape and carries path + message per problem.
            return error('VALIDATION_ERROR', 'Invalid filter', parsedFilter.error.issues)
          }

          // Extract meeting ID(s) from filter
          const meetingIds = extractMeetingIdsFromFilter(parsedFilter.data)
          if (meetingIds && meetingIds.length > 0) {
            // For now, use first meeting ID (TODO: support multiple)
            meetingFilter = meetingIds[0]
          }
        }

        const response = await rag.chat(sessionId, message, meetingFilter)

        // ADV22-1 (round-23) — CONTENT-FREE release. The RAG chat IPC returns ONLY the
        // generationId + a non-content status; NEVER the answer text or source excerpts.
        // The generated content stays in main's PendingGeneration (keyed by generationId)
        // and reaches the renderer through EXACTLY ONE sanitized path:
        // assistant:addMessage(generationId), which revalidates provenance at persist and
        // redacts via the shared read boundary. A recording/capture can be excluded DURING
        // the provider await (after the pre-call eligibility check), so releasing the raw
        // answer here would bypass that final revalidation.
        if (response.error) {
          // A provider/generation failure still carries a generationId whose MAIN-owned
          // error text is replayed by assistant:addMessage. Surface it as a non-content
          // error status so the renderer can trigger that replay (or the notice catalog
          // when no generation exists).
          return success({ generationId: response.generationId, status: 'error', error: response.error })
        }

        return success({ generationId: response.generationId, status: 'ok' })
      } catch (err) {
        console.error('rag:chat error:', err)
        return error('INTERNAL_ERROR', 'Failed to process chat message', err)
      }
    }
  )

  // Legacy handler for backwards compatibility — ALSO content-free (ADV22-1, round-23).
  // Returns ONLY generationId + a non-content error string; never the answer or sources.
  // Chat.tsx consumes this path and obtains the displayable answer solely via
  // assistant:addMessage(generationId).
  ipcMain.handle(
    'rag:chat-legacy',
    async (
      _event,
      { sessionId, message, meetingFilter }: { sessionId: string; message: string; meetingFilter?: string }
    ): Promise<{ generationId?: string; error?: string }> => {
      const response = await rag.chat(sessionId, message, meetingFilter)
      return { generationId: response.generationId, error: response.error }
    }
  )

  // Get meeting summary (with Result pattern)
  ipcMain.handle('rag:summarize-meeting', async (_event, meetingId: string): Promise<Result<string>> => {
    try {
      if (!meetingId || typeof meetingId !== 'string') {
        return error('VALIDATION_ERROR', 'Meeting ID is required')
      }

      const summary = await rag.summarizeMeeting(meetingId)
      if (!summary) {
        return error('NOT_FOUND', 'No transcripts found for this meeting')
      }

      return success(summary)
    } catch (err) {
      console.error('rag:summarize-meeting error:', err)
      return error('INTERNAL_ERROR', 'Failed to summarize meeting', err)
    }
  })

  // Find action items (with Result pattern)
  ipcMain.handle('rag:find-action-items', async (_event, meetingId?: string): Promise<Result<string>> => {
    try {
      const actionItems = await rag.findActionItems(meetingId)
      if (!actionItems) {
        return error('NOT_FOUND', 'No action items found')
      }

      return success(actionItems)
    } catch (err) {
      console.error('rag:find-action-items error:', err)
      return error('INTERNAL_ERROR', 'Failed to find action items', err)
    }
  })

  // B-CHAT-005: Cancel in-flight RAG request
  ipcMain.handle('rag:cancel', async (_event, sessionId: string): Promise<Result<boolean>> => {
    try {
      if (!sessionId || typeof sessionId !== 'string') {
        return error('VALIDATION_ERROR', 'Session ID is required')
      }

      const cancelled = rag.cancelRequest(sessionId)
      return success(cancelled)
    } catch (err) {
      console.error('rag:cancel error:', err)
      return error('INTERNAL_ERROR', 'Failed to cancel request', err)
    }
  })

  // Remove last N messages from RAG session history (for retry without losing all context)
  ipcMain.handle('rag:removeLastMessages', async (_event, sessionId: string, count: number): Promise<Result<number>> => {
    try {
      if (!sessionId || typeof sessionId !== 'string') {
        return error('VALIDATION_ERROR', 'Session ID is required')
      }
      if (typeof count !== 'number' || count < 1) {
        return error('VALIDATION_ERROR', 'Count must be a positive number')
      }

      const removed = rag.removeLastMessages(sessionId, count)
      return success(removed)
    } catch (err) {
      console.error('rag:removeLastMessages error:', err)
      return error('INTERNAL_ERROR', 'Failed to remove messages from session', err)
    }
  })

  // Clear chat session (with Result pattern)
  ipcMain.handle('rag:clear-session', async (_event, sessionId: string): Promise<Result<void>> => {
    try {
      if (!sessionId || typeof sessionId !== 'string') {
        return error('VALIDATION_ERROR', 'Session ID is required')
      }

      rag.clearSession(sessionId)
      return success(undefined)
    } catch (err) {
      console.error('rag:clear-session error:', err)
      return error('INTERNAL_ERROR', 'Failed to clear session', err)
    }
  })

  // Get stats
  ipcMain.handle('rag:stats', async () => {
    return rag.getStats()
  })

  // ADV12 (round-13) — the renderer-controlled raw-transcript indexing surface
  // (`rag:index-transcript`) was REMOVED. It let the renderer supply arbitrary
  // transcript text plus an arbitrary/optional recordingId, so excluded or
  // foreign content could ride an eligible id (or no id) into vector search /
  // RAG / LLM prompts — and it had ZERO renderer callers (dead, exploitable).
  // A reindex-by-id feature, if ever needed, must live entirely in the main
  // process: take ONLY a recordingId, load the authoritative transcript +
  // metadata itself, and eligibility-check adjacent to persistence — never
  // trust a renderer-supplied content↔recording association.

  // Search transcripts
  ipcMain.handle(
    'rag:search',
    async (_event, { query, limit }: { query: string; limit?: number }) => {
      const settings = readProcessingTaskSettings(getConfig().processingTasks, 'search')
      const topK = limit ?? settings.results ?? 5
      const semantic = () => settings.reranking === 'off' ? vectorStore.search(query, topK, false)
        : vectorStore.search(query, topK)
      let results
      if (settings.retrieval === 'keyword') results = searchTranscriptKeywords(query, topK)
      else if (settings.retrieval === 'hybrid') {
        const keyword = searchTranscriptKeywords(query, topK)
        // Degrade to eligible keyword hits when the semantic route is down.
        const vectors = await semantic().catch(error => {
          if (error instanceof SearchEmbeddingIndexError || !keyword.length) throw error
          return []
        })
        results = mergeTranscriptRetrieval(vectors, keyword, topK)
      } else results = await semantic()
      return results.map((r) => ({
        // search() hydrates its results; '' only if the row was deleted between
        // the score and the read.
        content: r.document.content ?? '',
        meetingId: r.document.metadata.meetingId,
        subject: r.document.metadata.subject,
        score: r.score
      }))
    }
  )

  // Get ONE PAGE of chunks (for viewer).
  //
  // This used to return every chunk in the index in a single response: 237,920
  // rows on the current library, each with its full text. Since the index
  // stopped holding chunk text resident, serving it also meant hydrating the
  // whole index — ~200 MB of strings materialized per invocation, then
  // serialized over IPC to a viewer that shows a screenful. It now hydrates and
  // ships only the requested page, and reports the eligible total so the
  // renderer can page through.
  ipcMain.handle('rag:get-chunks', async (_event, request?: { offset?: number; limit?: number }) => {
    const rawOffset = Number(request?.offset ?? 0)
    const rawLimit = Number(request?.limit ?? CHUNK_PAGE_DEFAULT)
    const offset = Number.isFinite(rawOffset) ? Math.max(Math.trunc(rawOffset), 0) : 0
    // Clamped, not trusted: the cap is what stops a renderer (or a stale build)
    // asking for the whole index in one response again.
    const limit = Number.isFinite(rawLimit)
      ? Math.min(Math.max(Math.trunc(rawLimit), 1), CHUNK_PAGE_MAX)
      : CHUNK_PAGE_DEFAULT
    // getDocumentPage applies the SAME fail-closed eligibility boundary
    // getAllDocuments did (RE6-1), over the whole corpus BEFORE slicing, so
    // `total` and every page stay inside it.
    const page = vectorStore.getDocumentPage(offset, limit)
    return {
      total: page.total,
      offset: page.offset,
      limit: page.limit,
      // Changes whenever the corpus gains or loses a chunk, so a renderer paging
      // through can tell its traversal spanned a corpus that moved under it.
      revision: page.revision,
      chunks: page.documents.map((doc) => ({
        id: doc.id,
        content: doc.content ?? '',
        meetingId: doc.metadata.meetingId,
        recordingId: doc.metadata.recordingId,
        chunkIndex: doc.metadata.chunkIndex,
        subject: doc.metadata.subject,
        timestamp: doc.metadata.timestamp,
        embeddingDimensions: doc.embedding.length
      }))
    }
  })

  // Global search
  ipcMain.handle('rag:globalSearch', async (_event, { query, limit }: { query: string; limit?: number }) => {
    return rag.globalSearch(query, limit)
  })

  console.log('RAG IPC handlers registered')
}

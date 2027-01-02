
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { registerRAGHandlers } from '../rag-handlers'
import { ipcMain } from 'electron'
import { SearchEmbeddingIndexError } from '../../services/search-embedding-policy'

// Mock dependencies
vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  app: { getPath: vi.fn(() => 'test-path') }
}))

// NOTE: mock paths must resolve to the SAME absolute module rag-handlers.ts
// imports (electron/main/services/*). rag-handlers.ts lives in ipc/, so from
// THIS file (ipc/__tests__/) that is '../../services/*' — '../services/*' would
// resolve to the non-existent ipc/services/* and be a dead no-op mock.
vi.mock('../../services/rag', () => ({
  getRAGService: vi.fn(() => ({
    globalSearch: vi.fn().mockResolvedValue({ success: true, data: { knowledge: [], people: [], projects: [] } })
  }))
}))

const { indexTranscript, search, getConfig, searchTranscriptKeywords } = vi.hoisted(() => ({
  indexTranscript: vi.fn(async (..._args: unknown[]) => 3),
  search: vi.fn(async (..._args: unknown[]) => []),
  getConfig: vi.fn((): { processingTasks: { search: { results: number; reranking: string; retrieval?: string; execution?: 'local' | 'remote' } } } =>
    ({ processingTasks: { search: { results: 20, reranking: 'off' } } })),
  searchTranscriptKeywords: vi.fn(),
}))
vi.mock('../../services/config', () => ({ getConfig }))
vi.mock('../../services/rag-search-retrieval', async importOriginal => ({
  ...await importOriginal<typeof import('../../services/rag-search-retrieval')>(), searchTranscriptKeywords
}))
vi.mock('../../services/vector-store', () => ({
  getVectorStore: vi.fn(() => ({
    getDocumentCount: vi.fn(),
    getMeetingCount: vi.fn(),
    indexTranscript, search
  }))
}))

vi.mock('../../services/chat-llm', () => ({
  getChatLLMService: vi.fn(() => ({ getStatus: vi.fn().mockResolvedValue({ backend: 'none' }) }))
}))

describe('RAG Global Search Handler', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('uses the saved retrieval limit and disables reranking at the vector search boundary', async () => {
    registerRAGHandlers()
    const handler = vi.mocked(ipcMain.handle).mock.calls.find(([name]) => name === 'rag:search')?.[1]
    expect(handler).toBeDefined()
    await handler!({} as never, { query: 'planning' })
    expect(search).toHaveBeenCalledWith('planning', 20, false)
    await handler!({} as never, { query: 'planning', limit: 3 })
    expect(search).toHaveBeenLastCalledWith('planning', 3, false)
  })

  it('skips vector search for keyword mode and uses keyword hits if hybrid embeddings fail', async () => {
    registerRAGHandlers()
    const handler = vi.mocked(ipcMain.handle).mock.calls.find(([name]) => name === 'rag:search')?.[1]
    const hit = { keyword: true, score: 1, document: { id: 'result', content: 'planning meeting', embedding: [],
      metadata: { recordingId: 'recording', chunkIndex: 0 } } }
    searchTranscriptKeywords.mockReturnValue([hit])
    getConfig.mockReturnValueOnce({ processingTasks: { search: { retrieval: 'keyword', results: 10, reranking: 'off' } } })
    expect(await handler!({} as never, { query: 'planning' })).toMatchObject([{ content: 'planning meeting' }])
    expect(search).not.toHaveBeenCalled()
    getConfig.mockReturnValueOnce({ processingTasks: { search: { retrieval: 'hybrid', results: 10, reranking: 'off' } } })
    search.mockRejectedValueOnce(new Error('embedding provider offline'))
    expect(await handler!({} as never, { query: 'planning' })).toMatchObject([{ content: 'planning meeting' }])
    expect(search).toHaveBeenCalledWith('planning', 10, false)
  })

  it('should register rag:globalSearch handler', () => {
    registerRAGHandlers()
    expect(ipcMain.handle).toHaveBeenCalledWith('rag:globalSearch', expect.any(Function))
  })

  it('ADV12 — rag:index-transcript handler is NOT registered (renderer-controlled raw-transcript indexing removed)', () => {
    registerRAGHandlers()
    // The renderer-controlled raw-transcript indexing surface was removed
    // entirely in round 13: it let the renderer supply arbitrary transcript
    // content plus an arbitrary/optional recordingId, so excluded or foreign
    // content could ride an eligible id (or no id at all) into vector search /
    // RAG / LLM prompts. It had zero renderer callers — a dead, exploitable
    // surface. Assert no handler is registered for it, and that the vector
    // store's indexTranscript is never wired to an IPC boundary here.
    const calls = (ipcMain.handle as unknown as { mock: { calls: Array<[string, (...a: unknown[]) => unknown]> } }).mock.calls
    const registered = calls.find((c) => c[0] === 'rag:index-transcript')
    expect(registered).toBeUndefined()
    expect(indexTranscript).not.toHaveBeenCalled()
  })
})

it('surfaces an incompatible semantic index even when hybrid search has keyword hits', async () => {
  getConfig.mockReturnValueOnce({ processingTasks: { search: { results: 20, reranking: 'off', retrieval: 'hybrid', execution: 'local' } } })
  searchTranscriptKeywords.mockReturnValueOnce([{
    keyword: true, score: 1,
    document: { id: 'fixture', content: 'keyword fixture', embedding: [], metadata: { chunkIndex: 0 } },
  }])
  search.mockRejectedValueOnce(new SearchEmbeddingIndexError('The selected embedding space cannot search the existing index.'))
  registerRAGHandlers()
  const handler = vi.mocked(ipcMain.handle).mock.calls.find(([name]) => name === 'rag:search')?.[1]
  await expect(handler!({} as never, { query: 'fixture' })).rejects.toThrow('cannot search the existing index')
})

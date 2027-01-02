import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const fixture = vi.hoisted(() => ({
  directory: '', refresh: 'incremental',
  activeProviderId: vi.fn(async () => 'fixture'),
  generateEmbeddings: vi.fn(async (texts: string[]) => texts.map(() => [1, 0, 0]))
}))
vi.mock('electron', () => ({ app: { getPath: () => fixture.directory, getVersion: () => '0' },
  BrowserWindow: { getAllWindows: () => [] } }))
vi.mock('../file-storage', () => ({
  getDatabasePath: () => join(fixture.directory, 'search.sqlite'), getCachePath: () => fixture.directory,
  getTranscriptsPath: () => fixture.directory
}))
vi.mock('../config', () => ({ getConfig: () => ({
  processingTasks: { search: { refresh: fixture.refresh } },
  transcription: {}, embeddings: { provider: 'ollama', chunkSize: 500, chunkOverlap: 50 },
  storage: { dataPath: fixture.directory }
}) }))
vi.mock('../embeddings', () => ({ getEmbeddingsService: () => fixture }))

import { initializeDatabase, run, runInTransaction, closeDatabase, queryOne } from '../database'
import { hasEligibleKeywordSources, mergeTranscriptRetrieval, searchTranscriptKeywords } from '../rag-search-retrieval'
import { getVectorStore } from '../vector-store'

beforeAll(async () => {
  fixture.directory = mkdtempSync(join(tmpdir(), 'next-search-policy-test-'))
  await initializeDatabase()
  runInTransaction(() => {
    for (const meeting of ['m1', 'm2']) {
      run('INSERT INTO meetings(id,subject,start_time,end_time) VALUES (?,?,?,?)',
        [meeting, `Subject ${meeting}`, '2026-01-01', '2026-01-02'])
    }
    const insert = (id: string, meeting: string, date: string, text: string) => {
      run('INSERT INTO recordings(id,filename,meeting_id,date_recorded) VALUES (?,?,?,?)', [id, `${id}.wav`, meeting, date])
      run(`INSERT INTO transcripts(id,recording_id,full_text,validity_status,integrity_status)
        VALUES (?,?,?,'valid','ok')`, [`t-${id}`, id, text])
    }
    for (let index = 0; index < 65; index++) {
      const id = `excluded-${index}`
      insert(id, 'm1', '2027-01-01', 'orchid launch private')
      run('UPDATE recordings SET deleted_at=? WHERE id=?', ['2027-01-01', id])
    }
    insert('included', 'm1', '2026-01-01', `${'ordinary text '.repeat(90)}orchid launch public`)
    insert('other', 'm2', '2026-01-01', 'orchid launch other meeting')
    run('INSERT INTO knowledge_captures (id,title,captured_at) VALUES (?,?,?)', ['capture', 'Imported note', '2026-01-01'])
    run('INSERT INTO artifacts (id,knowledge_capture_id,kind,extracted_text) VALUES (?,?,?,?)',
      ['artifact', 'capture', 'note', 'orchid launch extracted note'])
  })
})

afterAll(async () => {
  await getVectorStore().waitForIdle()
  await closeDatabase()
  rmSync(fixture.directory, { recursive: true, force: true })
})

it('pages past excluded matches and finds grounded canonical text without an embedding model', () => {
  expect(hasEligibleKeywordSources()).toBe(true)
  const matches = searchTranscriptKeywords('orchid launch', 1, 'm1')
  expect(matches).toHaveLength(1)
  expect(matches[0]).toMatchObject({ keyword: true, score: 1,
    document: { metadata: { recordingId: 'included', meetingId: 'm1' }, content: expect.stringContaining('orchid launch public') } })
  expect(matches[0].document.content).not.toContain('private')
  expect(searchTranscriptKeywords('%_!', 5)).toEqual([])
  expect(searchTranscriptKeywords('orchid', 10).some(hit => hit.document.metadata.captureId === 'capture')).toBe(true)
  expect(fixture.activeProviderId).not.toHaveBeenCalled()
})

it('keeps complementary hits and does not duplicate the same excerpt in hybrid mode', () => {
  const keyword = searchTranscriptKeywords('orchid launch', 1, 'm1')
  const duplicate = { document: { ...keyword[0].document, id: 'vector', content: 'orchid launch public' }, score: 0.8 }
  const other = { document: { ...duplicate.document, id: 'other-vector',
    metadata: { ...duplicate.document.metadata, recordingId: 'another' } }, score: 0.7 }
  expect(mergeTranscriptRetrieval([duplicate, other], keyword, 3)).toEqual([duplicate, other])
})

it('skips automatic embedding in manual mode and applies deliberate refresh to the isolated index', async () => {
  const store = getVectorStore()
  fixture.refresh = 'manual'
  expect(await store.indexTranscript('orchid launch other meeting', { recordingId: 'other' })).toBe(0)
  expect(fixture.generateEmbeddings).not.toHaveBeenCalled()
  expect(await store.indexTranscript('orchid launch other meeting', { recordingId: 'other', explicitRefresh: true })).toBe(1)
  expect(queryOne('SELECT id FROM vector_embeddings WHERE recording_id=?', ['other'])).toBeTruthy()
  fixture.refresh = 'incremental'
  expect(await store.indexTranscript('orchid launch public', { recordingId: 'included' })).toBe(1)
  expect(queryOne('SELECT id FROM vector_embeddings WHERE recording_id=?', ['included'])).toBeTruthy()
})

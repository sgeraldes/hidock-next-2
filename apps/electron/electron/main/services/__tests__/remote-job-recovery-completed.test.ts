// @vitest-environment node
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const testRoot = mkdtempSync(join(tmpdir(), 'next-recover-completed-'))
const config = { transcription: { modelHostUrl: '', modelHostToken: 'fixture pair' } }
vi.mock('../file-storage', () => ({ getDatabasePath: () => join(testRoot, 'test.db') }))
vi.mock('../config', () => ({ getConfig: () => config }))
vi.mock('../model-host-transport', () => ({ modelHostFetch: (url: string, options: RequestInit) => fetch(url, options) }))

import { closeDatabase, initializeDatabase, queryAll, run, getTranscriptByRecordingId } from '../database'
import { findCompletedRemoteRecovery, recoverRemoteJobs, requestCompletedRemoteRecovery } from '../remote-job-recovery'
import { remoteJobCheckpoints } from '../remote-job-checkpoints'

const jobId = 'abeaab10-d552-419a-8ca2-e102306fb8ae'
const audio = 'test audio byte sequence'
const hash = (text: string) => createHash('sha256').update(text).digest('hex')
const model = 'synthetic-fixture-model'
const result = { model, modelVersion: 'fixture-revision', text: 'A recovered fixture sentence.', language: 'en',
  segments: [{ speaker: 'Speaker 1', start: 0, end: 1, text: 'A recovered fixture sentence.' }] }

beforeAll(async () => { await initializeDatabase() })
afterAll(() => { closeDatabase(); rmSync(testRoot, { recursive: true, force: true }) })

async function fixture(recordingId: string, test: (fixture: {
  requests: string[]; source: string; input: { recordingId: string; jobId: string; expectedRevision: number };
  beforeReply: (callback: () => void) => void
}) => Promise<void>) {
  const source = join(testRoot, recordingId + '.wav')
  const requests: string[] = []
  let callback: (() => void) | undefined
  const job = { id: jobId, recordingId, status: 'completed', revision: 9, result, resultHash: hash(JSON.stringify(result)),
    bytes: audio.length, audioHash: hash(audio), model, stage: 'transcription', language: 'en' }
  const server = createServer((req, res) => {
    requests.push(req.method + ' ' + req.url)
    if (req.method !== 'GET' || req.url !== '/v1/jobs/' + jobId || req.headers.authorization !== 'Bearer fixture pair') {
      res.writeHead(400); res.end(); return
    }
    callback?.()
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify(job))
  })
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    config.transcription.modelHostUrl = 'http://127.0.0.1:' + (server.address() as { port: number }).port
    writeFileSync(source, audio)
    run("INSERT INTO recordings (id, filename, file_path, date_recorded, duration_seconds, transcription_status) VALUES (?, ?, ?, '2027-01-02', 60, 'failed')",
      [recordingId, recordingId + '.wav', source])
    remoteJobCheckpoints(recordingId).save('stored-key', { id: jobId, key: 'stored-intent', observedStatus: 'running',
      request: { base: config.transcription.modelHostUrl, recordingId, audioHash: job.audioHash, bytes: job.bytes,
        model, stage: 'transcription', language: 'en' } })
    await test({ requests, source, input: { recordingId, jobId, expectedRevision: 9 },
      beforeReply: next => { callback = next } })
  } finally {
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections() })
  }
}

it('publishes a completed lost response once, with one GET per requested check and no replay transfer', async () => {
  await fixture('completed-once', async ({ requests, input }) => {
    run("INSERT INTO transcription_queue (id, recording_id, status, provider, owner_requested) VALUES ('explicit-new-attempt', ?, 'pending', 'local-asr', 1)",
      [input.recordingId])
    expect(await findCompletedRemoteRecovery(input.recordingId)).toEqual({ jobId, expectedRevision: 9, model })
    expect(await requestCompletedRemoteRecovery(input)).toEqual({ recordingId: input.recordingId, jobId, status: 'recovered' })
    expect(getTranscriptByRecordingId(input.recordingId)).toMatchObject({ full_text: result.text, transcription_model: model })
    run('UPDATE transcripts SET full_text = ? WHERE recording_id = ?', ['Locally edited', input.recordingId])
    expect(await requestCompletedRemoteRecovery(input)).toMatchObject({ status: 'recovered' })
    expect(getTranscriptByRecordingId(input.recordingId)?.full_text).toBe('Locally edited')
    expect(queryAll('SELECT model, version FROM processing_runs WHERE recording_id = ?', [input.recordingId]))
      .toEqual([{ model, version: result.modelVersion }])
    expect(queryAll('SELECT status, provider FROM transcription_queue WHERE id = ?', ['explicit-new-attempt']))
      .toEqual([{ status: 'pending', provider: 'local-asr' }])
    expect(requests).toEqual(Array(2).fill('GET /v1/jobs/' + jobId))
  })
})

it('preserves an edited transcript that arrives while the retained result is being fetched', async () => {
  await fixture('transcript-edited', async ({ requests, input, beforeReply }) => {
    beforeReply(() => {
      run("INSERT INTO transcripts (id, recording_id, full_text, language) VALUES ('manual-edit', ?, 'Owner edited', 'en')",
        [input.recordingId])
    })
    await expect(requestCompletedRemoteRecovery(input)).rejects.toThrow(/already transcribed/)
    expect(requests).toEqual(['GET /v1/jobs/' + jobId])
    expect(getTranscriptByRecordingId(input.recordingId)?.full_text).toBe('Owner edited')
  })
})

it('refuses same-length replacement audio and does not bless the remote checkpoint', async () => {
  await fixture('source-replaced', async ({ requests, source, input }) => {
    writeFileSync(source, 'x'.repeat(audio.length))
    await expect(requestCompletedRemoteRecovery(input)).rejects.toThrow(/source revision differs/)
    expect(requests).toEqual(['GET /v1/jobs/' + jobId])
    expect(getTranscriptByRecordingId(input.recordingId)).toBeUndefined()
    expect(remoteJobCheckpoints(input.recordingId).load('stored-key')?.observedStatus).toBe('running')
  })
})

it('does not let the automatic observer claim a recording while completed recovery owns it', async () => {
  await fixture('recovery-owner', async ({ requests, input, beforeReply }) => {
    const observe = vi.fn()
    beforeReply(() => { void recoverRemoteJobs(config.transcription, observe) })
    await expect(requestCompletedRemoteRecovery(input)).resolves.toMatchObject({ status: 'recovered' })
    expect(observe).not.toHaveBeenCalled()
    expect(requests).toEqual(['GET /v1/jobs/' + jobId])
  })
})

it('the existing supervisor publishes a completed original through the same receipt without another upload', async () => {
  await fixture('supervisor-completed', async ({ requests, input }) => {
    const complete = vi.fn()
    await recoverRemoteJobs(config.transcription, complete)
    await vi.waitFor(() => expect(complete).toHaveBeenCalledExactlyOnceWith(input.recordingId, model, 'transcription'))
    expect(getTranscriptByRecordingId(input.recordingId)?.full_text).toBe(result.text)
    expect(await requestCompletedRemoteRecovery(input)).toMatchObject({ status: 'recovered', replayed: true })
    expect(requests).toEqual(['GET /v1/jobs/' + jobId])
  })
})

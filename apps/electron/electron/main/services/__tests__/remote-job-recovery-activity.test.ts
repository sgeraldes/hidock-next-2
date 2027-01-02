// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import type { Server } from 'node:http'
import { mkdirSync } from 'node:fs'
import { createHostServer } from '../../../../../model-host/src/server.mjs'
import { WorkerJobs } from '../../../../../model-host/src/jobs.mjs'
import { HostState, READY } from '../../../../../model-host/src/state.mjs'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { RemoteJobIdentity } from '../remote-worker-jobs'

const fixture = vi.hoisted(() => ({
  checkpoint: undefined as RemoteJobIdentity | undefined,
  source: '',
  host: { modelHostUrl: 'https://remote.test', modelHostToken: 'fixture pair' },
  fetch: vi.fn(),
  flush: vi.fn(),
  lock: vi.fn(() => true),
  unlock: vi.fn(),
  eligible: true,
}))
vi.mock('../config', () => ({ getConfig: () => ({ transcription: fixture.host }) }))
vi.mock('../recording-eligibility', () => ({ isRecordingEligible: () => fixture.eligible }))
vi.mock('../database', () => ({
  queryOne: () => ({ filename: 'Fixture.wav', file_path: fixture.source }),
  getTranscriptByRecordingId: () => undefined,
  acquireTranscriptionLock: fixture.lock,
  releaseTranscriptionLock: fixture.unlock,
  saveDatabase: fixture.flush,
}))
vi.mock('../remote-job-checkpoints', () => ({
  listRecoverableRemoteJobs: () => fixture.checkpoint
    ? [{ recordingId: 'recording-1', key: 'lookup', identity: fixture.checkpoint }]
    : [],
  remoteJobCheckpoints: () => ({
    save: (_key: string, value: RemoteJobIdentity) => { fixture.checkpoint = value },
    load: () => fixture.checkpoint,
  }),
}))
vi.mock('../model-host-transport', () => ({ modelHostFetch: fixture.fetch }))
vi.mock('../transcription-activity', () => ({ getActiveTranscriptionCount: () => 0 }))

import { listInterruptedRemoteJobs, requestInterruptedRemoteRecovery } from '../remote-job-recovery'

const jobId = 'abeaab10-d552-419a-8ca2-e102306fb8ae'
const request = { recordingId: 'recording-1', jobId, expectedRevision: 4 }
const audio = 'fixture local audio'
const audioHash = createHash('sha256').update(audio).digest('hex')
const base = 'https://remote.test'
const job = { id: jobId, recordingId: 'recording-1', status: 'interrupted', revision: 4,
  audioHash, bytes: audio.length, model: 'fixture-model', stage: 'transcription', language: 'es' }
let directory: string

function observed(overrides = {}) {
  return Response.json({ ...job, recoveryExpiresAt: Date.now() + 60_000, ...overrides })
}

beforeEach(() => {
  vi.clearAllMocks()
  fixture.fetch.mockReset()
  fixture.eligible = true
  fixture.host.modelHostUrl = base
  directory = mkdtempSync(join(tmpdir(), 'next-activity-recovery-'))
  fixture.source = join(directory, 'fixture.wav')
  writeFileSync(fixture.source, audio)
  fixture.checkpoint = { id: jobId, key: 'intent', observedStatus: 'interrupted',
    request: { base, recordingId: 'recording-1', audioHash, bytes: audio.length,
      model: 'fixture-model', stage: 'transcription', language: 'es' } }
})
afterEach(() => rmSync(directory, { force: true, recursive: true }))

describe('Activity remote recovery', () => {
  it('lists a retained interrupted revision and posts only its revision to the paired host', async () => {
    fixture.fetch.mockResolvedValueOnce(observed()).mockResolvedValueOnce(observed())
      .mockResolvedValueOnce(Response.json({ ...job, status: 'running', revision: 5 }, { status: 202 }))
    expect(await listInterruptedRemoteJobs()).toMatchObject([{ jobId, revision: 4 }])
    expect(await requestInterruptedRemoteRecovery(request)).toEqual({ jobId, status: 'running' })
    expect(fixture.fetch).toHaveBeenLastCalledWith(base + '/v1/jobs/' + jobId + '/recover',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ expectedRevision: 4 }) }))
    expect(fixture.flush.mock.invocationCallOrder[0]).toBeLessThan(fixture.fetch.mock.invocationCallOrder[2])
    expect(fixture.checkpoint?.observedStatus).toBe('running')
  })

  it('refuses a same-size changed local source before sending a recovery mutation', async () => {
    fixture.fetch.mockResolvedValueOnce(observed())
    writeFileSync(fixture.source, 'x'.repeat(audio.length))
    await expect(requestInterruptedRemoteRecovery(request)).rejects.toThrow('source revision differs')
    expect(fixture.fetch).toHaveBeenCalledTimes(1)
    expect(fixture.flush).not.toHaveBeenCalled()
  })

  it.each([{ revision: 5 }, { recordingId: 'different-recording' }, { recoveryExpiresAt: null }])(
    'refuses a replaced, stale or expired host identity (%o)', async override => {
      fixture.fetch.mockResolvedValueOnce(observed(override))
      await expect(requestInterruptedRemoteRecovery(request)).rejects.toThrow()
      expect(fixture.fetch).toHaveBeenCalledTimes(1)
    })

  it('resumes the same persisted job through the actual loopback host without a new upload', async () => {
    const hostDir = join(directory, 'worker')
    mkdirSync(hostDir)
    const execute = vi.fn(async () => ({ model: job.model, modelVersion: 'synthetic-worker', text: 'fixture output', segments: [] }))
    const state = new HostState({ initial: READY })
    const jobs = new WorkerJobs({ directory: hostDir, state, execute, options: () => ({}),
      retainInterrupted: () => true, recoveryIdentity: () => 'fixture-runtime' })
    const authorization = 'Bearer ' + fixture.host.modelHostToken
    writeFileSync(join(hostDir, jobId + '.audio'), audio)
    writeFileSync(join(hostDir, jobId + '.json'), JSON.stringify({
      ...job, owner: createHash('sha256').update(authorization).digest('hex'), key: 'fixture-key',
      extension: '.wav', updatedAt: Date.now(), receivedBytes: audio.length,
      recoveryExpiresAt: Date.now() + 60_000, recoveryModelIdentity: 'fixture-runtime',
    }))
    await jobs.initialize()
    const server: Server = createHostServer({ state, jobs,
      pairing: { accepts: (value: string) => value === authorization },
      capabilities: () => ({ capabilities: [], asrModels: [] }), jobOptions: () => ({}) })
    try {
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
      const address = server.address() as { port: number }
      fixture.host.modelHostUrl = 'http://127.0.0.1:' + address.port
      fixture.checkpoint!.request!.base = fixture.host.modelHostUrl
      fixture.fetch.mockImplementation((url, init) => fetch(url, init))
      expect(await listInterruptedRemoteJobs()).toMatchObject([{ jobId, revision: 4 }])
      expect(await requestInterruptedRemoteRecovery(request)).toEqual({ jobId, status: 'running' })
      await vi.waitFor(() => expect(jobs.get(jobId, authorization).status).toBe('completed'))
      expect(jobs.get(jobId, authorization).result.text).toBe('fixture output')
      expect(execute).toHaveBeenCalledOnce()
      expect(fixture.fetch.mock.calls.map(([url, init]) => [new URL(url).pathname, init.method ?? 'GET'])).toEqual([
        ['/v1/jobs/' + jobId, 'GET'],
        ['/v1/jobs/' + jobId, 'GET'],
        ['/v1/jobs/' + jobId + '/recover', 'POST'],
      ])
    } finally {
      jobs.close()
      await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections() })
    }
  })

  it('retains an uncertain dispatch and refuses to send the same revision again', async () => {
    fixture.fetch.mockResolvedValueOnce(observed()).mockRejectedValueOnce(new Error('response lost'))
      .mockResolvedValueOnce(observed())
    expect(await requestInterruptedRemoteRecovery(request)).toEqual({ jobId, status: 'reconciling' })
    expect(fixture.checkpoint).toMatchObject({ observedStatus: 'recovery-uncertain', activityRecoveryRevision: 4 })
    await expect(requestInterruptedRemoteRecovery(request)).rejects.toThrow('Refresh Activity')
    expect(fixture.fetch.mock.calls.filter(([, init]) => init.method === 'POST')).toHaveLength(1)
  })
})

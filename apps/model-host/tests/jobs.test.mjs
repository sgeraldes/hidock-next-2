import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, readdir, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { createHash, randomUUID } from 'crypto'
import { Readable } from 'stream'
import { WorkerJobs } from '../src/jobs.mjs'
import { HostState, READY } from '../src/state.mjs'
import { createHostServer } from '../src/server.mjs'
import { HostTelemetry } from '../src/telemetry.mjs'

const owned = []
afterEach(async () => { for (const cleanup of owned.splice(0).reverse()) await cleanup() })
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
async function fixture(execute) {
  const directory = await mkdtemp(join(tmpdir(), 'hidock-jobs-'))
  owned.push(() => rm(directory, { recursive: true, force: true }))
  const state = new HostState({ initial: READY })
  const jobs = new WorkerJobs({ directory, state, execute, options: () => ({}) })
  await jobs.initialize()
  owned.push(() => jobs.close())
  const audio = Buffer.from('representative test input')
  const request = { idempotencyKey: 'fixture-recording-one', audioHash: hash(audio), bytes: audio.length,
    model: 'pyannote/speaker-diarization-3.1', extension: '.wav', stage: 'diarization' }
  return { jobs, state, directory, audio, request }
}

describe('durable worker protocol', () => {
  it('binds sensitivity to a neural detector and its job identity', async () => {
    const { jobs, request } = await fixture(async () => ({ ok: true }))
    const input = { ...request, stage: 'vad', model: 'silero-6.2-stereo', sensitivity: 'adaptive' }
    await expect(jobs.create({ ...input, sensitivity: 'invalid' }, 'owner')).rejects.toMatchObject({ status: 400 })
    await expect(jobs.create({ ...input, model: 'energy-vad-stereo-v2' }, 'owner')).rejects.toMatchObject({ status: 400 })
    expect((await jobs.create(input, 'owner')).sensitivity).toBe('adaptive')
    await expect(jobs.create({ ...input, sensitivity: 'low' }, 'owner')).rejects.toMatchObject({ status: 409 })
  })

  it('hands off one verified source only within the same paired pipeline and erases it after use', async () => {
    const { jobs, directory, audio, request, state } = await fixture(async () => ({ ok: true }))
    const input = { ...request, pipelineId: randomUUID(), recordingId: 'source-a', stage: 'vad', model: 'source-preflight-v1' }
    const first = await jobs.create(input, 'owner')
    expect(await jobs.create({ ...input, pipelineId: randomUUID() }, 'owner'))
      .toMatchObject({ id: first.id, pipelineMismatch: true })
    expect(await jobs.create(input, 'owner')).not.toHaveProperty('pipelineMismatch')
    const idle = async () => {
      for (let i = 0; i < 100 && state.activeJob; i++) await new Promise(resolve => setTimeout(resolve, 10))
      expect(state.activeJob).toBeNull()
    }
    await jobs.upload(first.id, 'owner', Readable.from(audio))
    await idle()
    expect(await readdir(directory)).toContain(first.id + '.handoff')
    const next = { ...input, stage: 'transcription', model: 'model', idempotencyKey: randomUUID() }
    const other = await jobs.create({ ...next, pipelineId: randomUUID(), idempotencyKey: randomUUID() }, 'owner')
    await expect(jobs.reuse(other.id, 'owner', first.id)).rejects.toMatchObject({ status: 409 })
    const last = await jobs.create(next, 'owner')
    await expect(jobs.reuse(last.id, 'stranger', first.id)).rejects.toMatchObject({ status: 404 })
    await jobs.reuse(last.id, 'owner', first.id)
    await idle()
    expect(jobs.get(last.id, 'owner')).toMatchObject({ status: 'completed', receivedBytes: audio.length })
    expect((await readdir(directory)).every(name => name.endsWith('.json'))).toBe(true)
  })

  it('recovers only a verified interrupted job by owner and observed revision, then erases it', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'next-recover-input-'))
    owned.push(() => rm(directory, { recursive: true, force: true }))
    const now = 1000
    const audio = Buffer.from('synthetic verified upload')
    const id = randomUUID()
    const file = join(directory, `${id}.audio`)
    const job = { id, owner: hash('owner'), bytes: audio.length, receivedBytes: audio.length, audioHash: hash(audio),
      stage: 'vad', model: 'energy-vad-stereo-v2', status: 'running', revision: 9, updatedAt: now,
      recoveryExpiresAt: now + 10000, recoveryModelIdentity: 'fixture-runtime-v2' }
    await writeFile(file, audio)
    await writeFile(join(directory, `${id}.json`), JSON.stringify(job))
    let calls = 0
    const jobs = new WorkerJobs({ directory, state: new HostState({ initial: READY }), options: () => ({}),
      now: () => now, retainInterrupted: () => true, recoveryIdentity: () => job.recoveryModelIdentity,
      execute: async path => { calls++; expect(path).toBe(file); return { device: 'cpu' } } })
    await jobs.initialize()
    owned.push(() => jobs.close())
    const interrupted = jobs.view(jobs.get(id, 'owner'))
    expect(interrupted).toMatchObject({ status: 'interrupted', revision: 10, recoveryExpiresAt: 11000 })
    expect(calls).toBe(0)
    await expect(jobs.recover(id, 'other', 10)).rejects.toThrow('No such job')
    await expect(jobs.recover(id, 'owner', 9)).rejects.toThrow('current job revision')
    await expect(jobs.recover(id, 'owner', 10)).resolves.toMatchObject({ id, status: 'running' })
    await expect.poll(() => jobs.get(id, 'owner').status).toBe('completed')
    expect(calls).toBe(1)
    expect(await readdir(directory)).not.toContain(`${id}.audio`)
  })

  it.each(['erase-default', 'expired', 'changed-runtime', 'incomplete'])(
    'erases non-recoverable interrupted audio: %s', async reason => {
      const directory = await mkdtemp(join(tmpdir(), 'next-erase-input-'))
      owned.push(() => rm(directory, { recursive: true, force: true }))
      const id = randomUUID()
      const job = { id, owner: hash('owner'), bytes: 4, receivedBytes: reason === 'incomplete' ? 1 : 4,
        status: 'running', revision: 1, updatedAt: 1000, recoveryModelIdentity: 'installed-v1',
        recoveryExpiresAt: reason === 'expired' ? 1000 : 2000 }
      await writeFile(join(directory, `${id}.audio`), Buffer.alloc(4))
      await writeFile(join(directory, `${id}.json`), JSON.stringify(job))
      const jobs = new WorkerJobs({ directory, state: new HostState({ initial: READY }), options: () => ({}),
        now: () => 1000, retainInterrupted: () => reason !== 'erase-default',
        recoveryIdentity: () => reason === 'changed-runtime' ? 'installed-v2' : 'installed-v1',
        execute: () => { throw new Error('must not execute') } })
      await jobs.initialize()
      owned.push(() => jobs.close())
      expect(jobs.view(jobs.get(id, 'owner'))).toMatchObject({ status: 'interrupted', recoveryExpiresAt: null })
      expect(await readdir(directory)).not.toContain(`${id}.audio`)
    })


  it('dispatches the persisted ASR model, language and stage after a verified upload', async () => {
    let dispatched
    const f = await fixture(async (_path, options) => {
      dispatched = options
      return { model: options.model, modelVersion: 'fixture', text: 'Hello', segments: [], outputTokens: 12 }
    })
    const telemetry = new HostTelemetry()
    owned.push(() => telemetry.stop())
    f.jobs.telemetry = telemetry
    const request = { ...f.request, stage: 'transcription', language: 'en', model: 'microsoft/VibeVoice-ASR', recordingId: 'recording-fixture' }
    const job = await f.jobs.create(request, 'owner')
    await f.jobs.upload(job.id, 'owner', Readable.from([f.audio]))
    await expect.poll(() => f.jobs.get(job.id, 'owner').status).toBe('completed')
    expect(dispatched).toMatchObject({ stage: 'transcription', language: 'en', model: request.model })
    expect(dispatched.signal).toBeInstanceOf(AbortSignal)
    await expect.poll(() => telemetry.snapshot().recentJobs.length).toBe(1)
    expect(telemetry.snapshot().recentJobs[0]).toMatchObject({ hostJobId: job.id,
      recordingId: 'recording-fixture', outputTokens: 12 })
    await expect(f.jobs.create({ ...request, recordingId: 'other-recording' }, 'owner')).rejects.toThrow('different input')
  })

  it('binds transcription stage and language to the durable identity', async () => {
    const f = await fixture(async () => { throw new Error('no execution expected') })
    const request = { ...f.request, stage: 'transcription', model: 'CohereLabs/cohere-transcribe-03-2026' }
    const first = await f.jobs.create(request, 'owner')
    expect((await f.jobs.create({ ...request, language: 'es' }, 'owner')).id).toBe(first.id)
    await expect(f.jobs.create({ ...request, language: 'en' }, 'owner')).rejects.toThrow('different input')
    await expect(f.jobs.create({ ...request, stage: 'diarization' }, 'owner')).rejects.toThrow('different input')
    await expect(f.jobs.create({ ...request, language: '--invalid' }, 'owner')).rejects.toThrow('Invalid language')
  })

  it('survives a desktop HTTP reconnect, reuses one job and removes input before returning completion', async () => {
    let release
    let calls = 0
    const f = await fixture(async () => {
      calls++
      await new Promise(resolve => { release = resolve })
      return { device: 'test-cpu', model: 'fixture', modelVersion: '1', segments: [], speakers: [] }
    })
    const server = createHostServer({ state: f.state, jobs: f.jobs,
      pairing: { accepts: header => header === 'Bearer fixture' },
      capabilities: () => ({ capabilities: ['diarize'] }), jobOptions: () => ({}),
      })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    owned.push(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections() }))
    const base = `http://127.0.0.1:${server.address().port}`
    const headers = { authorization: 'Bearer fixture', 'content-type': 'application/json', connection: 'close' }
    const create = async () => (await fetch(`${base}/v1/jobs`, { method: 'POST', headers, body: JSON.stringify(f.request) })).json()
    const first = await create()
    expect((await create()).id).toBe(first.id)
    expect(first.owner).toBeUndefined()
    const upload = await fetch(`${base}/v1/jobs/${first.id}/audio`, { method: 'PUT', headers, body: f.audio })
    expect(upload.status).toBe(202)
    await upload.json()
    expect((await create()).id).toBe(first.id)
    expect(calls).toBe(1)
    release()
    await expect.poll(async () => {
      const response = await fetch(`${base}/v1/jobs/${first.id}`, { headers })
      return (await response.json()).status
    }).toBe('completed')
    const completed = await (await fetch(`${base}/v1/jobs/${first.id}`, { headers })).json()
    expect(completed.audioHash).toBe(f.request.audioHash)
    expect(completed.resultHash).toBe(hash(JSON.stringify(completed.result)))
    expect((await readdir(f.directory)).filter(file => file.endsWith('.audio'))).toEqual([])
    expect(() => f.jobs.get(first.id, 'Bearer stranger')).toThrow('No such job')
  })

  it('removes the input before a cancelled job reports cancelled', async () => {
    let started
    const running = new Promise(resolve => { started = resolve })
    const f = await fixture((_path, options) => new Promise((_resolve, reject) => {
      started()
      options.signal.addEventListener('abort', () => reject(new Error('aborted')))
    }))
    // What a client polling the job would find on disk the moment `cancelled` becomes visible.
    const update = f.jobs.update.bind(f.jobs)
    let audioWhenCancelled
    f.jobs.update = async (job, fields) => {
      if (fields.status === 'cancelled') audioWhenCancelled = (await readdir(f.directory)).filter(file => file.endsWith('.audio'))
      return update(job, fields)
    }
    const job = await f.jobs.create(f.request, 'owner')
    await f.jobs.upload(job.id, 'owner', Readable.from([f.audio]))
    await running
    await f.jobs.cancel(job.id, 'owner')
    await expect.poll(() => f.jobs.get(job.id, 'owner').status).toBe('cancelled')
    expect(audioWhenCancelled).toEqual([])
  })

  it('removes a partial upload before a cancelled upload reports cancelled', async () => {
    const f = await fixture(async () => { throw new Error('no execution expected') })
    const update = f.jobs.update.bind(f.jobs)
    let audioWhenCancelled
    f.jobs.update = async (job, fields) => {
      if (fields.status === 'cancelled') audioWhenCancelled = (await readdir(f.directory)).filter(file => file.endsWith('.audio'))
      return update(job, fields)
    }
    const job = await f.jobs.create(f.request, 'owner')
    // The first chunk reaches disk, then the upload stalls until it is cancelled.
    const input = new Readable({ read() {} })
    input.push(f.audio.subarray(0, 4))
    const uploading = f.jobs.upload(job.id, 'owner', input)
    await expect.poll(async () => (await readdir(f.directory)).filter(file => file.endsWith('.audio')).length).toBe(1)
    await f.jobs.cancel(job.id, 'owner')
    await expect(uploading).rejects.toThrow()
    expect(f.jobs.get(job.id, 'owner').status).toBe('cancelled')
    expect(audioWhenCancelled).toEqual([])
  })

  it('rejects changed bytes and records a failed job without executing a model', async () => {
    let calls = 0
    const f = await fixture(async () => { calls++ })
    const job = await f.jobs.create(f.request, 'owner')
    await expect(f.jobs.upload(job.id, 'owner', Readable.from([Buffer.alloc(f.audio.length)]))).rejects.toThrow('hash')
    expect(calls).toBe(0)
    expect(f.jobs.get(job.id, 'owner').status).toBe('failed')
    expect(f.state.activeJob).toBeNull()
    expect((await readdir(f.directory)).some(file => file.endsWith('.audio'))).toBe(false)
  })

  it('reopens durable job state without automatically restarting a model', async () => {
    const f = await fixture(async () => { throw new Error('must not execute') })
    const job = await f.jobs.create(f.request, 'owner')
    f.jobs.close()
    const restored = new WorkerJobs({ directory: f.directory, state: f.state, execute: () => {}, options: () => ({}) })
    await restored.initialize()
    owned.push(() => restored.close())
    expect(restored.get(job.id, 'owner').status).toBe('interrupted')
    expect((await restored.create(f.request, 'owner')).id).toBe(job.id)
  })
})

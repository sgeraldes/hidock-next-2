import { createHash, randomUUID } from 'crypto'
import { link, mkdir, readdir, readFile, writeFile, rename, rm } from 'fs/promises'
import { createReadStream, createWriteStream } from 'fs'
import { join } from 'path'
import { Transform } from 'stream'
import { pipeline } from 'stream/promises'
import { channelRequest } from './asr-channels.mjs'
import { asrWindowRequest } from './asr-windows.mjs'

const digest = value => createHash('sha256').update(value).digest('hex')
const fail = (status, message) => Object.assign(new Error(message), { status })
const terminal = new Set(['completed', 'failed', 'cancelled', 'interrupted'])
const validId = /^[a-f0-9-]{36}$/
const RECOVERY_MS = 15 * 60_000

/** One durable job identity survives desktop reconnects. Audio is never retained after execution. */
export class WorkerJobs {
  constructor({ directory, state, execute, options, maxBytes = 512 * 1024 ** 2, now = Date.now,
    retainInterrupted = () => false, recoveryIdentity = () => null }) {
    Object.assign(this, { directory, state, execute, options, maxBytes, now, retainInterrupted, recoveryIdentity })
    this.jobs = new Map()
    this.controllers = new Map()
    this.writes = Promise.resolve()
    this.creating = new Map()
    this.handoffs = new Map()
  }

  async initialize() {
    await mkdir(this.directory, { recursive: true })
    const entries = (await readdir(this.directory, { withFileTypes: true })).filter(entry => entry.isFile())
    const audioNames = new Set(entries.filter(entry => /^[a-f0-9-]{36}\.audio$/.test(entry.name)).map(entry => entry.name))
    for (const entry of entries) {
      if (/^[a-f0-9-]{36}\.handoff$/.test(entry.name)) {
        await rm(join(this.directory, entry.name), { force: true })
        continue
      }
      if (!/^[a-f0-9-]{36}\.json$/.test(entry.name)) continue
      const job = JSON.parse(await readFile(join(this.directory, entry.name), 'utf8'))
      if (!validId.test(job.id) || entry.name !== `${job.id}.json`) continue
      const audioName = `${job.id}.audio`
      const keep = this.canRecover(job) && audioNames.has(audioName)
      if (keep) audioNames.delete(audioName)
      if (!terminal.has(job.status) || (job.recoveryExpiresAt && !keep)) {
        if (!terminal.has(job.status)) job.status = 'interrupted'
        job.recoveryExpiresAt = keep ? job.recoveryExpiresAt : null
        job.error = keep ? 'Worker restarted. Verified input is retained briefly for explicit recovery.'
          : 'Worker restarted; input was removed. Explicitly restart this job.'
        job.revision++
        await this.persist(job)
      }
      this.jobs.set(job.id, job)
    }
    for (const name of audioNames) await rm(join(this.directory, name), { force: true })
    await this.expire()
    this.timer = setInterval(() => { void this.expire().catch(() => {}) }, 60_000)
    this.timer.unref()
  }

  canRecover(job) {
    return this.retainInterrupted() && ['running', 'interrupted'].includes(job.status) &&
      job.receivedBytes === job.bytes && Number.isFinite(job.recoveryExpiresAt) && job.recoveryExpiresAt > this.now() &&
      typeof job.recoveryModelIdentity === 'string' && job.recoveryModelIdentity === this.recoveryIdentity(job)
  }

  persist(job) {
    const content = JSON.stringify(job)
    const work = this.writes.then(async () => {
      const target = join(this.directory, `${job.id}.json`)
      await writeFile(`${target}.tmp`, content, { mode: 0o600, flush: true })
      await rename(`${target}.tmp`, target)
    })
    this.writes = work.catch(() => {})
    return work
  }

  view(job) {
    const { owner, key, pipelineId, recoveryModelIdentity, ...publicJob } = job
    return { ...publicJob, recoveryExpiresAt: job.status === 'interrupted' && this.canRecover(job) ? job.recoveryExpiresAt : null }
  }

  get(id, authorization) {
    const job = this.jobs.get(id)
    if (!job || job.owner !== digest(authorization)) throw fail(404, 'No such job')
    return job
  }

  async create(request, authorization) {
    let channels
    let windows
    try { channels = channelRequest(request); windows = asrWindowRequest(request) }
    catch (error) { throw fail(400, error.message) }
    if (channels.channelMode === 'separate' && request.stage !== 'transcription') {
      throw fail(400, 'Separate channel processing currently requires transcription stage')
    }
    if (!/^[a-f0-9]{64}$/.test(request.audioHash || '') ||
        !/^[a-zA-Z0-9_-]{16,128}$/.test(request.idempotencyKey || '') ||
        !Number.isSafeInteger(request.bytes) || request.bytes < 1 || request.bytes > this.maxBytes ||
        !['diarization', 'vad', 'transcription', 'alignment'].includes(request.stage) || !/^\.[a-z0-9]{1,8}$/i.test(request.extension || '')) {
      throw fail(400, 'Invalid job request')
    }
    if (request.language !== undefined && !/^(?:[a-z]{2,3}|auto)$/.test(request.language)) throw fail(400, 'Invalid language')
    if (request.recordingId !== undefined && (typeof request.recordingId !== 'string' ||
        !/^[a-zA-Z0-9_-]{1,128}$/.test(request.recordingId))) throw fail(400, 'Invalid recording identity')
    if (request.pipelineId !== undefined && (!request.recordingId || !validId.test(request.pipelineId) ||
        !['vad', 'transcription'].includes(request.stage))) throw fail(400, 'Invalid pipeline scope')
    const owner = digest(authorization)
    if (request.sensitivity !== undefined && (request.stage !== 'vad' ||
        !['silero-6.2-mono', 'silero-6.2-stereo'].includes(request.model) ||
        !['adaptive', 'standard', 'low', 'high'].includes(request.sensitivity))) throw fail(400, 'Invalid sensitivity')
    const key = digest(request.idempotencyKey)
    const existing = [...this.jobs.values()].find(job => job.owner === owner && job.key === key)
    if (existing) {
      if (existing.sensitivity !== request.sensitivity || existing.audioHash !== request.audioHash || existing.model !== request.model || existing.bytes !== request.bytes ||
          existing.stage !== request.stage || (existing.language || 'es') !== (request.language || 'es') ||
          (existing.recordingId || null) !== (request.recordingId || null) ||
          (existing.channelMode || 'mixed') !== channels.channelMode ||
          JSON.stringify(existing.channelMap || []) !== JSON.stringify(channels.channelMap) ||
          JSON.stringify(existing.activeChannels ?? null) !== JSON.stringify(channels.activeChannels ?? null) ||
          existing.segmentation !== windows.segmentation ||
          JSON.stringify(existing.speechWindowPolicy ?? {}) !== JSON.stringify(windows.speechWindowPolicy ?? {})) {
        throw fail(409, 'Idempotency key belongs to different input')
      }
      await this.creating.get(existing.id)
      return request.pipelineId && existing.pipelineId !== request.pipelineId
        ? { ...this.view(existing), pipelineMismatch: true }
        : this.view(existing)
    }
    if (this.jobs.size >= 1000) throw fail(429, 'Job history is full; wait for retention cleanup')
    const job = { id: randomUUID(), owner, key, audioHash: request.audioHash, bytes: request.bytes,
      model: request.model, extension: request.extension.toLowerCase(), stage: request.stage, language: request.language || 'es',
      recordingId: request.recordingId || null, ...channels, ...windows,
      ...(request.sensitivity && { sensitivity: request.sensitivity }),
      ...(request.pipelineId && { pipelineId: request.pipelineId }),
      status: 'awaiting-upload', revision: 1, createdAt: this.now(), updatedAt: this.now(),
      retention: { audio: request.pipelineId && request.stage === 'vad'
        ? 'until pipeline handoff, release, restart or 60 seconds after analysis'
        : 'deleted on completion, cancellation, failure or service restart', resultSeconds: 86400 } }
    this.jobs.set(job.id, job)
    const persisted = this.persist(job)
    this.creating.set(job.id, persisted)
    try { await persisted } catch (error) { this.jobs.delete(job.id); throw error }
    finally { this.creating.delete(job.id) }
    return this.view(job)
  }

  async update(job, fields) {
    Object.assign(job, fields, { revision: job.revision + 1, updatedAt: this.now() })
    await this.persist(job)
  }

  async releaseInput(id, authorization) {
    if (authorization !== undefined) this.get(id, authorization)
    const held = this.handoffs.get(id)
    if (!held) return
    await rm(held.path, { force: true })
    clearTimeout(held.timer)
    this.handoffs.delete(id)
  }

  async holdInput(job, audioPath) {
    if (job.stage !== 'vad' || !job.pipelineId || this.handoffs.size >= 2) return
    const path = join(this.directory, job.id + '.handoff')
    try { await link(audioPath, path) } catch { return } // Unsupported volume. Fall back to normal upload.
    const timer = setTimeout(() => { void this.releaseInput(job.id).catch(() => {}) }, 60_000)
    timer.unref()
    this.handoffs.set(job.id, { path, timer, expires: this.now() + 60_000 })
  }

  async reuse(id, authorization, sourceId) {
    const job = this.get(id, authorization)
    const source = this.get(sourceId, authorization)
    const held = this.handoffs.get(sourceId)
    if (job.id === source.id || !job.pipelineId || job.pipelineId !== source.pipelineId || job.recordingId !== source.recordingId ||
        job.audioHash !== source.audioHash || job.bytes !== source.bytes || job.extension !== source.extension ||
        source.status !== 'completed') throw fail(409, 'Different pipeline input')
    if (!held || held.expires <= this.now()) return this.view(job)
    if (!this.state.canAdmit()) throw fail(429, 'Worker is busy or paused')
    if (job.status !== 'awaiting-upload') return this.view(job)
    const stream = createReadStream(held.path)
    try { return await this.upload(id, authorization, stream) }
    finally { stream.destroy(); await this.releaseInput(sourceId) }
  }

  async upload(id, authorization, input) {
    const job = this.get(id, authorization)
    if (job.status !== 'awaiting-upload') throw fail(409, 'Job already accepted input; observe its existing identity')
    if (!this.state.canAdmit()) throw fail(429, 'Worker is busy or paused')
    const controller = this.reserve(job)
    this.telemetry?.phase(job.telemetryId, 'uploading')
    job.status = 'uploading'
    const audioPath = join(this.directory, `${id}.audio`)
    let accepted = false
    try {
      await this.update(job, { status: 'uploading' })
      const hash = createHash('sha256')
      let bytes = 0
      const meter = new Transform({ transform(chunk, _encoding, callback) {
        bytes += chunk.length
        if (bytes > job.bytes) { callback(fail(413, 'Audio exceeds declared size')); return }
        hash.update(chunk)
        callback(null, chunk)
      } })
      await pipeline(input, meter, createWriteStream(audioPath, { flags: 'wx', mode: 0o600, flush: true }),
        { signal: controller.signal })
      if (bytes !== job.bytes || hash.digest('hex') !== job.audioHash) throw fail(422, 'Audio hash or size mismatch')
      const recoveryModelIdentity = this.retainInterrupted() ? this.recoveryIdentity(job) : null
      await this.update(job, { status: 'running', receivedBytes: bytes, recoveryModelIdentity,
        recoveryExpiresAt: recoveryModelIdentity ? this.now() + RECOVERY_MS : null })
      this.telemetry?.phase(job.telemetryId, job.stage === 'vad' ? 'detecting audio activity' : job.stage === 'transcription' ? 'loading / transcribing' : job.stage === 'alignment' ? 'loading / aligning words' : 'loading / diarizing')
      accepted = true
      // Disconnecting the desktop does not cancel an accepted job. Cancel has its own authenticated route.
      void this.run(job, audioPath, controller).catch(error => console.error('[Jobs] Could not persist terminal state:', error.message))
      return this.view(job)
    } catch (error) {
      // Same order as run(): the partial input goes before the terminal state is visible.
      await rm(audioPath, { force: true }).catch(() => {})
      await this.update(job, { status: controller.signal.aborted ? 'cancelled' : 'failed', error: error.message, recoveryExpiresAt: null })
      throw error
    } finally {
      if (!accepted) {
        await this.cleanup(job, audioPath, controller)
      }
    }
  }

  reserve(job) {
    const controller = new AbortController()
    job.telemetryId = this.telemetry?.start(job.stage, job.model, job.recordingId, job.id)
    this.state.activeJob = controller
    this.controllers.set(job.id, controller)
    return controller
  }

  /** Only the same authenticated owner can resume the same interrupted local operation. */
  async recover(id, authorization, expectedRevision) {
    const job = this.get(id, authorization)
    if (job.status !== 'interrupted' || job.revision !== expectedRevision || !this.canRecover(job)) {
      throw fail(409, 'Observe the current job revision before requesting recovery')
    }
    if (!this.state.canAdmit()) throw fail(429, 'Worker is busy or paused')
    const controller = this.reserve(job)
    const audioPath = join(this.directory, `${id}.audio`)
    try {
      const checksum = createHash('sha256')
      let bytes = 0
      for await (const chunk of createReadStream(audioPath, { signal: controller.signal })) {
        bytes += chunk.length
        if (bytes > job.bytes) throw fail(422, 'Retained input is larger than the accepted job')
        checksum.update(chunk)
      }
      if (bytes !== job.bytes || checksum.digest('hex') !== job.audioHash) {
        throw fail(422, 'Retained input does not match the accepted job')
      }
      if (!this.canRecover(job)) throw fail(409, 'Retained input expired during verification')
      await this.update(job, { status: 'running', error: null, recoveryExpiresAt: null })
      void this.run(job, audioPath, controller).catch(error =>
        console.error('[Jobs] Could not persist terminal state:', error.message))
      return this.view(job)
    } catch (error) {
      try {
        await rm(audioPath, { force: true })
        await this.update(job, { status: controller.signal.aborted ? 'cancelled' : 'failed',
          error: error.message, recoveryExpiresAt: null })
      } finally {
        await this.cleanup(job, audioPath, controller)
      }
      throw error
    }
  }

  async run(job, audioPath, controller) {
    try {
      const base = this.options()
      // Every worker the supervisor starts for this job is listed, and removed when it exits.
      const tracked = this.telemetry && job.telemetryId
        ? { spawnFn: this.telemetry.spawnFor(job.telemetryId, 'job-worker', base.spawnFn || undefined) } : {}
      const result = await this.execute(audioPath, { ...base, ...tracked, stage: job.stage, language: job.language, model: job.model, fallbackModel: job.model,
        extension: job.extension, signal: controller.signal,
        channelMode: job.channelMode || 'mixed', channelMap: job.channelMap || [], activeChannels: job.activeChannels,
        sensitivity: job.sensitivity, segmentation: job.segmentation, speechWindowPolicy: job.speechWindowPolicy })
      if (controller.signal.aborted) throw new Error('Job cancelled')
      await this.holdInput(job, audioPath)
      await rm(audioPath, { force: true })
      if (controller.signal.aborted) throw new Error('Job cancelled')
      await this.update(job, { status: 'completed', result, resultHash: digest(JSON.stringify(result)), recoveryExpiresAt: null })
    } catch (error) {
      await this.releaseInput(job.id).catch(() => {})
      // The input goes before the terminal state is visible, as on success: a client that reads
      // `cancelled` must not find the audio still on disk. A failed delete is retried and reported
      // as cleanup-failed by cleanup() below.
      await rm(audioPath, { force: true }).catch(() => {})
      await this.update(job, { status: controller.signal.aborted ? 'cancelled' : 'failed', error: error.message, recoveryExpiresAt: null })
    } finally {
      await this.cleanup(job, audioPath, controller)
    }
  }

  async cleanup(job, audioPath, controller) {
    try { await rm(audioPath, { force: true }) }
    catch (error) {
      await this.update(job, { status: 'cleanup-failed', error: 'Input deletion pending: ' + error.message })
    } finally {
      this.controllers.delete(job.id)
      if (this.state.activeJob === controller) this.state.activeJob = null
      this.telemetry?.finish(job.telemetryId, job.status, job.result?.device || null, job.result)
    }
  }

  async cancel(id, authorization) {
    const job = this.get(id, authorization)
    const running = this.controllers.get(id)
    running?.abort()
    if (job.status === 'awaiting-upload') await this.update(job, { status: 'cancelled' })
    if (!running && job.status === 'interrupted' && job.recoveryExpiresAt) {
      await rm(join(this.directory, `${id}.audio`), { force: true })
      await this.update(job, { status: 'cancelled', recoveryExpiresAt: null })
    }
    return this.view(job)
  }

  async expire() {
    for (const [id, entry] of this.handoffs) {
      if (entry.expires <= this.now()) await this.releaseInput(id)
    }
    for (const job of this.jobs.values()) {
      if (job.status === 'interrupted' && job.recoveryExpiresAt && !this.canRecover(job) && !this.controllers.has(job.id)) {
        await rm(join(this.directory, `${job.id}.audio`), { force: true })
        await this.update(job, { recoveryExpiresAt: null, error: 'Retained input removed under the host policy.' })
      }
      if (job.status === 'cleanup-failed') {
        try {
          await rm(join(this.directory, `${job.id}.audio`), { force: true })
          await this.update(job, { status: 'failed', error: 'Temporary input removed; review the interrupted job before retrying' })
        } catch { /* Keep the visible cleanup failure and retry next sweep. */ }
      }
      const ttl = terminal.has(job.status) ? 86400_000 : job.status === 'awaiting-upload' ? 600_000 : Infinity
      if (this.now() - job.updatedAt < ttl) continue
      // Remove admission synchronously; an upload cannot begin during disk deletion.
      this.jobs.delete(job.id)
      try { await rm(join(this.directory, `${job.id}.json`), { force: true }) }
      catch (error) { this.jobs.set(job.id, job); throw error }
    }
  }

  close() {
    clearInterval(this.timer)
    for (const controller of this.controllers.values()) controller.abort()
    return Promise.all([...this.handoffs.keys()].map(id => this.releaseInput(id).catch(() => {})))
  }
}

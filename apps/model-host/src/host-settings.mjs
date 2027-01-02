import { threadEnv } from './diarize.mjs'

const BACKENDS = ['automatic', 'cpu', 'cuda', 'vulkan']
const badRequest = message => Object.assign(new Error(message), { status: 400 })

/** Host-owned settings. Keep existing jobs on their original configuration. */
export function createHostSettings(config, { gpu, offers, save, readStorage }) {
  let backend = BACKENDS.includes(config.executionBackend) ? config.executionBackend : 'automatic'
  let cpuPercent = Number.isInteger(config.cpuPercent) && config.cpuPercent >= 1 && config.cpuPercent <= 100
    ? config.cpuPercent : 50
  let admissionPaused = config.admissionPaused === true
  let modelStorage
  let minCudaFreeMiB = Number.isInteger(config.minCudaFreeMiB) && config.minCudaFreeMiB >= 0 ? config.minCudaFreeMiB : 0
  let temporaryAudio = config.temporaryAudio === 'recover-interrupted' ? config.temporaryAudio : 'erase'

  function get() {
    const engines = offers()
    const supported = ['automatic', 'cpu', ...BACKENDS.slice(2).filter(value =>
      (value !== 'cuda' || gpu) && engines.some(engine => engine.backend === value))]
    return {
      version: 1, backend, supportedBackends: supported, cpuPercent,
      workerThreads: Number(threadEnv(cpuPercent).HIDOCK_DIARIZATION_THREADS),
      parallelJobs: 1, admissionPaused, temporaryAudio, minCudaFreeMiB, modelStorage,
      engines: engines.map(engine => ({ ...engine, permitted: allows(engine.backend) })),
    }
  }

  function allows(device) {
    return backend === 'automatic' || backend === device
  }

  function update(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body) || !Object.keys(body).length ||
        Object.keys(body).some(key => !['backend', 'cpuPercent', 'temporaryAudio', 'minCudaFreeMiB'].includes(key))) {
      throw badRequest('Choose a backend, resource budget or temporary audio policy')
    }
    if ('backend' in body && !get().supportedBackends.includes(body.backend)) {
      throw badRequest('The selected backend has no validated runtime on this host')
    }
    if ('cpuPercent' in body && (!Number.isInteger(body.cpuPercent) || body.cpuPercent < 1 || body.cpuPercent > 100)) {
      throw badRequest('Set a worker CPU thread budget from 1 to 100 percent')
    }
    if ('temporaryAudio' in body && !['erase', 'recover-interrupted'].includes(body.temporaryAudio)) {
      throw badRequest('Choose a supported temporary audio policy')
    }
    if ('minCudaFreeMiB' in body && (!Number.isInteger(body.minCudaFreeMiB) || body.minCudaFreeMiB < 0 ||
        (body.minCudaFreeMiB > 0 && (!gpu || !gpu.vramMiB || body.minCudaFreeMiB > gpu.vramMiB)))) {
      throw badRequest('Choose a CUDA memory threshold within this host GPU capacity')
    }
    const next = { executionBackend: body.backend ?? backend, cpuPercent: body.cpuPercent ?? cpuPercent,
      ...(body.temporaryAudio !== undefined && { temporaryAudio: body.temporaryAudio }),
      ...(body.minCudaFreeMiB !== undefined && { minCudaFreeMiB: body.minCudaFreeMiB }) }
    save(next)
    backend = next.executionBackend
    cpuPercent = next.cpuPercent
    temporaryAudio = next.temporaryAudio ?? temporaryAudio
    minCudaFreeMiB = next.minCudaFreeMiB ?? minCudaFreeMiB
    return get()
  }

  function setAdmission(paused) {
    save({ admissionPaused: paused })
    admissionPaused = paused
  }

  async function refreshStorage() {
    if (readStorage) modelStorage = await readStorage()
  }

  function cudaAdmission(snapshot, now = Date.now()) {
    if (!minCudaFreeMiB) return null
    const age = now - Date.parse(snapshot.gpuSampledAt)
    const device = snapshot.gpu
    if (!device || !(age >= 0 && age <= 10_000) || !Number.isFinite(device.usedMiB) || !Number.isFinite(device.totalMiB)) {
      return 'Waiting for a fresh GPU memory reading'
    }
    return device.totalMiB - device.usedMiB < minCudaFreeMiB ? 'Waiting for the configured minimum free CUDA memory' : null
  }

  return { get, allows, update, setAdmission, refreshStorage, cudaAdmission, cpuPercent: () => cpuPercent, paused: () => admissionPaused, getBackend: () => backend, retainInterrupted: () => temporaryAudio === 'recover-interrupted' }
}

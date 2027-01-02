import { it, expect } from 'vitest'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { start } from '../src/main.mjs'
import { createHostSettings } from '../src/host-settings.mjs'

it('publishes the validated backend inventory and preserves a disallowed model choice without advertising it as permitted', () => {
  const offers = () => [
    { stage: 'transcription', model: 'test-cpu', backend: 'cpu' },
    { stage: 'live-transcription', model: 'test-cuda', backend: 'cuda' },
  ]
  let persisted
  const settings = createHostSettings({}, { gpu: { name: 'test GPU' }, offers, save: patch => { persisted = patch } })
  const activated = settings.update({ backend: 'cpu', cpuPercent: 25 })
  expect(persisted).toEqual({ executionBackend: 'cpu', cpuPercent: 25 })
  expect(activated.supportedBackends).toEqual(['automatic', 'cpu', 'cuda'])
  expect(activated.engines.map(engine => engine.permitted)).toEqual([true, false])
  expect(() => settings.update({ backend: 'vulkan' })).toThrow(/no validated runtime/)
  expect(settings.get()).toEqual(activated)
})

it('uses current free CUDA memory at admission and treats stale samples as unavailable', () => {
  const settings = createHostSettings({}, { gpu: { name: 'test GPU', vramMiB: 8192 }, offers: () => [], save() {} })
  expect(settings.cudaAdmission({}, 12_000)).toBeNull()
  settings.update({ minCudaFreeMiB: 2048 })
  const sample = { gpu: { totalMiB: 8192, usedMiB: 7000 }, gpuSampledAt: new Date(10_000).toISOString() }
  expect(settings.cudaAdmission(sample, 12_000)).toMatch(/minimum free/)
  sample.gpu.usedMiB = 6000
  expect(settings.cudaAdmission(sample, 12_000)).toBeNull()
  expect(settings.cudaAdmission(sample, 21_000)).toMatch(/fresh GPU/)
  expect(() => settings.update({ minCudaFreeMiB: 9000 })).toThrow(/GPU capacity/)
})

it('applies and persists paired controls over a socket, drains active jobs and rejects incompatible routes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'next-host-settings-'))
  const overrides = { port: 0, bindAddress: '127.0.0.1', ffmpegPath: process.execPath }
  let host
  const close = instance => new Promise(resolve => instance.server.close(resolve))
  await (async () => {
    host = await start({ root, overrides, startReady: true })
    let token
    const paired = await fetch(`http://127.0.0.1:${host.port}/pair`, {
      method: 'POST', body: JSON.stringify({ code: '' }),
    })
    expect(paired.status).toBe(200)
    token = (await paired.json()).token
    const request = (path, method = 'GET', body, paired = true) =>
      fetch(`http://127.0.0.1:${host.port}${path}`, {
        method,
        ...(paired ? { headers: { authorization: `Bearer ${token}` } } : {}),
        ...(body ? { body: JSON.stringify(body) } : {}),
      })
    expect((await request('/v1/host-settings', 'GET', undefined, false)).status).toBe(401)
    expect((await request('/v1/host-control', 'POST', { action: 'pause-admission' }, false)).status).toBe(401)
    expect((await request('/v1/host-settings', 'PUT', { backend: 'vulkan' })).status).toBe(400)
    expect((await request('/v1/host-settings', 'PUT', { cpuPercent: 0 })).status).toBe(400)
    expect((await request('/v1/host-settings', 'PUT', { backend: 'cpu', cpuPercent: 25 })).status).toBe(200)
    const inventory = await (await request('/v1/capabilities')).json()
    expect(inventory.hostSettings).toMatchObject({ backend: 'cpu', cpuPercent: 25,
      supportedBackends: ['automatic', 'cpu'] })
    expect(inventory.hostSettings.engines).toContainEqual(expect.objectContaining({
      stage: 'vad', backend: 'cpu', permitted: true,
    }))
    expect(inventory.realtimeAsrModels).toEqual([])
    expect(inventory.textGeneration.ready).toBe(false)
    const active = new AbortController()
    host.state.activeJob = active
    expect((await request('/v1/host-settings', 'PUT', { cpuPercent: 50 })).status).toBe(409)
    const paused = await (await request('/v1/host-control', 'POST', { action: 'pause-admission' })).json()
    expect(paused).toMatchObject({ settings: { admissionPaused: true }, state: 'busy' })
    expect(active.signal.aborted).toBe(false)
    host.state.activeJob = null
    expect(host.state.publicState()).toBe('paused')
    expect(host.state.canAdmit()).toBe(false)
    expect(JSON.parse(await readFile(join(root, 'config.json'), 'utf8'))).toEqual({
      executionBackend: 'cpu', cpuPercent: 25, admissionPaused: true,
    })
    await close(host)
    host = await start({ root, overrides, startReady: true })
    const reopened = await (await request('/v1/host-settings')).json()
    expect(reopened).toMatchObject({ settings: { admissionPaused: true, cpuPercent: 25 }, state: 'paused' })
    const resumed = await (await request('/v1/host-control', 'POST', { action: 'resume-admission' })).json()
    expect(resumed).toMatchObject({ settings: { admissionPaused: false }, state: 'ready' })
    expect(host.state.canAdmit()).toBe(true)
  })().finally(async () => {
    if (host?.server.listening) await close(host)
    await rm(root, { recursive: true, force: true })
  })
}, 15_000)

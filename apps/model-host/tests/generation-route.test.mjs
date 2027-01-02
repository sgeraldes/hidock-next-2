import { afterEach, expect, it, vi } from 'vitest'
import { request as httpRequest } from 'node:http'
import { createHostServer } from '../src/server.mjs'
import { validateNativeGenerationResult } from '../src/generation.mjs'
import { HostState, READY } from '../src/state.mjs'
const owned = []
afterEach(async () => { for (const close of owned.splice(0).reverse()) await close() })
const modelVersion = 'fixture-version'
const body = { messages: [{ role: 'user', content: 'Synthetic test' }], maxOutputTokens: 32, expectedModelVersion: modelVersion }
const result = { text: 'Synthetic result', model: 'fixture-model', modelVersion, device: 'cuda', inputTokens: 5, outputTokens: 2 }
async function fixture({ ready = true, run = vi.fn(async () => result), decide, profiles } = {}) {
  const state = new HostState({ initial: READY })
  const server = createHostServer({ state, pairing: { accepts: value => value === 'Bearer fixture' },
    capabilities: () => ({ capabilities: [] }), decide, generation: {
      profile: id => id === undefined ? { ready, modelVersion, model: result.model } : profiles?.[id],
      profiles: profiles ? () => profiles : undefined, run,
    } })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  owned.push(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections() }))
  const base = `http://127.0.0.1:${server.address().port}`
  const post = (value = body, token = 'Bearer fixture') => fetch(base + '/v1/generate', {
    method: 'POST', headers: { authorization: token, 'content-type': 'application/json' }, body: JSON.stringify(value) })
  return { state, base, post, run }
}
it('rejects unpaired, incompatible and busy requests before native execution', async () => {
  const f = await fixture()
  expect((await f.post(body, 'Bearer wrong')).status).toBe(401)
  expect((await f.post({ ...body, expectedModelVersion: 'old' })).status).toBe(409)
  expect((await f.post({ ...body, maxOutputTokens: 9000 })).status).toBe(400)
  f.state.activeJob = new AbortController()
  expect((await f.post()).status).toBe(409)
  expect(f.run).not.toHaveBeenCalled()
  const unavailable = await fixture({ ready: false })
  expect((await unavailable.post()).status).toBe(503)
})
it('advertises and accepts only the selected, ready benchmark profile', async () => {
  const profiles = {
    speed: { ready: true, model: 'speed-fixture', modelVersion: 'speed-revision' },
    precision: { ready: false, model: 'precision-fixture', modelVersion: 'precision-revision' },
  }
  const speedResult = { ...result, model: profiles.speed.model, modelVersion: profiles.speed.modelVersion, profile: 'speed' }
  const resultForProfile = vi.fn(async () => speedResult)
  const f = await fixture({ ready: false, profiles, run: resultForProfile })
  const get = path => fetch(f.base + path, { headers: { authorization: 'Bearer fixture' } })
  expect((await (await get('/v1/capabilities')).json()).generationProfiles).toEqual(profiles)
  expect((await (await get('/v1/health')).json()).generationProfiles).toEqual(profiles)
  expect((await f.post({ ...body, profile: 'toString' })).status).toBe(400)
  expect((await f.post({ ...body, profile: 'precision', expectedModelVersion: 'precision-revision' })).status).toBe(503)
  expect((await f.post({ ...body, profile: 'speed' })).status).toBe(409)
  expect(resultForProfile).not.toHaveBeenCalled()
  const speed = { ...body, profile: 'speed', expectedModelVersion: 'speed-revision' }
  expect(await (await f.post(speed)).json()).toEqual(speedResult)
  resultForProfile.mockResolvedValueOnce({ ...speedResult, profile: 'precision' })
  expect((await f.post(speed)).status).toBe(502)
})

it('prevents a decision model loading while another heavy worker owns the host', async () => {
  const decide = { decide: vi.fn(), stop: vi.fn() }
  const f = await fixture({ decide })
  f.state.activeJob = new AbortController()
  const response = await fetch(f.base + '/v1/systemone', { method: 'POST', headers: { authorization: 'Bearer fixture' },
    body: JSON.stringify({ model: 'clef-flash', state: 'Synthetic fixture', questions: { relevant: { type: 'noul' } } }) })
  expect(response.status).toBe(409)
  expect(decide.decide).not.toHaveBeenCalled()
})
it('returns measured usage and releases admission only after native cleanup', async () => {
  const f = await fixture()
  const response = await f.post()
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual(result)
  expect(f.state.activeJob).toBeNull()
})
it('holds admission after client disconnect until owned teardown settles', async () => {
  let workerSignal, finish
  const run = vi.fn((_body, { signal }) => { workerSignal = signal; return new Promise((_resolve, reject) => { finish = () => reject(Error('stopped')) }) })
  const f = await fixture({ run })
  const request = httpRequest(f.base + '/v1/generate', { method: 'POST', headers: { authorization: 'Bearer fixture', 'content-type': 'application/json' } })
  request.on('error', () => {})
  request.end(JSON.stringify(body))
  await expect.poll(() => run.mock.calls.length).toBe(1)
  request.destroy()
  await expect.poll(() => workerSignal.aborted).toBe(true)
  expect((await f.post()).status).toBe(409)
  finish()
  await expect.poll(() => f.state.activeJob).toBeNull()
})

it.each([['length', 'truncated-json'], ['stop', 'invalid-json']])(
  'reports a safe output phase when native JSON ends with %s', async (finishReason, code) => {
    const run = vi.fn(async () => validateNativeGenerationResult({
      choices: [{ finish_reason: finishReason, message: { content: '{"synthetic-private-output":"' } }],
      usage: { prompt_tokens: 5, completion_tokens: 12 },
    }, 32, true))
    const f = await fixture({ run })
    const response = await f.post({ ...body, jsonMode: true })
    expect(response.status).toBe(502)
    expect(await response.json()).toEqual({
      error: 'Managed generation failed; no fallback', failure: { phase: 'output', code },
    })
    expect(f.state.activeJob).toBeNull()
    const monitor = await fetch(f.base + '/telemetry')
    const safe = await monitor.text()
    expect(safe).not.toMatch(/synthetic-private-output|Bearer fixture|Synthetic test/)
    expect(JSON.parse(safe).recentJobs[0]).toMatchObject({ stage: 'generation', status: 'failed' })
    expect(run).toHaveBeenCalledOnce()
  },
)

it('never serializes diagnostics from an unrecognized error or looks up caller-provided codes', async () => {
  const f = await fixture({ run: vi.fn(async () => {
    throw Object.assign(new Error('Bearer synthetic-secret; output: synthetic-private-output'), {
      code: 'truncated-json', phase: 'output',
    })
  }) })
  const response = await f.post()
  expect(response.status).toBe(502)
  expect(await response.json()).toEqual({
    error: 'Managed generation failed; no fallback', failure: { phase: 'unknown', code: 'unknown' },
  })
  expect(f.state.activeJob).toBeNull()
})

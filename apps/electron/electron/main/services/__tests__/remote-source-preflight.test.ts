// @vitest-environment node
import { afterEach, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { createServer, type Server } from 'node:http'
import { createHostServer } from '../../../../../model-host/src/server.mjs'
import { HostState, READY } from '../../../../../model-host/src/state.mjs'
import { WorkerJobs } from '../../../../../model-host/src/jobs.mjs'
import { runSourcePreflight } from '../../../../../model-host/src/source-preflight.mjs'
import { inspectRemoteSource, permitsRemoteSourcePreflight, SOURCE_PREFLIGHT_MODEL,
  validateRemoteSourcePreflight } from '../remote-source-preflight'
import type { RemoteJobIdentity } from '../remote-worker-jobs'
import type { AudioNullEvidence } from '../audio-null-signal'

const require = createRequire(import.meta.url)
const ffmpegPath = require('ffmpeg-static') as string | null
const hash = 'a'.repeat(64)
const durationSeconds = 2
const layout = { container: 'wav', codec: 'pcm_s16le', channels: 1, sampleRate: 16000, durationSeconds,
  durationSource: 'decoder-probe', originalSha256: hash } as const
const quiet: AudioNullEvidence = { category: 'noise', duration: 2, contradicted: true, windowMs: 10,
  thresholds: [-70, -60, -50, -40, -30, -20],
  channels: [{ kind: 'quiet', peak: 20, counts: [200, 0, 0, 0, 0, 0], longest: [200, 0, 0, 0, 0, 0], noiseFloor: null }] }
const facts = {
  model: SOURCE_PREFLIGHT_MODEL, modelVersion: '1', sourcePreflightVersion: 1,
  sourceAudioSha256: hash, decodedFrames: 32000, decodedSampleRate: 16000, layout, nullSignal: quiet,
  tracks: [{ sourceChannel: 0, model: 'energy-vad-safety-v1', modelVersion: '1', status: 'no_speech',
    durationSeconds, activityIntervals: [], nonSilentSeconds: 0, nonSilentRatio: 0 }]
}
const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

it('applies the quiet contradiction decision locally and rejects changed source identity or incomplete PCM', () => {
  expect(validateRemoteSourcePreflight(facts, hash, 'wav', false).evidence).toBeNull()
  expect(validateRemoteSourcePreflight(facts, hash, 'wav', true).evidence?.category).toBe('noise')
  expect(() => validateRemoteSourcePreflight(facts, 'b'.repeat(64), 'wav', true)).toThrow('different or incomplete')
  expect(() => validateRemoteSourcePreflight({ ...facts, decodedFrames: 1000 }, hash, 'wav', false)).toThrow('different or incomplete')
})

it('gates preflight on a positively remote audio route and keeps a local VAD selection', () => {
  const input = { explicitRemote: false, provider: 'local-asr', localVad: false, offlinePilot: false }
  expect(permitsRemoteSourcePreflight(input)).toBe(false)
  expect(permitsRemoteSourcePreflight({ ...input, location: 'auto' })).toBe(false)
  expect(permitsRemoteSourcePreflight({ ...input, location: 'remote' })).toBe(true)
  expect(permitsRemoteSourcePreflight({ ...input, explicitRemote: true, localVad: true })).toBe(false)
  expect(permitsRemoteSourcePreflight({ ...input, provider: 'remote-worker', offlinePilot: true })).toBe(false)
})

it.skipIf(!ffmpegPath)('uses the actual worker job and host capability to validate split original-audio evidence', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'next-preflight-client-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  const sampleRate = 16000
  const frames = sampleRate * 2
  const bytes = Buffer.alloc(44 + frames * 4)
  bytes.write('RIFF', 0); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write('WAVEfmt ', 8)
  bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(2, 22)
  bytes.writeUInt32LE(sampleRate, 24); bytes.writeUInt32LE(sampleRate * 4, 28)
  bytes.writeUInt16LE(4, 32); bytes.writeUInt16LE(16, 34)
  bytes.write('data', 36); bytes.writeUInt32LE(bytes.length - 44, 40)
  const path = join(dir, 'fixture.wav')
  await writeFile(path, bytes)
  const slowHost = createServer((_req, res) => { res.writeHead(504); res.end() })
  cleanups.push(() => new Promise(resolve => { slowHost.close(() => resolve()); slowHost.closeAllConnections() }))
  slowHost.listen(0, '127.0.0.1')
  await once(slowHost, 'listening')
  await expect(inspectRemoteSource({
    path, recordingId: 'timeout-fixture', base: 'http://127.0.0.1:' + (slowHost.address() as { port: number }).port,
    token: 'fixture pair', shouldContinue: () => true, contradicted: false, signal: AbortSignal.timeout(5000),
    store: { load: () => undefined, save: () => { throw Error('No upload expected') } }
  })).rejects.toThrow('timed out')
  const state = new HostState({ initial: READY })
  const jobs = new WorkerJobs({
    directory: join(dir, 'jobs'), state, execute: runSourcePreflight, options: () => ({ ffmpegPath })
  })
  await jobs.initialize()
  cleanups.push(async () => { jobs.close(); await jobs.writes })
  const token = 'fixture pair'
  const host: Server = createHostServer({ jobs, state,
    pairing: { accepts: (authorization: string) => authorization === 'Bearer ' + token },
    capabilities: () => ({ capabilities: ['vad'], vadModels: [SOURCE_PREFLIGHT_MODEL], sourcePreflight: 1 }),
  })
  cleanups.push(() => new Promise(resolve => { host.close(() => resolve()); host.closeAllConnections() }))
  host.listen(0, '127.0.0.1')
  await once(host, 'listening')
  const base = 'http://127.0.0.1:' + (host.address() as { port: number }).port
  const saved = new Map<string, RemoteJobIdentity>(), results = new Map<string, unknown>()
  const out = await inspectRemoteSource({
    path, recordingId: 'remote-preflight-fixture', base, token, shouldContinue: () => true, contradicted: false,
    signal: AbortSignal.timeout(10000),
    store: { load: key => saved.get(key), save: (key, identity) => saved.set(key, identity),
      loadResult: key => results.get(key), saveResult: (key, result) => results.set(key, result) },
  })
  expect(out?.layout.originalSha256).toBe(createHash('sha256').update(await readFile(path)).digest('hex'))
  expect(out?.tracks.map(track => track.status)).toEqual(['no_speech', 'no_speech'])
  expect(out?.evidence?.category).toBe('silent')
  expect([...saved.values()]).toMatchObject([{ observedStatus: 'completed',
    request: { stage: 'vad', model: SOURCE_PREFLIGHT_MODEL, recordingId: 'remote-preflight-fixture' } }])
})

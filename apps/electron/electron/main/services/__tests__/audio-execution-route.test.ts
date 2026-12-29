// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { resolveAudioRoute } from '../audio-execution-route'

const cohere = 'CohereLabs/cohere-transcribe-03-2026'
const vibevoice = 'microsoft/VibeVoice-ASR'
const input = { provider: 'remote-worker', language: 'es', geminiModel: 'cloud-model', base: 'https://worker.example', token: 'test-token' }
const capabilities = (overrides = {}) => ({ protocolVersion: 1, stages: ['transcription'],
  models: [cohere, vibevoice], defaultAsrModel: vibevoice, ...overrides })
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

describe('audio execution routing', () => {
  it.each(['muse-voice', 'mai-transcribe-2'])('keeps %s in the cloud', async provider => {
    const request = vi.fn()
    await expect(resolveAudioRoute({ ...input, provider }, request))
      .resolves.toMatchObject({ provider, execution: 'cloud' })
    expect(request).not.toHaveBeenCalled()
  })
  it.each(['nvidia/parakeet-tdt-0.6b-v3', 'Qwen/Qwen3-ASR-0.6B',
    'nvidia/nemotron-3.5-asr-streaming-0.6b'])('routes explicitly selected %s only when validated remotely', async model => {
    const configured = { ...input, provider: 'remote-worker', remoteAsrModel: model, language: 'auto' }
    await expect(resolveAudioRoute(configured, vi.fn().mockResolvedValue(response(capabilities({ models: [model] })))))
      .resolves.toMatchObject({ model, execution: 'remote' })
    await expect(resolveAudioRoute(configured, vi.fn().mockResolvedValue(response(capabilities()))))
      .rejects.toThrow('not advertised')
  })
  it.each([undefined, 'auto'])('rejects remote Cohere language %s ', async language => {
    const request = vi.fn().mockResolvedValue(response(capabilities()))
    await expect(resolveAudioRoute({ ...input, language, remoteAsrModel: cohere }, request))
      .rejects.toThrow('explicit language')
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('rejects a remote default Cohere model with automatic language', async () => {
    await expect(resolveAudioRoute({ ...input, provider: 'remote-worker', language: 'auto' },
      vi.fn().mockResolvedValue(response(capabilities({ defaultAsrModel: cohere })))))
      .rejects.toThrow('explicit language')
  })

  it('allows explicitly selected language for remote Cohere and auto language for remote VibeVoice', async () => {
    const request = vi.fn().mockImplementation(async () => response(capabilities()))
    await expect(resolveAudioRoute({ ...input, remoteAsrModel: cohere }, request))
      .resolves.toMatchObject({ execution: 'remote', model: cohere })
    await expect(resolveAudioRoute({ ...input, remoteAsrModel: vibevoice, language: 'auto' }, request))
      .resolves.toMatchObject({ execution: 'remote', model: vibevoice, host: 'worker.example' })
  })

  it('selects the advertised remote default through an authenticated request without redirects', async () => {
    const request = vi.fn().mockResolvedValue(response(capabilities()))
    await expect(resolveAudioRoute({ ...input, provider: 'remote-worker' }, request))
      .resolves.toEqual({ provider: 'remote-worker', execution: 'remote', model: vibevoice, host: 'worker.example' })
    expect(request).toHaveBeenCalledWith('https://worker.example/v1/capabilities', expect.objectContaining({
      headers: { authorization: 'Bearer test-token' }, redirect: 'error', signal: expect.any(AbortSignal)
    }))
  })

  it.each([
    { defaultAsrModel: 'unrecognized-model', models: ['unrecognized-model'] },
    { models: [cohere] },
    { stages: ['diarization'] },
    { protocolVersion: 2 }
  ])('rejects unadvertised or unsupported defaults: %j', async (caps) => {
    await expect(resolveAudioRoute({ ...input, provider: 'remote-worker' },
      vi.fn().mockResolvedValue(response(capabilities(caps))))) .rejects.toThrow('not advertised')
  })

  it('does not send credentials over non-loopback HTTP', async () => {
    const request = vi.fn()
    await expect(resolveAudioRoute({ ...input, base: 'http://worker.example' }, request))
      .rejects.toThrow('HTTPS')
    expect(request).not.toHaveBeenCalled()
  })

  it.each(['local-asr', 'vibevoice'])('rejects the retired %s provider without making a request', async provider => {
    const request = vi.fn()
    await expect(resolveAudioRoute({ ...input, provider }, request)).rejects.toThrow('retired')
    expect(request).not.toHaveBeenCalled()
  })

  it('reports a worker failure without falling back locally', async () => {
    await expect(resolveAudioRoute(input, vi.fn().mockRejectedValue(new Error('offline')))).rejects.toThrow('offline')
  })

  it('rejects an unauthenticated capability response', async () => {
    await expect(resolveAudioRoute({ ...input },
      vi.fn().mockResolvedValue(response({}, 401)))).rejects.toThrow('HTTP 401')
  })
})

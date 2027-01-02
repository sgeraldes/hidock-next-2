import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, writeFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  checkModelHost,
  checkModelHostDetailed,
  pairWithModelHost,
  diarizeOnModelHost,
  ModelHostUnavailableError,
  MODEL_HOST_HEALTH_CACHE_MS,
  resetModelHostHealthCache,
  sendHfTokenToModelHost,
  setModelHostStepAside,
  getModelHostDiagnostics,
  repairModelHostRuntime,
  sendModelHostUpdate,
  decideOnModelHost,
  ModelHostDecisionError,
} from '../model-host-client'

const HEALTHY = {
  version: '0.1.0',
  state: 'ready',
  capabilities: ['diarize'],
  acceleration: 'cuda',
  gpu: { name: 'NVIDIA GeForce RTX 4090', vramMiB: 24564, driver: '560.94' },
}

const RESULT = {
  model: 'pyannote/speaker-diarization-community-1',
  modelVersion: '1.0',
  device: 'cuda:0',
  segments: [{ start: 0, end: 4, speaker: 'SPEAKER_00' }],
  speakers: [{ label: 'SPEAKER_00', embedding: [0.1], speechSeconds: 4 }],
}

/** vi.fn() infers an empty tuple for its calls; this says what they really are. */
function calls(fetchFn: unknown): [string, { headers: Record<string, string>; body: string }][] {
  return (fetchFn as { mock: { calls: [string, { headers: Record<string, string>; body: string }][] } }).mock.calls
}

function jsonResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response
}

let dir: string
let audioPath: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'hidock-mhc-'))
  audioPath = join(dir, 'clip.wav')
  writeFileSync(audioPath, Buffer.from('fake audio'))
})

afterEach(() => {
  vi.useRealTimers()
  resetModelHostHealthCache()
  rmSync(dir, { recursive: true, force: true })
})

describe('checkModelHost', () => {
  it('is null when no host is configured, because that is the ordinary case', async () => {
    const fetchFn = vi.fn()
    expect(await checkModelHost({ url: '   ', token: 't' }, fetchFn as never)).toBe(null)
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('adds a scheme to a bare host:port so a typed address works', async () => {
    const fetchFn = vi.fn(async () => jsonResponse(HEALTHY))
    await checkModelHost({ url: 'gamestation:8765/', token: 't' }, fetchFn as never)
    expect(calls(fetchFn)[0][0]).toBe('https://gamestation:8765/health')
  })

  it('is null when the host does not answer, rather than throwing', async () => {
    const fetchFn = vi.fn(async () => {
      throw new Error('ECONNREFUSED')
    })
    expect(await checkModelHost({ url: 'https://x:1', token: 't' }, fetchFn as never)).toBe(null)
  })

  it.each([
    ['timeout', Object.assign(new Error('secret-bearing message'), { name: 'TimeoutError' }), 'timeout', /timed out/],
    ['DNS', Object.assign(new Error('secret-bearing message'), { cause: { code: 'ENOTFOUND' } }), 'dns', /ENOTFOUND/],
    ['connection', Object.assign(new Error('secret-bearing message'), { cause: { code: 'ECONNREFUSED' } }), 'connection', /ECONNREFUSED/],
    ['TLS', Object.assign(new Error('secret-bearing message'), { cause: { code: 'ERR_TLS_CERT_ALTNAME_INVALID' } }), 'tls', /TLS certificate/],
  ] as const)('preserves a sanitized %s cause for availability checks', async (_label, cause, kind, message) => {
    const fetchFn = vi.fn(async () => { throw cause })
    const result = await checkModelHostDetailed({ url: 'https://x:1', token: 'private-token' }, fetchFn as never)

    expect(result.health).toBeNull()
    expect(result.failure).toMatchObject({ kind, message: expect.stringMatching(message) })
    expect(result.failure?.message).not.toContain('secret')
    expect(result.failure?.message).not.toContain('private-token')
    expect(await checkModelHost({ url: 'https://x:1', token: 't' }, fetchFn as never)).toBeNull()
  })

  it.each([
    [401, 'http-auth', /Pair this computer again/],
    [403, 'http-auth', /pairing permissions/],
    [503, 'http-server', /HTTP 503 server error/],
  ] as const)('reports HTTP %s distinctly without parsing server text', async (status, kind, message) => {
    const fetchFn = vi.fn(async () => jsonResponse({ error: 'do not expose this body' }, status))
    const result = await checkModelHostDetailed({ url: 'https://x:1', token: 't' }, fetchFn as never)

    expect(result.health).toBeNull()
    expect(result.failure).toMatchObject({ kind, status, message: expect.stringMatching(message) })
    expect(result.failure?.message).not.toContain('do not expose')
  })

  it('distinguishes invalid JSON from a JSON health response that violates the protocol', async () => {
    const invalidJson = vi.fn(async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('private') } }) as unknown as Response)
    await expect(checkModelHostDetailed({ url: 'https://x:1', token: 't' }, invalidJson as never))
      .resolves.toMatchObject({ failure: { kind: 'invalid-json', message: /invalid JSON/ } })

    const invalidProtocol = vi.fn(async () => jsonResponse({ capabilities: [] }))
    await expect(checkModelHostDetailed({ url: 'https://y:1', token: 't' }, invalidProtocol as never))
      .resolves.toMatchObject({ failure: { kind: 'invalid-response', message: /does not match its protocol/ } })
  })

  it('does not cache transient health failures, but retains success singleflight and cache behavior', async () => {
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ error: 'hidden' }, 503))
      .mockResolvedValueOnce(jsonResponse(HEALTHY))
    const settings = { url: 'https://x:1', token: 't' }

    await expect(checkModelHostDetailed(settings, fetchFn as never))
      .resolves.toMatchObject({ health: null, failure: { kind: 'http-server' } })
    await expect(checkModelHostDetailed(settings, fetchFn as never))
      .resolves.toMatchObject({ health: HEALTHY, failure: null })
    await checkModelHostDetailed(settings, fetchFn as never)

    expect(fetchFn).toHaveBeenCalledTimes(2)
  })

  it('clears an older success when an explicit refresh fails, so the failure is retried', async () => {
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(jsonResponse(HEALTHY))
      .mockResolvedValueOnce(jsonResponse({ error: 'hidden' }, 503))
      .mockResolvedValueOnce(jsonResponse(HEALTHY))
    const settings = { url: 'https://x:1', token: 't' }

    await expect(checkModelHostDetailed(settings, fetchFn as never)).resolves.toMatchObject({ health: HEALTHY })
    await expect(checkModelHostDetailed(settings, fetchFn as never, { forceRefresh: true }))
      .resolves.toMatchObject({ health: null, failure: { kind: 'http-server' } })
    await expect(checkModelHostDetailed(settings, fetchFn as never)).resolves.toMatchObject({ health: HEALTHY })

    expect(fetchFn).toHaveBeenCalledTimes(3)
  })

  it('is null for an answer that is not a host', async () => {
    const fetchFn = vi.fn(async () => jsonResponse({ hello: 'from some other server' }))
    expect(await checkModelHost({ url: 'https://x:1', token: 't' }, fetchFn as never)).toBe(null)
  })

  it('refreshes a cached unavailable host when a person checks again', async () => {
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(jsonResponse({}, 503))
      .mockResolvedValueOnce(jsonResponse(HEALTHY))
    const settings = { url: 'https://x:1', token: 't' }

    expect(await checkModelHost(settings, fetchFn as never)).toBe(null)
    await expect(checkModelHost(settings, fetchFn as never, { forceRefresh: true })).resolves.toEqual(HEALTHY)
    expect(fetchFn).toHaveBeenCalledTimes(2)
  })

  it('shares an in-flight health request among concurrent checks', async () => {
    let resolveHealth!: (response: Response) => void
    const healthResponse = new Promise<Response>((resolve) => {
      resolveHealth = resolve
    })
    const fetchFn = vi.fn(() => healthResponse)
    const settings = { url: 'https://x:1', token: 't' }

    const checks = Promise.all([
      checkModelHost(settings, fetchFn as never),
      checkModelHost(settings, fetchFn as never),
      checkModelHost(settings, fetchFn as never),
    ])
    expect(fetchFn).toHaveBeenCalledTimes(1)

    resolveHealth(jsonResponse(HEALTHY))
    await expect(checks).resolves.toEqual([HEALTHY, HEALTHY, HEALTHY])
  })
})

describe('pairing from the client', () => {
  it('sends the code and keeps the token', async () => {
    const fetchFn = vi.fn(async () => jsonResponse({ token: 'abc123' }))
    const result = await pairWithModelHost('gamestation:8765', ' 12345678 ', fetchFn as never)
    expect(result.token).toBe('abc123')
    expect(JSON.parse(calls(fetchFn)[0][1].body)).toEqual({ code: '12345678' })
  })

  it('surfaces the host’s reason when it refuses', async () => {
    const fetchFn = vi.fn(async () => jsonResponse({ error: 'That code expired.' }, 403))
    await expect(pairWithModelHost('x:1', '000', fetchFn as never)).rejects.toThrow(/expired/)
  })
})

describe('what HiDock sends the host it is in charge of', () => {
  it('pairs with no code while the host’s automatic pairing is open', async () => {
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse({ token: 'tok' }))
    await pairWithModelHost('gamestation:8765', '', fetchFn as never)
    expect(JSON.parse(calls(fetchFn)[0][1].body)).toEqual({ code: '' })
  })

  it('sends its Hugging Face token with the pairing token, by PUT, and never in the URL', async () => {
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse({ setup: { status: 'validating' } }, 202))
    const setup = await sendHfTokenToModelHost({ url: 'gamestation:8765', token: 'tok' }, 'hf_abc', fetchFn as never)
    expect(setup).toEqual({ status: 'validating' })
    const [url, init] = calls(fetchFn)[0]
    expect(url).toBe('https://gamestation:8765/secrets/hf-token')
    expect((init as unknown as { method: string }).method).toBe('PUT')
    expect(init.headers.authorization).toBe('Bearer tok')
    expect(JSON.parse(init.body)).toEqual({ token: 'hf_abc' })
    expect(url).not.toMatch(/hf_abc/)
  })

  it('says why the host refused the token', async () => {
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse({ error: 'that is not a Hugging Face token' }, 400))
    await expect(sendHfTokenToModelHost({ url: 'x:1', token: 'tok' }, 'bad', fetchFn as never)).rejects.toThrow(
      /not a Hugging Face token/
    )
  })

  it('sends when to step aside', async () => {
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse({ stepAside: 'any-use' }))
    await setModelHostStepAside({ url: 'x:1', token: 'tok' }, 'any-use', fetchFn as never)
    const [url, init] = calls(fetchFn)[0]
    expect(url).toBe('https://x:1/settings/step-aside')
    expect(JSON.parse(init.body)).toEqual({ value: 'any-use' })
  })
})

describe('looking after the host from HiDock', () => {
  it('reads its diagnostics with the pairing token', async () => {
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse({ setupLog: 'GPU: RTX 4090', torch: { cudaAvailable: false } }))
    const report = await getModelHostDiagnostics({ url: 'x:1', token: 'tok' }, fetchFn as never)
    expect(report.torch).toEqual({ cudaAvailable: false })
    const [url, init] = calls(fetchFn)[0]
    expect(url).toBe('https://x:1/diagnostics')
    expect(init.headers.authorization).toBe('Bearer tok')
  })

  it('asks it to repair its runtime', async () => {
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse({ setup: { status: 'repairing' } }, 202))
    await expect(repairModelHostRuntime({ url: 'x:1', token: 'tok' }, fetchFn as never)).resolves.toEqual({ status: 'repairing' })
    expect((calls(fetchFn)[0][1] as unknown as { method: string }).method).toBe('POST')
  })

  it('says plainly when the host is too old to repair itself', async () => {
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse({ error: 'no such route' }, 404))
    await expect(repairModelHostRuntime({ url: 'x:1', token: 'tok' }, fetchFn as never)).rejects.toThrow(/0\.3\.1/)
  })

  it('sends it an installer to run', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hidock-update-'))
    try {
      const exe = join(dir, 'HiDock-Model-Host-0.3.1-Setup.exe')
      writeFileSync(exe, Buffer.concat([Buffer.from('MZ'), Buffer.alloc(2048)]))
      const fetchFn = vi.fn().mockResolvedValue(jsonResponse({ staged: true }, 202))
      await sendModelHostUpdate({ url: 'x:1', token: 'tok' }, exe, fetchFn as never)
      const [url, init] = calls(fetchFn)[0]
      expect(url).toBe('https://x:1/update')
      expect((init as unknown as { method: string; body: Buffer }).body.length).toBe(2050)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('refuses to send anything but a Model Host installer', async () => {
    const fetchFn = vi.fn()
    await expect(sendModelHostUpdate({ url: 'x:1', token: 'tok' }, 'C:\\Windows\\notepad.exe', fetchFn as never)).rejects.toThrow(/installer/)
    expect(fetchFn).not.toHaveBeenCalled()
  })
})

describe('decisions on the host (Clef and Clef-Flash)', () => {
  const request = {
    model: 'clef-flash' as const,
    state: 'orders are blocked',
    questions: { outage: { type: 'noul' as const, instructions: 'Is a service down?' } },
  }
  const ANSWER = { model: 'clef-flash', answers: { outage: { type: 'noul', noul: 0.97 } }, usage: { input_tokens: 40, output_tokens: 0 } }

  it('posts the Jev body to the host and returns its answer', async () => {
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse(ANSWER))
    const answer = await decideOnModelHost({ url: 'x:1', token: 'tok' }, request, fetchFn as never)
    expect(answer.answers.outage).toEqual({ type: 'noul', noul: 0.97 })
    const [url, init] = calls(fetchFn)[0]
    expect(url).toBe('https://x:1/v1/systemone')
    expect(init.headers.authorization).toBe('Bearer tok')
    expect(init.headers['content-type']).toBe('application/json')
    expect(JSON.parse(init.body)).toEqual(request)
  })

  it('keeps the status and the download progress when the model is not on the host yet', async () => {
    const decide = { 'clef-flash': { state: 'downloading', bytes: 5, totalBytes: 10 } }
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse({ error: 'clef-flash is downloading to this host', decide }, 503))
    const error = await decideOnModelHost({ url: 'x:1', token: 'tok' }, request, fetchFn as never).catch((e) => e)
    expect(error).toBeInstanceOf(ModelHostDecisionError)
    expect(error.status).toBe(503)
    expect(error.decide).toEqual(decide)
    expect(error.message).toMatch(/downloading/)
  })

  it('says plainly when the host has no decision models', async () => {
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse({ error: 'no such route' }, 404))
    await expect(decideOnModelHost({ url: 'x:1', token: 'tok' }, request, fetchFn as never)).rejects.toThrow(/0\.4\.0/)
  })
})

describe('diarizeOnModelHost', () => {
  it('returns the host result unchanged', async () => {
    const fetchFn = vi.fn(async (url: string) =>
      String(url).endsWith('/health') ? jsonResponse(HEALTHY) : jsonResponse(RESULT)
    )
    const result = await diarizeOnModelHost(
      audioPath,
      { url: 'https://gamestation:8765', token: 'tok' },
      { timeoutMs: 5000 },
      fetchFn as never
    )
    expect(result).toEqual(RESULT)
    const jobCall = calls(fetchFn)[1]
    expect(jobCall[0]).toContain('/jobs/diarize?ext=.wav')
    expect(jobCall[1].headers.authorization).toBe('Bearer tok')
  })

  it('pins the voice model on the job', async () => {
    const fetchFn = vi.fn(async (url: string) =>
      String(url).endsWith('/health') ? jsonResponse(HEALTHY) : jsonResponse(RESULT)
    )
    await diarizeOnModelHost(
      audioPath,
      { url: 'https://gamestation:8765', token: 'tok' },
      { timeoutMs: 5000, model: 'pyannote/speaker-diarization-3.1' },
      fetchFn as never
    )
    expect(calls(fetchFn)[1][0]).toContain('&model=pyannote%2Fspeaker-diarization-3.1')
  })

  // Each of these is a reason to diarize locally, never a reason to fail the
  // recording. They are separate cases because each one reaches the user as a
  // different sentence.
  const fallbacks: [string, () => typeof fetch, RegExp][] = [
    [
      'not paired',
      () => vi.fn() as never,
      /not paired/,
    ],
    [
      'host off',
      () => vi.fn(async () => { throw new Error('ECONNREFUSED') }) as never,
      /did not answer/,
    ],
    [
      'setup unfinished',
      () => vi.fn(async () => jsonResponse({ ...HEALTHY, capabilities: [] })) as never,
      /cannot diarize/,
    ],
    [
      'paused',
      () => vi.fn(async (url: string) =>
        String(url).endsWith('/health')
          ? jsonResponse(HEALTHY)
          : jsonResponse({ error: 'The host is paused. Nobody but you can resume it.' }, 503)
      ) as never,
      /Nobody but you can resume it/,
    ],
    [
      'busy',
      () => vi.fn(async (url: string) =>
        String(url).endsWith('/health')
          ? jsonResponse({ ...HEALTHY, state: 'busy' })
          : jsonResponse({ error: 'busy' }, 429)
      ) as never,
      /busy/,
    ],
    [
      'token no longer known',
      () => vi.fn(async (url: string) =>
        String(url).endsWith('/health') ? jsonResponse(HEALTHY) : jsonResponse({}, 401)
      ) as never,
      /Pair it again/,
    ],
    [
      'the worker failed over there',
      () => vi.fn(async (url: string) =>
        String(url).endsWith('/health')
          ? jsonResponse(HEALTHY)
          : jsonResponse({ error: 'CUDA out of memory' }, 500)
      ) as never,
      /CUDA out of memory/,
    ],
  ]

  it('sends the job to a host whose health said busy; only the job answer decides', async () => {
    // 4-oct: the Settings status line cached "busy" during one backlog job, and the next one,
    // two seconds later, ran on this computer's CPU although the host was free by then.
    const fetchFn = vi.fn(async (url: string) =>
      String(url).endsWith('/health') ? jsonResponse({ ...HEALTHY, state: 'busy' }) : jsonResponse(RESULT)
    )
    const result = await diarizeOnModelHost(
      audioPath,
      { url: 'https://gamestation:8765', token: 'tok' },
      { timeoutMs: 5000 },
      fetchFn as never
    )
    expect(result).toEqual(RESULT)
  })

  for (const [name, makeFetch, expected] of fallbacks) {
    it(`falls back: ${name}`, async () => {
      const token = name === 'not paired' ? '' : 'tok'
      await expect(
        diarizeOnModelHost(
          audioPath,
          { url: 'https://gamestation:8765', token },
          { timeoutMs: 5000 },
          makeFetch()
        )
      ).rejects.toSatisfy(
        (error: unknown) =>
          error instanceof ModelHostUnavailableError && expected.test((error as Error).message)
      )
    })
  }

  it('does not cache a transient unavailable health answer across a recording backlog', async () => {
    const fetchFn = vi.fn(async (url: string) =>
      String(url).endsWith('/health') ? jsonResponse({}, 503) : jsonResponse(RESULT)
    )
    const recordings = 20

    for (let index = 0; index < recordings; index += 1) {
      await expect(
        diarizeOnModelHost(audioPath, { url: 'https://gamestation:8765', token: 'tok' }, { timeoutMs: 5000 }, fetchFn as never)
      ).rejects.toThrow('The model host did not answer.')
    }

    const healthCalls = calls(fetchFn).filter(([url]) => url.endsWith('/health'))
    expect(healthCalls).toHaveLength(recordings)
  })

  it('shares one fresh health answer across a recording backlog', async () => {
    const fetchFn = vi.fn(async (url: string) =>
      String(url).endsWith('/health') ? jsonResponse(HEALTHY) : jsonResponse(RESULT)
    )
    const recordings = 20

    for (let index = 0; index < recordings; index += 1) {
      await expect(
        diarizeOnModelHost(audioPath, { url: 'https://gamestation:8765', token: 'tok' }, { timeoutMs: 5000 }, fetchFn as never)
      ).resolves.toEqual(RESULT)
    }

    const healthCalls = calls(fetchFn).filter(([url]) => url.endsWith('/health'))
    expect(healthCalls.length).toBeLessThan(recordings)
    expect(healthCalls).toHaveLength(1)
  })

  it('refreshes health after its cache lifetime, so a newly paused host explains itself', async () => {
    vi.useFakeTimers()
    let state: 'ready' | 'paused' = 'ready'
    const fetchFn = vi.fn(async (url: string) =>
      String(url).endsWith('/health')
        ? jsonResponse({ ...HEALTHY, state, ...(state === 'paused' ? { reason: 'The host is paused. Nobody but you can resume it.' } : {}) })
        : jsonResponse(RESULT)
    )

    await expect(
      diarizeOnModelHost(audioPath, { url: 'https://gamestation:8765', token: 'tok' }, { timeoutMs: 5000 }, fetchFn as never)
    ).resolves.toEqual(RESULT)

    state = 'paused'
    await vi.advanceTimersByTimeAsync(MODEL_HOST_HEALTH_CACHE_MS + 1)

    await expect(
      diarizeOnModelHost(audioPath, { url: 'https://gamestation:8765', token: 'tok' }, { timeoutMs: 5000 }, fetchFn as never)
    ).rejects.toThrow('The host is paused. Nobody but you can resume it.')
    expect(calls(fetchFn).filter(([url]) => url.endsWith('/health'))).toHaveLength(2)
    vi.useRealTimers()
  })

  it('does NOT fall back on a result that came back malformed', async () => {
    // A host that answers 200 with nonsense is a bug to see, not a network
    // condition to paper over.
    const fetchFn = vi.fn(async (url: string) =>
      String(url).endsWith('/health') ? jsonResponse(HEALTHY) : jsonResponse({ model: 'm' })
    )
    await expect(
      diarizeOnModelHost(audioPath, { url: 'https://x:1', token: 't' }, { timeoutMs: 5000 }, fetchFn as never)
    ).rejects.toThrow(/incomplete diarization result/)
    await expect(
      diarizeOnModelHost(audioPath, { url: 'https://x:1', token: 't' }, { timeoutMs: 5000 }, fetchFn as never)
    ).rejects.not.toBeInstanceOf(ModelHostUnavailableError)
  })

  it('does not open an upload when the recording is already ineligible', async () => {
    const fetchFn = vi.fn(async (_url: string) => jsonResponse(HEALTHY))
    await expect(diarizeOnModelHost(audioPath, { url: 'https://x:1', token: 't' },
      { timeoutMs: 5000, shouldContinue: () => false }, fetchFn as never)).rejects.toThrow('before upload')
    expect(fetchFn).toHaveBeenCalledTimes(1)
    expect(String(fetchFn.mock.calls[0]?.[0])).toContain('/health')
  })

  it('stops the upload when the recording becomes ineligible', async () => {
    let aborted = false
    let eligible = true
    const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).endsWith('/health')) return jsonResponse(HEALTHY)
      eligible = false
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          aborted = true
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
        })
      })
    })
    const promise = diarizeOnModelHost(
      audioPath,
      { url: 'https://x:1', token: 't' },
      { timeoutMs: 60_000, shouldContinue: () => eligible },
      fetchFn as never
    )
    await expect(promise).rejects.toBeInstanceOf(ModelHostUnavailableError)
    expect(aborted).toBe(true)
  })

  it('gives up on its own timeout instead of waiting forever', async () => {
    const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).endsWith('/health')) return jsonResponse(HEALTHY)
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () =>
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
        )
      })
    })
    await expect(
      diarizeOnModelHost(audioPath, { url: 'https://x:1', token: 't' }, { timeoutMs: 20 }, fetchFn as never)
    ).rejects.toThrow(/took too long/)
  })
})

it('refuses remote HTTP before health can send credentials', async () => {
  const fetchFn = vi.fn()
  expect(await checkModelHost({ url: 'http://gamestation:8765', token: 'never-send' }, fetchFn as never)).toBeNull()
  expect(fetchFn).not.toHaveBeenCalled()
})

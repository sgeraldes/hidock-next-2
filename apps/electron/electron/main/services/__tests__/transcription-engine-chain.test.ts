/**
 * The engine chain: repeat when the class allows it, move to the next
 * available engine, stop only when nothing can help, and log every attempt.
 *
 * @vitest-environment node
 */
import { describe, expect, it, vi } from 'vitest'
import { classifyTranscriptionError } from '../transcription-errors'
import { RemoteWorkerNotFoundError } from '../remote-worker-jobs'
import { noEngineCouldTakeJob } from '../transcription-engine-wait'
import {
  DEFAULT_CHAIN_SETTINGS,
  EngineChainExhaustedError,
  runEngineChain,
  type ChainSettings,
  type EngineStep,
} from '../transcription-engine-chain'

const gemini: EngineStep = { provider: 'gemini' }
const parakeet: EngineStep = { provider: 'remote', model: 'nvidia/parakeet-tdt-0.6b-v3' }
const local: EngineStep = { provider: 'local', model: 'nvidia/parakeet-tdt-0.6b-v3' }
const settings = (over: Partial<ChainSettings> = {}): ChainSettings => ({ ...DEFAULT_CHAIN_SETTINGS, chain: [gemini, parakeet, local], ...over })

function deps(script: Record<string, Array<'ok' | string>>, unavailable: Record<string, string> = {}) {
  const calls: string[] = []
  const sleeps: number[] = []
  const record = vi.fn()
  return {
    calls, sleeps, record,
    d: {
      run: async (step: EngineStep, attempt: number) => {
        const key = step.provider === 'gemini' ? 'gemini' : `${step.provider}:${step.model}`
        calls.push(`${key}#${attempt}`)
        const outcome = (script[key] ?? [])[attempt - 1] ?? 'unscripted failure'
        if (outcome === 'ok') return `text from ${key}`
        throw new Error(outcome)
      },
      unavailableReason: async (step: EngineStep) => unavailable[step.provider === 'gemini' ? 'gemini' : `${step.provider}:${step.model}`] ?? null,
      sleep: async (s: number) => { sleeps.push(s) },
      record,
      shouldContinue: () => true,
    },
  }
}

describe('runEngineChain', () => {
  it.each(['health', 'job'])('keeps a remote %s timeout from moving the work to this computer', async stage => {
    const key = 'remote:' + parakeet.model
    const t = deps({ [key]: ['Remote worker timeout'], ['local:' + local.model]: ['ok'] },
      stage === 'health' ? { [key]: 'The Model Host health check timed out after 5000 ms.' } : {})
    await expect(runEngineChain(settings({ chain: [parakeet, local] }), t.d)).rejects.toThrow(/timed out|timeout/)
    expect(t.calls).toEqual(stage === 'health' ? [] : [key + '#1'])
    expect(t.record).toHaveBeenCalledTimes(1)
  })

  it('preserves remote retry-disabled messages even after a later engine failure', async () => {
    const t = deps({ 'remote:nvidia/parakeet-tdt-0.6b-v3': ['Remote worker failed; automatic retry disabled'],
      'local:nvidia/parakeet-tdt-0.6b-v3': ['unrelated failure'] })
    const error = await runEngineChain(settings({ chain: [parakeet, local] }), t.d).catch(error => error)
    expect(t.calls).toEqual(['remote:nvidia/parakeet-tdt-0.6b-v3#1', 'local:nvidia/parakeet-tdt-0.6b-v3#1'])
    expect(t.sleeps).toEqual([])
    expect(error.automaticRetryAllowed).toBe(false)
    expect(error.message).toContain('automatic retry disabled')
  })
  it('falls back immediately on prepaid depletion carrying RESOURCE_EXHAUSTED', async () => {
    const t = deps({ gemini: [JSON.stringify({ error: { code: 402,
      message: 'Your prepayment credits are depleted.', status: 'RESOURCE_EXHAUSTED' } })],
      'remote:nvidia/parakeet-tdt-0.6b-v3': ['ok'] })
    const out = await runEngineChain(settings(), t.d)
    expect(out.engine).toEqual(parakeet)
    expect(t.calls).toEqual(['gemini#1', 'remote:nvidia/parakeet-tdt-0.6b-v3#1'])
    expect(t.sleeps).toEqual([])
    expect(out.attempts[0].errorClass).toBe('credentials')
  })
  it.each(['ready', 'missing'])('keeps Rec58 retry bounded after 402 and a known-terminal 404 with local engine %s', async localState => {
    const t = deps({
      gemini: ['402 prepayment credits are depleted RESOURCE_EXHAUSTED'],
      'local:nvidia/parakeet-tdt-0.6b-v3': ['ok']
    }, localState === 'missing' ? { 'local:nvidia/parakeet-tdt-0.6b-v3': 'The selected local Vulkan ASR model is not configured' } : {})
    const run = t.d.run
    t.d.run = async (step, attempt) => {
      if (step === parakeet) {
        t.calls.push(`remote:nvidia/parakeet-tdt-0.6b-v3#${attempt}`)
        throw new RemoteWorkerNotFoundError('job', false)
      }
      return run(step, attempt)
    }
    const operation = runEngineChain(settings(), t.d)
    if (localState === 'ready') {
      await expect(operation).resolves.toMatchObject({ engine: local })
      expect(t.calls.at(-1)).toBe('local:nvidia/parakeet-tdt-0.6b-v3#1')
    } else {
      const error = await operation.catch(cause => cause)
      expect(error).toMatchObject({ automaticRetryAllowed: false })
      expect(error.message).toContain('cannot find the saved job (HTTP 404)')
      expect(noEngineCouldTakeJob(error.attempts, true)).toBe(false)
    }
    expect(t.calls.slice(0, 2)).toEqual(['gemini#1', 'remote:nvidia/parakeet-tdt-0.6b-v3#1'])
    expect(t.sleeps).toEqual([])
  })

  it.each(['unavailable', 'failed'])('retains probe retry prohibition when later fallback is %s', async (fallback) => {
    const t = deps({}, fallback === 'unavailable'
      ? { 'remote:nvidia/parakeet-tdt-0.6b-v3': 'host unavailable' } : {})
    t.d.run = async step => {
      if (step.provider === 'gemini') throw Object.assign(new Error('probe inconclusive'), { automaticRetryAllowed: false })
      throw new Error('unrelated fallback failure')
    }
    const error = await runEngineChain(settings({ chain: [gemini, parakeet], retryPolicy: {
      ...DEFAULT_CHAIN_SETTINGS.retryPolicy, retries: {},
    } }), t.d).catch(error => error)
    expect(error).toBeInstanceOf(EngineChainExhaustedError)
    expect(error.automaticRetryAllowed).toBe(false)
    expect(error.message).toContain('automatic retry disabled')
    expect(classifyTranscriptionError(error).sameEngineMayRetry).toBe(false)
  })
  it('falls back after one inconclusive probe even when same-engine retries are configured', async () => {
    const t = deps({ 'remote:nvidia/parakeet-tdt-0.6b-v3': ['ok'] })
    const run = t.d.run
    t.d.run = async (step, attempt) => {
      if (step.provider === 'gemini') {
        t.calls.push(`gemini#${attempt}`)
        throw Object.assign(new Error('fetch failed'), { automaticRetryAllowed: false })
      }
      return run(step, attempt)
    }
    const out = await runEngineChain(settings({ retryPolicy: {
      ...DEFAULT_CHAIN_SETTINGS.retryPolicy, retries: { transient: 3, unknown: 3 },
    } }), t.d)
    expect(out.engine).toEqual(parakeet)
    expect(t.calls).toEqual(['gemini#1', 'remote:nvidia/parakeet-tdt-0.6b-v3#1'])
    expect(t.sleeps).toEqual([])
  })
  it('waits out a 429 when only Gemini is selected', async () => {
    const t = deps({ gemini: ['429 Rate limit exceeded ... Please retry in 39s', 'ok'] })
    const out = await runEngineChain(settings({ chain: [gemini] }), t.d)
    expect(out.result).toBe('text from gemini')
    expect(t.calls).toEqual(['gemini#1', 'gemini#2'])
    expect(t.sleeps).toEqual([41])
  })

  it.each(['429 Rate limit exceeded', '503 Service unavailable'])('leaves Gemini immediately when it returns %s and another engine can run', async failure => {
    const t = deps({ gemini: [failure], 'remote:nvidia/parakeet-tdt-0.6b-v3': ['ok'] })
    await expect(runEngineChain(settings(), t.d)).resolves.toMatchObject({ engine: parakeet })
    expect(t.calls).toEqual(['gemini#1', 'remote:nvidia/parakeet-tdt-0.6b-v3#1'])
    expect(t.sleeps).toEqual([])
  })

  it('re-evaluates preferred engines for each recording and returns to the best one when it recovers', async () => {
    const availability: Record<string, string> = {
      'remote:nvidia/parakeet-tdt-0.6b-v3': 'host unavailable',
      'local:nvidia/parakeet-tdt-0.6b-v3': 'GPU unavailable',
    }
    const cpu: EngineStep = { provider: 'local', model: 'cpu' }
    const t = deps({
      'remote:nvidia/parakeet-tdt-0.6b-v3': ['ok'],
      'local:nvidia/parakeet-tdt-0.6b-v3': ['ok'],
      'local:cpu': ['ok'],
    }, availability)
    const preferred = settings({ chain: [parakeet, local, cpu] })
    await expect(runEngineChain(preferred, t.d)).resolves.toMatchObject({ engine: cpu })
    delete availability['local:nvidia/parakeet-tdt-0.6b-v3']
    await expect(runEngineChain(preferred, t.d)).resolves.toMatchObject({ engine: local })
    delete availability['remote:nvidia/parakeet-tdt-0.6b-v3']
    await expect(runEngineChain(preferred, t.d)).resolves.toMatchObject({ engine: parakeet })
    expect(t.calls).toEqual(['local:cpu#1', 'local:nvidia/parakeet-tdt-0.6b-v3#1', 'remote:nvidia/parakeet-tdt-0.6b-v3#1'])
  })

  it('moves to the gamestation when Gemini answers short, without repeating Gemini (Rec12, 13-oct)', async () => {
    const t = deps({
      gemini: ['Provider response retained: covers 2% of the 426s recording; automatic audio retry disabled'],
      'remote:nvidia/parakeet-tdt-0.6b-v3': ['ok'],
    })
    const out = await runEngineChain(settings(), t.d)
    expect(out.engine).toEqual(parakeet)
    expect(t.calls).toEqual(['gemini#1', 'remote:nvidia/parakeet-tdt-0.6b-v3#1'])
    expect(out.attempts.map((a) => a.outcome)).toEqual(['failed', 'succeeded'])
    expect(out.attempts[0].errorClass).toBe('incomplete')
  })

  it('skips an engine that is not available right now and says why (Rec09, 15-oct)', async () => {
    const t = deps({ gemini: ['Gemini API key not configured'], 'local:nvidia/parakeet-tdt-0.6b-v3': ['ok'] },
      { 'remote:nvidia/parakeet-tdt-0.6b-v3': 'The worker has not advertised the selected ASR engine' })
    const out = await runEngineChain(settings(), t.d)
    expect(out.engine).toEqual(local)
    expect(out.attempts.map((a) => `${a.engine}:${a.outcome}`)).toEqual([
      'gemini:failed', 'remote:nvidia/parakeet-tdt-0.6b-v3:skipped-unavailable', 'local:nvidia/parakeet-tdt-0.6b-v3:succeeded',
    ])
    expect(t.record).toHaveBeenCalledTimes(3)
  })

  it('stops at once when the recording itself is missing', async () => {
    const t = deps({ gemini: ['Recording not found or no local file: x'] })
    await expect(runEngineChain(settings(), t.d)).rejects.toThrow(/Recording not found/)
    expect(t.calls).toEqual(['gemini#1'])
  })

  it('with fallback off, only the first engine runs, with its retries', async () => {
    const t = deps({ gemini: ['fetch failed', 'fetch failed', 'fetch failed'], 'remote:nvidia/parakeet-tdt-0.6b-v3': ['ok'] })
    const error = await runEngineChain(settings({ fallbackEnabled: false }), t.d).catch((e) => e)
    expect(error).toBeInstanceOf(EngineChainExhaustedError)
    expect(t.calls).toEqual(['gemini#1', 'gemini#2', 'gemini#3'])
    expect(t.sleeps).toEqual([30, 60])
  })

  it('when every engine fails, the error lists each attempt', async () => {
    const t = deps({ gemini: ['Gemini API key not configured'], 'remote:nvidia/parakeet-tdt-0.6b-v3': ['VibeVoice returned an empty transcript'], 'local:nvidia/parakeet-tdt-0.6b-v3': ['AudioLoadError'] })
    const error = await runEngineChain(settings(), t.d).catch((e) => e)
    expect(error).toBeInstanceOf(EngineChainExhaustedError)
    expect(error.message).toMatch(/gemini #1 failed \(credentials\); remote:nvidia\/parakeet-tdt-0.6b-v3 #1 failed \(input\); local:nvidia\/parakeet-tdt-0.6b-v3 #1 failed \(input\)/)
  })

  it('stops between attempts when the owner cancels, surfacing the failure it had', async () => {
    let go = true
    const t = deps({ gemini: ['fetch failed', 'ok'] })
    t.d.record.mockImplementation(() => { go = false })
    t.d.shouldContinue = () => go
    await expect(runEngineChain(settings(), t.d)).rejects.toThrow('fetch failed')
    expect(t.calls).toEqual(['gemini#1'])
  })

  it('always makes the first attempt: the run applies its own eligibility gates', async () => {
    const t = deps({ gemini: ['ok'] })
    t.d.shouldContinue = () => false
    await expect(runEngineChain(settings(), t.d)).resolves.toMatchObject({ engine: { provider: 'gemini' } })
    expect(t.calls).toEqual(['gemini#1'])
  })

  it('records which engine really produced the text on a success (27-oct-2026)', async () => {
    // Rec16 retried on the configured engine reused Parakeet's stored transcript;
    // the log said "gemini succeeded".
    const t = deps({ gemini: ['ok'] })
    const describe = vi.fn((result: string) => result + ' (reused)')
    await runEngineChain(settings(), { ...t.d, describeSuccess: describe })
    expect(t.record.mock.calls.at(-1)?.[0]).toMatchObject({ engine: 'gemini', outcome: 'succeeded', message: 'text from gemini (reused)' })
  })
})

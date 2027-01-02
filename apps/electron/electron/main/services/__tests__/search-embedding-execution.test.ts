/**
 * @vitest-environment node
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AIBrain, BrainId } from '../brains/types'
import type { BrainRegistry } from '../brains/brain-registry'

const config = vi.hoisted(() => ({
  execution: null as 'local' | 'remote' | null,
  space: 'test-space-a',
  bound: true
}))

vi.mock('../config', () => ({
  getConfig: () => ({
    processingTasks: { search: { execution: config.execution } },
    brains: {
      enabled: { 'local-onnx-embed': true, 'model-host-embed': true, 'gemini-api': true, ollama: true },
      taskRouting: config.bound ? { embed: 'model-host-embed' } : {},
      modelHostEmbedding: { spaceId: config.space }
    }
  })
}))

import { BrainRouter } from '../brains/brain-router'
import { getEmbeddingsService } from '../embeddings'

let router: BrainRouter
vi.mock('../brains', () => ({ getBrainRouter: () => router }))

const vector = Array.from({ length: 2048 }, (_, index) => index === 0 ? 1 : 0)
const makeBrain = (id: BrainId) => ({
  id,
  capabilities: () => new Set(['embed']),
  authStatus: vi.fn(async () => ({ configured: true })),
  embed: vi.fn(async (texts: string[], _options?: unknown) => texts.map(() => vector))
})

const local = makeBrain('local-onnx-embed')
const remote = makeBrain('model-host-embed')
const gemini = makeBrain('gemini-api')
const ollama = makeBrain('ollama')
const brains: Record<string, unknown> = Object.fromEntries([local, remote, gemini, ollama].map(brain => [brain.id, brain]))

beforeEach(() => {
  vi.clearAllMocks()
  config.bound = true
  config.space = 'test-space-a'
  config.execution = null
  router = new BrainRouter({ get: (id: BrainId) => (brains[id] ?? null) as AIBrain | null } as BrainRegistry)
})

describe('Search embedding execution', () => {
  it('keeps both query and passage on Local Nemotron even with a bound Model Host', async () => {
    config.execution = 'local'
    const service = getEmbeddingsService()
    expect(await service.activeProviderId()).toBe('local-onnx-embed')
    await expect(service.generateEmbedding('query', { purpose: 'query' })).resolves.toEqual(vector)
    await expect(service.generateEmbeddings(['passage'], { purpose: 'passage' })).resolves.toEqual([vector])
    expect(local.embed).toHaveBeenCalledWith(['query'], expect.objectContaining({
      purpose: 'query', expectedProviderId: 'local-onnx-embed',
    }))
    expect(local.embed).toHaveBeenCalledWith(['passage'], expect.objectContaining({ purpose: 'passage' }))
    expect(remote.embed).not.toHaveBeenCalled()
    expect(remote.authStatus).not.toHaveBeenCalled()
    expect(gemini.embed).not.toHaveBeenCalled()
    expect(ollama.authStatus).not.toHaveBeenCalled()
  })

  it('routes remote only to the existing qualified space and rejects another binding', async () => {
    config.execution = 'remote'
    const service = getEmbeddingsService()
    expect(await service.activeProviderId()).toBe('model-host-embed:test-space-a')
    await expect(service.generateEmbeddings(['authorized text'], { purpose: 'passage' })).resolves.toEqual([vector])
    expect(remote.embed).toHaveBeenCalledWith(['authorized text'], expect.objectContaining({
      expectedProviderId: 'model-host-embed:test-space-a', purpose: 'passage',
    }))
    config.space = 'test-space-b'
    await expect(service.generateEmbedding('query', {
      purpose: 'query', expectedProviderId: 'model-host-embed:test-space-a',
    })).rejects.toThrow('different space')
    expect(remote.embed).toHaveBeenCalledTimes(1)
    expect(local.embed).not.toHaveBeenCalled()
    expect(gemini.embed).not.toHaveBeenCalled()
  })

  it('fails without an authorized route and never falls back after a strict engine failure', async () => {
    const service = getEmbeddingsService()
    config.bound = false
    config.execution = 'remote'
    expect(await service.activeProviderId()).toBeNull()
    await expect(service.generateEmbedding('query')).rejects.toThrow('bound Model Host')
    expect(remote.embed).not.toHaveBeenCalled()
    config.execution = 'local'
    local.embed.mockRejectedValueOnce(new Error('model failed'))
    await expect(service.generateEmbedding('query')).rejects.toThrow('model failed')
    expect(gemini.embed).not.toHaveBeenCalled()
    expect(ollama.embed).not.toHaveBeenCalled()
  })

  it('rejects policy changes between partition capture and submission', async () => {
    config.execution = 'remote'
    const service = getEmbeddingsService()
    const expectedProviderId = await service.activeProviderId()
    config.execution = null
    await expect(service.generateEmbedding('do not send', {
      expectedProviderId, expectedExecution: 'remote',
    })).rejects.toThrow('execution changed')
    expect(remote.embed).not.toHaveBeenCalled()
    expect(gemini.embed).not.toHaveBeenCalled()
  })
})

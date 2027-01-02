import { describe, it, expect, vi, afterEach } from 'vitest'

import { Chirp3Engine } from '../src/engines/chirp3-engine.js'

const oneSecond = Buffer.alloc(16000 * 2)

// ── Chirp3Engine tests ──

describe('Chirp3Engine', () => {
  const originalFetch = globalThis.fetch

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  it('isStreaming is true', () => {
    expect(new Chirp3Engine().isStreaming).toBe(true)
  })

  it('isLocal is false', () => {
    expect(new Chirp3Engine().isLocal).toBe(false)
  })

  it('isAvailable returns true when apiKey is set', async () => {
    const engine = new Chirp3Engine({ apiKey: 'test-key' })
    expect(await engine.isAvailable()).toBe(true)
  })

  it('isAvailable returns false when apiKey is not set', async () => {
    const engine = new Chirp3Engine()
    expect(await engine.isAvailable()).toBe(false)
  })

  it('throws when no API key is provided', async () => {
    const engine = new Chirp3Engine()
    await expect(collect(engine.transcribe(oneSecond, { source: 'mic' }))).rejects.toThrow(
      'Chirp3Engine requires an API key',
    )
  })

  it('yields segments from successful API response', async () => {
    const apiResponse: any = {
      results: [
        {
          alternatives: [
            {
              transcript: 'Hello from cloud',
              confidence: 0.95,
              words: [
                { word: 'Hello', startTime: '0s', endTime: '0.5s' },
                { word: 'from', startTime: '0.5s', endTime: '0.8s' },
                { word: 'cloud', startTime: '0.8s', endTime: '1.2s' },
              ],
            },
          ],
        },
      ],
    }

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve(apiResponse),
      }),
    )

    const engine = new Chirp3Engine({ apiKey: 'test-key' })
    const segments = await collect(engine.transcribe(oneSecond, { source: 'mic' }))

    expect(segments).toHaveLength(1)
    expect(segments[0].text).toBe('Hello from cloud')
    expect(segments[0].speaker).toBe('you')
    expect(segments[0].startTime).toBe(0)
    expect(segments[0].endTime).toBe(1.2)
    expect(segments[0].confidence).toBe(0.95)
    expect(segments[0].source).toBe('mic')
  })

  it('maps system source to "them"', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: () =>
          Promise.resolve({
            results: [{ alternatives: [{ transcript: 'test', confidence: 0.9, words: [] }] }],
          }),
      }),
    )

    const engine = new Chirp3Engine({ apiKey: 'test-key' })
    const segments = await collect(engine.transcribe(oneSecond, { source: 'system' }))

    expect(segments[0].speaker).toBe('them')
  })

  it('respects timeOffset option', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: () =>
          Promise.resolve({
            results: [
              {
                alternatives: [
                  {
                    transcript: 'test',
                    confidence: 0.9,
                    words: [
                      { word: 'test', startTime: '1s', endTime: '2s' },
                    ],
                  },
                ],
              },
            ],
          }),
      }),
    )

    const engine = new Chirp3Engine({ apiKey: 'test-key' })
    const segments = await collect(engine.transcribe(oneSecond, { source: 'mic', timeOffset: 5 }))

    expect(segments[0].startTime).toBe(6)
    expect(segments[0].endTime).toBe(7)
  })

  it('throws on HTTP error', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 403,
        text: () => Promise.resolve('Forbidden'),
      }),
    )

    const engine = new Chirp3Engine({ apiKey: 'bad-key' })
    await expect(collect(engine.transcribe(oneSecond, { source: 'mic' }))).rejects.toThrow(
      /Google Speech API error \(403\)/,
    )
  })

  it('yields nothing for empty results', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ results: [] }),
      }),
    )

    const engine = new Chirp3Engine({ apiKey: 'test-key' })
    const segments = await collect(engine.transcribe(oneSecond, { source: 'mic' }))

    expect(segments).toHaveLength(0)
  })
})

async function collect<T>(iter: AsyncIterable<T>): Promise<T[]> {
  const result: T[] = []
  for await (const item of iter) result.push(item)
  return result
}

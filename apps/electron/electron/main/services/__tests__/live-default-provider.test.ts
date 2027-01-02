import { describe, expect, it } from 'vitest'
import { liveDefaultProvider } from '../../../../src/shared/processing-task-settings'

describe('Live destination', () => {
  it('keeps legacy choices until a processing destination is configured', () => {
    expect(liveDefaultProvider({ liveTranscriptionProvider: 'gemini-live' }, {})).toBe('gemini-live')
    expect(liveDefaultProvider({ processingDestination: 'prefer-remote' }, {})).toBe('remote-nemotron')
  })
  it('applies explicit task destinations and never treats a model name as a local policy override', () => {
    expect(liveDefaultProvider({ processingDestination: 'remote' }, { liveAudio: { execution: 'local' } }))
      .toBe('local-nemotron')
    expect(liveDefaultProvider({ processingDestination: 'local' }, { liveAudio: { streamingEngine: 'nemotron' } }))
      .toBe('local-nemotron')
    expect(liveDefaultProvider({ processingDestination: 'local' }, { liveAudio: { execution: 'remote' } }))
      .toBe('remote-nemotron')
  })
})

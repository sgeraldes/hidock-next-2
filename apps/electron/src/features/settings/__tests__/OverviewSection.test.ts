import { SAVED_SECRET } from '../../../shared/secret-fields'
import { describe, it, expect } from 'vitest'
import { jevStatus, transcriptionReady } from '../OverviewSection'

describe('Overview transcription tile', () => {
  it('requires a Gemini key and keeps a saved worker pairing unconfirmed', () => {
    expect(transcriptionReady({ provider: 'gemini', geminiApiKey: '' } as never)).toBe(false)
    expect(transcriptionReady({ provider: 'gemini', geminiApiKey: SAVED_SECRET } as never)).toBe(true)
    expect(transcriptionReady({ provider: 'remote-worker', modelHostUrl: 'http://localhost:8766', modelHostToken: SAVED_SECRET } as never)).toBe(false)
  })
})

describe('Overview Jev tile', () => {
  const withDecisions = (decisions: object, key = 'saved') =>
    ({ transcription: { jevApiKey: key }, decisions }) as never

  it('says Off when Jev is switched off, even with a key saved', () => {
    expect(jevStatus(withDecisions({ jevEnabled: false, jevValue: true, jevMeetingMatch: true })).value).toBe('Off')
    expect(jevStatus(withDecisions({ jevEnabled: true, jevValue: false, jevMeetingMatch: false })).value).toBe('Off')
  })

  it('names the jobs that are on', () => {
    const on = jevStatus(withDecisions({ jevEnabled: true, jevValue: true, jevMeetingMatch: false }))
    expect(on).toMatchObject({ value: 'On', tone: 'ok', detail: 'Rates recordings' })
  })

  it('asks for a key when none is saved', () => {
    expect(jevStatus(withDecisions({}, '')).detail).toBe('Add a key to turn it on')
  })
})

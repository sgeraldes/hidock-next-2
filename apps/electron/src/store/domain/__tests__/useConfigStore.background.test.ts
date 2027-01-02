import { describe, expect, it, vi } from 'vitest'
import { useConfigStore } from '../useConfigStore'

describe('background config refresh', () => {
  it('keeps the settings screen mounted while loading and updates config', async () => {
    let resolve!: (value: unknown) => void
    const get = vi.fn(() => new Promise((done) => { resolve = done }))
    ;(window as unknown as { electronAPI: unknown }).electronAPI = { config: { get } }
    useConfigStore.setState({ configLoading: false, configReady: true })
    const pending = useConfigStore.getState().loadConfig({ background: true })
    expect(useConfigStore.getState().configLoading).toBe(false)
    const config = { transcription: { modelHostUrl: 'example' } }
    resolve({ success: true, data: config })
    await pending
    expect(useConfigStore.getState().configLoading).toBe(false)
    expect(useConfigStore.getState().config).toEqual(config)
  })
})

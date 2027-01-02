/**
 * The Gemini key and the Hugging Face token are encrypted at rest, like the
 * Jev key and the model host token (28-sep-2026: the settings inventory found
 * both in plain text in config.json). And the window never receives a secret.
 *
 * @vitest-environment node
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { tmpdir } from 'os'

const ss = vi.hoisted(() => ({ available: true, failDecrypt: false, failEncrypt: false }))
vi.mock('electron', () => ({
  app: { getPath: () => tmpdir() },
  safeStorage: {
    isEncryptionAvailable: () => ss.available,
    encryptString: (value: string) => {
      if (ss.failEncrypt) throw new Error('encryption backend error')
      return Buffer.from(`CIPHER:${value}`, 'utf8')
    },
    decryptString: (buffer: Buffer) => {
      if (ss.failDecrypt) throw new Error('keychain damaged')
      return buffer.toString('utf8').replace(/^CIPHER:/, '')
    }
  }
}))

let onDisk = '{}'
const written: string[] = []
vi.mock('fs', () => ({
  existsSync: vi.fn(() => true),
  readFileSync: vi.fn(() => onDisk),
  writeFileSync: vi.fn((_path: string, data: string) => {
    written.push(data)
  }),
  mkdirSync: vi.fn(() => {}),
  renameSync: vi.fn(() => {}),
  unlinkSync: vi.fn(() => {}),
  openSync: vi.fn(() => 3),
  fsyncSync: vi.fn(() => {}),
  closeSync: vi.fn(() => {})
}))

const store = vi.hoisted(() => ({ setSecret: vi.fn((..._args: unknown[]) => true) }))
vi.mock('../brains/brain-credential-store', () => ({
  // getSecret null = absent OR unreadable; the store cannot tell us which.
  getBrainCredentialStore: () => ({ getSecret: () => null, setSecret: store.setSecret })
}))

import { saveConfig, initializeConfig, getConfig, syncGeminiKeyToCredentialStore } from '../config'
import { SAVED_SECRET, redactSecrets, withoutSavedSecrets } from '../../../../src/shared/secret-fields'

beforeEach(() => {
  written.length = 0
  onDisk = '{}'
  ss.available = true
  ss.failDecrypt = false
  ss.failEncrypt = false
  store.setSecret.mockClear()
})

describe('secrets at rest', () => {
  it('encrypts cloud ASR credentials and redacts them at the renderer boundary', async () => {
    await saveConfig({ transcription: { museVoiceApiKey: 'test-muse-key', maiTranscribeApiKey: 'test-mai-key' } } as never)
    const body = written[written.length - 1]
    expect(body).not.toContain('test-muse-key')
    expect(body).not.toContain('test-mai-key')
    onDisk = body
    await initializeConfig()
    expect(getConfig().transcription.museVoiceApiKey).toBe('test-muse-key')
    expect(getConfig().transcription.maiTranscribeApiKey).toBe('test-mai-key')
    const publicConfig = redactSecrets(getConfig())
    expect(publicConfig.transcription.museVoiceApiKey).toBe(SAVED_SECRET)
    expect(publicConfig.transcription.maiTranscribeApiKey).toBe(SAVED_SECRET)
  })
  it('writes the Gemini key and the Hugging Face token encrypted, and reads them back', async () => {
    await saveConfig({ transcription: { geminiApiKey: 'AIzaReal', localAsrHfToken: 'hf_real' } } as never) // pragma: allowlist secret
    const body = written[written.length - 1]
    expect(body).not.toContain('AIzaReal')
    expect(body).not.toContain('hf_real')
    onDisk = body
    await initializeConfig()
    expect(getConfig().transcription.geminiApiKey).toBe('AIzaReal') // pragma: allowlist secret
    expect(getConfig().transcription.localAsrHfToken).toBe('hf_real') // pragma: allowlist secret
  })

  it('reads a key written in plain text before this change', async () => {
    onDisk = JSON.stringify({ transcription: { geminiApiKey: 'AIzaOld', localAsrHfToken: 'hf_old' } }) // pragma: allowlist secret
    await initializeConfig()
    expect(getConfig().transcription.geminiApiKey).toBe('AIzaOld') // pragma: allowlist secret
    expect(getConfig().transcription.localAsrHfToken).toBe('hf_old') // pragma: allowlist secret
  })
})

describe('secrets that cannot be protected (review 28-sep-2026)', () => {
  it('refuses to write a secret when encryption is available but fails', async () => {
    ss.failEncrypt = true
    await expect(saveConfig({ transcription: { jevApiKey: 'jev_live' } } as never)).rejects.toThrow(/could not be encrypted/) // pragma: allowlist secret
    expect(written.join('')).not.toContain('jev_live')
  })

  it('an undecryptable secret reads as not set and its ciphertext stays on disk unchanged', async () => {
    onDisk = JSON.stringify({ transcription: { jevApiKey: '__enc__' + Buffer.from('CIPHER:jev_old').toString('base64') } }) // pragma: allowlist secret
    const cipher = JSON.parse(onDisk).transcription.jevApiKey
    ss.failDecrypt = true
    await initializeConfig()
    expect(getConfig().transcription.jevApiKey).toBe('')
    await saveConfig({ transcription: { provider: 'gemini' } } as never)
    expect(JSON.parse(written[written.length - 1]).transcription.jevApiKey).toBe(cipher)
  })

  it('clearing the Gemini key always deletes it, even when the stored one was unreadable', () => {
    expect(syncGeminiKeyToCredentialStore('')).toBe(true)
    expect(store.setSecret).toHaveBeenCalledWith('gemini-api', 'apiKey', null)
  })
})

describe('what the window receives', () => {
  it('gets a "saved" marker for every set secret, and empty stays empty', () => {
    const redacted = redactSecrets({
      calendar: { icsUrl: 'https://outlook/secret.ics', syncEnabled: true },
      transcription: { geminiApiKey: 'AIza', localAsrHfToken: '', jevApiKey: 'j', modelHostToken: 't', provider: 'gemini' } // pragma: allowlist secret
    })
    expect(redacted.calendar).toEqual({ icsUrl: SAVED_SECRET, syncEnabled: true })
    expect(redacted.transcription).toEqual({
      geminiApiKey: SAVED_SECRET,
      localAsrHfToken: '',
      jevApiKey: SAVED_SECRET,
      modelHostToken: SAVED_SECRET,
      provider: 'gemini'
    })
  })

  it('a save that sends the marker back keeps the stored value', () => {
    expect(withoutSavedSecrets({ geminiApiKey: SAVED_SECRET, provider: 'local-asr' })).toEqual({ provider: 'local-asr' })
  })
})

describe('retired transcription providers', () => {
  it.each([
    ['local-asr', 'CohereLabs/cohere-transcribe-03-2026'],
    ['vibevoice', 'microsoft/VibeVoice-ASR']
  ])('migrates %s to the same model on a previously configured remote worker', async (provider, remoteAsrModel) => {
    onDisk = JSON.stringify({
      autoTranscribeRestored2026_07: true,
      transcription: { provider, transcriptionExecution: 'auto', localAsrPath: '/fixture', localAsrHfToken: 'hf_fixture',
        autoTranscribe: true, localAsrDiarize: false, resourcePolicyVersion: 1,
        engineChain: ['configured', 'local:microsoft/VibeVoice-ASR', 'remote:moondream/parakeet-ultra'],
        localAsrVulkan: { model: 'fixture-vulkan-model' } }
    })
    await initializeConfig()
    expect(getConfig().transcription).toMatchObject({
      provider: 'remote-worker', remoteAsrModel, autoTranscribe: true, localAsrHfToken: 'hf_fixture',
      localAsrDiarize: false, localAsrVulkan: { model: 'fixture-vulkan-model' },
      engineChain: ['configured', 'remote:moondream/parakeet-ultra'],
      retiredAsrNotice: { provider, removedLocalFallbacks: 1, pausedAutomatic: false }
    })
    expect(getConfig().transcription).not.toHaveProperty('localAsrPath')
    onDisk = written.at(-1)!
    written.length = 0
    await initializeConfig()
    expect(written).toHaveLength(0)
  })

  it('pauses new automatic submissions for a profile that previously chose local execution', async () => {
    onDisk = JSON.stringify({ transcription: {
      provider: 'local-asr', transcriptionExecution: 'local', autoTranscribe: true,
      engineChain: ['local:CohereLabs/cohere-transcribe-03-2026']
    } })
    await initializeConfig()
    expect(getConfig().transcription).toMatchObject({
      provider: 'remote-worker', autoTranscribe: false, engineChain: ['configured'],
      retiredAsrNotice: { provider: 'local-asr', removedLocalFallbacks: 1, pausedAutomatic: true }
    })
  })
})

it('retains a Vulkan profile and the order of independent local CPU and Vulkan slots', async () => {
  const localAsrVulkan = {
    executable: 'G:/fixture/parakeet-vulkan.exe',
    modelPath: 'G:/fixture/parakeet/model.onnx',
    deviceIndex: 0,
    model: 'nvidia/parakeet-tdt-0.6b-v3'
  }
  const independentChain = ['local:nvidia/parakeet-tdt-0.6b-v3', 'local:cpu', 'local:openai/whisper-large-v3', 'local:future-model']
  onDisk = JSON.stringify({
    autoTranscribeRestored2026_07: true,
    transcription: {
      provider: 'local-asr', transcriptionExecution: 'auto', autoTranscribe: true, localAsrVulkan,
      engineChain: ['configured', 'local:CohereLabs/cohere-transcribe-03-2026', ...independentChain]
    }
  })
  await initializeConfig()
  const notice = getConfig().transcription.retiredAsrNotice!
  expect(notice).toMatchObject({
    provider: 'local-asr', pausedAutomatic: true, removedLocalFallbacks: 1,
    vulkan: { model: localAsrVulkan.model, previousExecution: 'auto' }
  })
  expect(notice.vulkan?.replacementApproved).toBeUndefined()
  await saveConfig({ transcription: { retiredAsrNotice: { ...notice, dismissed: true } } } as never)
  expect(JSON.parse(written.at(-1)!).transcription).toMatchObject({
    provider: 'remote-worker', autoTranscribe: false, localAsrVulkan,
    engineChain: ['configured', ...independentChain],
    retiredAsrNotice: { dismissed: true, vulkan: { model: localAsrVulkan.model, previousExecution: 'auto' } }
  })
})

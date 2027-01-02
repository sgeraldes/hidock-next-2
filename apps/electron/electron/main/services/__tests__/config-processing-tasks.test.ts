/** @vitest-environment node */
import { describe, it, expect, vi, afterAll } from 'vitest'
import { tmpdir } from 'os'
import { join } from 'path'
import { mkdirSync, readFileSync, rmSync } from 'fs'

// Isolated per-process userData dir, as in config-features-default.test.ts.
function testUserDataDir(): string {
  return join(tmpdir(), `hidock-config-task-test-${process.pid}`)
}

vi.mock('electron', () => {
  const dir = testUserDataDir()
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  return {
    app: { getPath: () => testUserDataDir() },
    safeStorage: { isEncryptionAvailable: () => false }
  }
})

afterAll(() => {
  rmSync(testUserDataDir(), { recursive: true, force: true })
})

vi.mock('../brains/brain-credential-store', () => ({
  getBrainCredentialStore: () => ({
    hasSecret: () => false,
    getSecret: () => null,
    setSecret: () => true
  })
}))


import { getConfig, initializeConfig, updateConfig } from '../config'
import { readProcessingTaskSettings } from '../../../../src/shared/processing-task-settings'

describe('per-task configuration', () => {
  it('survives reload and changes inheritance without discarding other values', async () => {
    await updateConfig('processingTasks', { fileTranscription: { language: 'es', retries: 'manual' } })
    await updateConfig('processingTasks', { search: { results: 20 } })
    await updateConfig('processingTasks', { fileTranscription: { language: null } })

    await initializeConfig({ persist: false })
    expect(readProcessingTaskSettings(getConfig().processingTasks, 'fileTranscription'))
      .toEqual({ language: null, retries: 'manual' })
    expect(readProcessingTaskSettings(getConfig().processingTasks, 'search')).toEqual({ results: 20 })
    expect(readProcessingTaskSettings(getConfig().processingTasks, 'summary')).toEqual({})
    expect(JSON.parse(readFileSync(join(testUserDataDir(), 'config.json'), 'utf-8')).processingTasks.search)
      .toEqual({ results: 20 })
  })

  it('does not promote unknown or invalid data to settings', () => {
    expect(readProcessingTaskSettings({ search: { results: '20', reranking: 'off', unrelated: true } }, 'search'))
      .toEqual({ reranking: 'off' })
    expect(readProcessingTaskSettings({ search: ['off'] }, 'search')).toEqual({})
  })
})

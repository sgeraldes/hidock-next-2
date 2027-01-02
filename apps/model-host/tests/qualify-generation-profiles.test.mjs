import { describe, it, expect } from 'vitest'
import { createServer } from 'node:net'
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { generationFingerprint, generationIdentity, generationPaths, generationProfileCapabilities } from '../src/generation.mjs'
import { qualifyGenerationProfiles } from '../src/qualify-generation-profiles.mjs'

async function fixture(run) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'next-generation-qualification-')))
  const root = join(directory, 'host')
  const models = join(directory, 'new-model-root')
  const listener = createServer(socket => socket.destroy())
  await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve))
  const { port } = listener.address()
  const stop = () => new Promise(resolve => listener.close(resolve))
  const config = { bindAddress: '127.0.0.1', port, pythonPath: join(directory, 'python.exe'),
    workerPath: join(directory, 'worker.py'), stateForTest: 'preserved',
    generationBenchmarkRoot: join(directory, 'previous-model-root') }
  try {
    await mkdir(root)
    for (const path of [config.pythonPath, config.workerPath]) await writeFile(path, 'fixture')
    await writeFile(join(root, 'config.json'), JSON.stringify(config))
    for (const profile of ['speed', 'precision']) {
      const { exe, modelFiles, proof } = generationPaths(root, profile, models)
      for (const file of [exe, ...modelFiles]) {
        await mkdir(dirname(file), { recursive: true })
        await writeFile(file, profile)
      }
      await writeFile(proof, 'previous proof for ' + profile)
    }
    await run({ root, models, config, stop })
  } finally {
    if (listener.listening) await stop()
    await rm(directory, { recursive: true, force: true })
  }
}

async function fixtureProof(stage, profile, models) {
  const cfg = JSON.parse(await readFile(join(stage, 'config.json'), 'utf8'))
  expect(cfg.generationBenchmarkRoot).toBe(models)
  expect(cfg.stateForTest).toBeUndefined()
  const identity = generationIdentity(profile)
  const fingerprint = await generationFingerprint(stage, 'lf', profile, models)
  await writeFile(generationPaths(stage, profile, models).proof, JSON.stringify({
    profile, fingerprint, model: identity.model, modelVersion: identity.modelVersion,
    cudaLayers: identity.cudaLayers, device: 'cuda', cleanShutdown: true
  }))
}

async function assertPrevious(root, models, config) {
  expect(JSON.parse(await readFile(join(root, 'config.json'), 'utf8'))).toEqual(config)
  for (const profile of ['speed', 'precision']) {
    expect(await readFile(generationPaths(root, profile, models).proof, 'utf8')).toBe('previous proof for ' + profile)
  }
  expect(await readdir(root)).toHaveLength(3)
}

describe('offline generation profile qualification', () => {
  it('refuses to qualify while the configured host port is in use', async () => fixture(async ({ root, models, config }) => {
    await expect(qualifyGenerationProfiles({ root, models }, {
      qualify: () => { throw new Error('must not run') },
    })).rejects.toThrow('quit the tray and stop the service')
    await assertPrevious(root, models, config)
  }))

  it('preserves both previous proofs and config when the second profile fails', async () => fixture(async ({ root, models, config, stop }) => {
    await stop()
    await expect(qualifyGenerationProfiles({ root, models }, {
      qualify: (stage, profile) => {
        if (profile === 'precision') throw Error('fixture validation failure')
        return fixtureProof(stage, profile, models)
      },
    })).rejects.toThrow('Qualification failed for precision')
    await assertPrevious(root, models, config)
  }))

  it('publishes both staged proofs and preserves unrelated config after verification', async () => fixture(async ({ root, models, config, stop }) => {
    await stop()
    const profiles = []
    await qualifyGenerationProfiles({ root, models }, {
      qualify: async (stage, profile) => {
        expect(await readFile(join(root, 'config.json'), 'utf8')).toBe(JSON.stringify(config))
        profiles.push(profile)
        await fixtureProof(stage, profile, models)
      },
    })
    expect(profiles).toEqual(['speed', 'precision'])
    expect(JSON.parse(await readFile(join(root, 'config.json'), 'utf8'))).toEqual({ ...config, generationBenchmarkRoot: models })
    expect(await generationProfileCapabilities(root, models)).toMatchObject({ speed: { ready: true }, precision: { ready: true } })
    expect(await readdir(root)).toHaveLength(3)
  }))

  it('does not overwrite a config edited while the profiles are being verified', async () => fixture(async ({ root, models, config, stop }) => {
    await stop()
    const changed = { ...config, stateForTest: 'changed elsewhere' }
    await expect(qualifyGenerationProfiles({ root, models }, {
      qualify: async (stage, profile) => {
        await fixtureProof(stage, profile, models)
        if (profile === 'precision') await writeFile(join(root, 'config.json'), JSON.stringify(changed))
      },
    })).rejects.toThrow('configuration changed')
    await assertPrevious(root, models, changed)
  }))

  it('uses the configured model root and publishes new proofs without rewriting configuration', async () =>
    fixture(async ({ root, models, config, stop }) => {
      await stop()
      const configPath = join(root, 'config.json')
      const physicalTemp = await realpath(tmpdir())
      const configuredModels = process.platform === 'win32' ? join(tmpdir(), relative(physicalTemp, models)) : models
      const encoded = '\uFEFF' + JSON.stringify({ ...config, generationBenchmarkRoot: configuredModels }, null, 2) + '\n'
      await writeFile(configPath, encoded)
      const capabilities = await qualifyGenerationProfiles({ root }, {
        qualify: (stage, profile) => fixtureProof(stage, profile, configuredModels),
      })
      expect(capabilities.speed.ready).toBe(true)
      expect(capabilities.precision.ready).toBe(true)
      expect(await readFile(configPath, 'utf8')).toBe(encoded)
    }))

  it('refuses a model root beneath a junction or symlink', async () =>
    fixture(async ({ root, models, config, stop }) => {
      await stop()
      const alias = join(dirname(root), 'redirected')
      await symlink(dirname(models), alias, process.platform === 'win32' ? 'junction' : 'dir')
      const redirected = join(alias, 'new-model-root')
      await expect(qualifyGenerationProfiles({ root, models: redirected }, {
        qualify: () => { throw new Error('must not run') },
      })).rejects.toThrow('without a symlink or junction')
      await assertPrevious(root, models, config)
    }))

  it('fails safely when the configured model root is missing', async () =>
    fixture(async ({ root, models, config, stop }) => {
      await stop()
      await expect(qualifyGenerationProfiles({ root }, {
        qualify: () => { throw new Error('must not run') },
      })).rejects.toMatchObject({ code: 'ENOENT' })
      await assertPrevious(root, models, config)
    }))

  it('leaves another preparation lock and all previous files alone', async () => fixture(async ({ root, models, stop }) => {
    await stop()
    const lock = join(root, 'semantic-preparing.lock')
    await writeFile(lock, 'existing owner')
    await expect(qualifyGenerationProfiles({ root, models })).rejects.toMatchObject({ code: 'EEXIST' })
    expect(await readFile(lock, 'utf8')).toBe('existing owner')
    expect(await readdir(root)).not.toContain('asr-preparing.lock')
  }))
})

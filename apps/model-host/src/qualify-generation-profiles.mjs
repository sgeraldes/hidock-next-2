import { execFile } from 'node:child_process'
import { createServer } from 'node:net'
import { lstat, mkdtemp, open, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, parse, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs, promisify } from 'node:util'
import { DEFAULTS, updateConfigFile } from './config.mjs'
import { GENERATION_PROFILE_IDS } from './generation-catalog.mjs'
import { generationPaths, generationProfileCapabilities } from './generation.mjs'

const exec = promisify(execFile)
const LOCKS = ['asr-preparing.lock', 'semantic-preparing.lock', 'generation-preparing.lock']
const validator = fileURLToPath(new URL('./validate-generation.mjs', import.meta.url))

async function localPath(path, kind) {
  if (typeof path !== 'string' || !isAbsolute(path) || /^[/\\]{2}/.test(path) ||
      (process.platform === 'win32' && !/^[a-z]:[/\\]$/i.test(parse(path).root))) {
    throw new Error('Use an absolute path on a local drive.')
  }
  const normalized = resolve(path)
  const info = await lstat(normalized)
  const fail = () => new Error('Expected an existing local ' + kind + ' without a symlink or junction: ' + path)
  if (kind === 'directory' ? !info.isDirectory() : !info.isFile()) throw fail()
  const volume = parse(normalized).root
  for (let parent = dirname(normalized); parent !== volume; parent = dirname(parent)) {
    if ((await lstat(parent)).isSymbolicLink()) throw fail()
  }
  // Real paths may expand Windows 8.3 aliases. A different volume means the drive redirected.
  const physical = await realpath(normalized)
  if (parse(physical).root.toLowerCase() !== volume.toLowerCase()) throw fail()
  return physical
}

function holdEndpoint(port, host) {
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new Error('Model Host must have a fixed, valid port for offline qualification.')
  }
  const probe = createServer(socket => socket.destroy())
  return new Promise((resolveLease, reject) => {
    probe.once('error', error => reject(new Error('Cannot reserve Model Host port ' + port +
      '; quit the tray and stop the service before qualifying.', { cause: error })))
    probe.listen({ port, host, exclusive: true }, () => resolveLease(probe))
  })
}

function validateProfile(stage, profile) {
  return exec(process.execPath, [validator, stage, profile, '--preparation-locked'], {
    timeout: 15 * 60_000, windowsHide: true, maxBuffer: 256 * 1024,
  })
}

async function readOptional(file) {
  try { return await readFile(await localPath(file, 'file')) } catch (error) { if (error.code !== 'ENOENT') throw error; return null }
}

export async function qualifyGenerationProfiles({ root: requestedRoot, models: requestedModels }, {
  qualify = validateProfile,
} = {}) {
  const root = await localPath(requestedRoot, 'directory')
  const configPath = await localPath(join(root, 'config.json'), 'file')
  const original = await readFile(configPath)
  const config = { ...DEFAULTS, ...JSON.parse(original.toString('utf8').replace(/^\uFEFF/, '')) }
  const selectedModels = requestedModels ?? config.generationBenchmarkRoot
  if (!selectedModels) throw new Error('No generation benchmark root is configured. Supply --models for registration.')
  const physicalModels = await localPath(selectedModels, 'directory')
  // Proof fingerprints include paths. Requalification follows the exact root the host will read.
  const models = requestedModels === undefined ? selectedModels : physicalModels
  await localPath(config.pythonPath, 'file')
  await localPath(config.workerPath, 'file')
  const runtime = await localPath(join(models, 'runtime'), 'directory')
  const binaries = (await readdir(runtime)).filter(name => /\.(exe|dll)$/i.test(name))
  await Promise.all(binaries.map(name => localPath(join(runtime, name), 'file')))
  for (const profile of GENERATION_PROFILE_IDS) {
    const { exe, modelFiles } = generationPaths(root, profile, models)
    await Promise.all([exe, ...modelFiles].map(path => localPath(path, 'file')))
  }

  const locks = []
  const leases = []
  let stage
  let retainRecovery = false
  try {
    for (const name of LOCKS) {
      const path = join(root, name)
      locks.push({ path, handle: await open(path, 'wx', 0o600) })
    }
    const tls = Boolean(config.tlsCertPath && config.tlsKeyPath)
    if (tls) leases.push(await holdEndpoint(config.port, '127.0.0.1'))
    leases.push(await holdEndpoint(tls ? config.tlsPort || config.port + 1 : config.port, config.bindAddress || undefined))

    stage = await mkdtemp(join(root, '.generation-qualification-'))
    const stagedConfig = join(stage, 'config.json')
    updateConfigFile({
      pythonPath: config.pythonPath, workerPath: config.workerPath, generationBenchmarkRoot: models,
    }, stagedConfig)
    for (const profile of GENERATION_PROFILE_IDS) {
      try { await qualify(stage, profile) } catch (error) {
        throw new Error('Qualification failed for ' + profile + ': ' + error.message, { cause: error })
      }
    }
    const capabilities = await generationProfileCapabilities(stage, models)
    if (!GENERATION_PROFILE_IDS.every(profile => capabilities[profile]?.ready)) {
      throw new Error('Both newly generated profiles must pass the host readiness check.')
    }
    if (!(await readFile(configPath)).equals(original)) {
      throw new Error('Model Host configuration changed during qualification; no profiles were published.')
    }

    // Make every backup before replacing the first proof. The startup locks and
    // port leases keep this multi-file commit invisible to the service.
    let publishConfig
    if (requestedModels !== undefined && config.generationBenchmarkRoot !== models) {
      publishConfig = join(stage, 'publish-config.json')
      await writeFile(publishConfig, original, { flag: 'wx', mode: 0o600 })
      updateConfigFile({ generationBenchmarkRoot: models }, publishConfig)
    }
    const proofs = []
    for (const profile of GENERATION_PROFILE_IDS) {
      const destination = generationPaths(root, profile, models).proof
      const stagedProof = generationPaths(stage, profile, models).proof
      const existing = await readOptional(destination)
      const backup = join(stage, 'previous-' + profile + '.json')
      if (existing) {
        await writeFile(backup, existing, { flag: 'wx', mode: 0o600 })
      }
      proofs.push({ destination, stagedProof, backup: existing ? backup : null })
    }
    const published = []
    try {
      for (const proof of proofs) {
        await rename(proof.stagedProof, proof.destination)
        published.push(proof)
      }
      if (!(await readFile(configPath)).equals(original)) {
        throw new Error('Model Host configuration changed during publication; previous proofs were restored.')
      }
      if (publishConfig) await rename(publishConfig, configPath)
    } catch (error) {
      const restored = await Promise.allSettled(published.map(proof => proof.backup
        ? rename(proof.backup, proof.destination) : rm(proof.destination, { force: true })))
      if (restored.some(result => result.status === 'rejected')) {
        retainRecovery = true
        throw new Error('Could not restore all previous proofs. Keep Model Host stopped; recovery files are in ' + stage,
          { cause: error })
      }
      throw error
    }
    return capabilities
  } finally {
    await Promise.all(leases.map(probe => new Promise(resolveClose => probe.close(resolveClose))))
    for (const { path, handle } of locks.reverse()) {
      await handle.close()
      if (!retainRecovery) await rm(path, { force: true })
    }
    if (stage && !retainRecovery) await rm(stage, { recursive: true, force: true })
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values } = parseArgs({ options: {
      root: { type: 'string' }, models: { type: 'string' }, configured: { type: 'boolean' },
    } })
    if (Boolean(values.configured) === (values.models !== undefined)) {
      throw new Error('Use --root with either --models for registration or --configured for requalification.')
    }
    await qualifyGenerationProfiles(values)
    console.log('Speed and Precision are ready. Start Model Host from the tray to use the new profiles.')
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}

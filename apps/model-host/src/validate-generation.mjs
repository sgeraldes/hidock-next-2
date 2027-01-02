import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { createReadStream } from 'node:fs'
import { readFile, writeFile, open, unlink, stat, rename } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { BENCHMARK_RUNTIME_COMMIT, benchmarkGenerationProfile } from './generation-catalog.mjs'
import { generationPaths, generationFingerprint, generationIdentity, runGeneration } from './generation.mjs'

async function verifyBenchmarkArtifacts(paths, profile) {
  const { stdout, stderr } = await promisify(execFile)(paths.exe, ['--version'], {
    cwd: dirname(paths.exe), windowsHide: true, timeout: 10_000,
  })
  const version = new RegExp('\\b' + BENCHMARK_RUNTIME_COMMIT + '\\b')
  if (!version.test(stdout + stderr)) throw Error('Benchmark runtime version mismatch')
  for (const [index, [, size, sha256]] of benchmarkGenerationProfile(profile).files.entries()) {
    const file = paths.modelFiles[index]
    if ((await stat(file)).size !== size) throw Error('Benchmark model part size mismatch')
    const digest = createHash('sha256')
    for await (const chunk of createReadStream(file, { highWaterMark: 4 * 1024 * 1024 })) digest.update(chunk)
    if (digest.digest('hex') !== sha256) throw Error('Benchmark model part digest mismatch')
  }
}

const [root, ...args] = process.argv.slice(2)
if (!root) throw Error('Host root required')
const profileArgs = args.filter(arg => arg !== '--preparation-locked')
const [profile] = profileArgs
const identity = generationIdentity(profile)
if (profileArgs.length > 1 || !identity) throw Error('Use a single generation profile: speed or precision')
const externallyLocked = args.includes('--preparation-locked')
const lockPath = join(root, 'asr-preparing.lock')
const lock = externallyLocked ? null : await open(lockPath, 'wx')
try {
  const config = JSON.parse((await readFile(join(root, 'config.json'), 'utf8')).replace(/^\uFEFF/, ''))
  const benchmarkRoot = config.generationBenchmarkRoot
  const paths = generationPaths(root, profile, benchmarkRoot)
  const tempProof = paths.proof + '.tmp'
  await unlink(paths.proof).catch(error => { if (error.code !== 'ENOENT') throw error })

  const fingerprint = await generationFingerprint(root, 'lf', profile, benchmarkRoot)
  if (profile !== undefined) await verifyBenchmarkArtifacts(paths, profile)
  const result = await runGeneration({
    profile,
    expectedModelVersion: identity.modelVersion,
    messages: [{ role: 'system', content: 'Responde solamente con un objeto JSON válido.' },
      { role: 'user', content: 'Devuelve un objeto JSON con la clave idioma y el valor español.' }],
    maxOutputTokens: identity.lowReasoning ? 512 : 64, temperature: 0, jsonMode: true,
  }, { root, pythonPath: config.pythonPath, workerPath: config.workerPath, validation: true, benchmarkRoot })

  if (JSON.parse(result.text).idioma !== 'español') throw Error('Spanish structured generation verification failed')
  if (fingerprint !== await generationFingerprint(root, 'lf', profile, benchmarkRoot)) {
    throw Error('Prepared artifacts changed during qualification')
  }
  try {
    await writeFile(tempProof, JSON.stringify({
      profile: result.profile, model: result.model, modelVersion: result.modelVersion, device: result.device,
      cudaLayers: result.cudaLayers, cleanShutdown: result.cleanShutdown, inputTokens: result.inputTokens,
      outputTokens: result.outputTokens, fingerprint, verifiedAt: new Date().toISOString(),
    }, null, 2))
    await rename(tempProof, paths.proof)
  } finally {
    await unlink(tempProof).catch(error => { if (error.code !== 'ENOENT') throw error })
  }
  console.log('Managed generation ' + (profile ?? 'legacy') + ' Spanish JSON and clean teardown passed')
} finally {
  if (lock) { await lock.close(); await unlink(lockPath) }
}

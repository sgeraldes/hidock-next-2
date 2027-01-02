import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { createServer } from 'node:net'
import { isAbsolute } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'

export interface LocalNemotronSettings {
  executable: string
  modelPath: string
  deviceIndex: number
}

/** An authenticated loopback server owned by the active native recording session. */
export async function startLocalNemotron(settings: LocalNemotronSettings, signal: AbortSignal) {
  if (process.platform !== 'win32' || !Number.isInteger(settings.deviceIndex) || settings.deviceIndex < 0 ||
      ![settings.executable, settings.modelPath].every(path => typeof path === 'string' && isAbsolute(path) && existsSync(path))) {
    throw Error('Configure the local Nemotron Vulkan executable, model, and GPU in HiDock')
  }
  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const address = probe.address()
  await new Promise<void>((resolve, reject) => probe.close(error => error ? reject(error) : resolve()))
  if (!address || typeof address === 'string') throw Error('Could not reserve the local Nemotron port')
  signal.throwIfAborted()
  const origin = `http://127.0.0.1:${address.port}`
  const token = randomBytes(32).toString('hex')
  const device = `vulkan:${settings.deviceIndex}`
  const gpuEvidence = new RegExp(`\\bbackend=Vulkan${settings.deviceIndex}\\b`, 'i')
  const child = spawn(settings.executable, [
    'serve', '--asr-model', settings.modelPath, '--host', '127.0.0.1', '--port', String(address.port),
    '--device', device, '--api-key', token
  ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  let ended = false
  let diagnostic = ''
  let gpuObserved = false
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', chunk => {
      diagnostic = (diagnostic + chunk.toString()).slice(-8192)
      gpuObserved ||= gpuEvidence.test(diagnostic)
    })
  }
  child.once('error', () => { ended = true })
  child.once('exit', () => { ended = true })
  const stop = () => {
    signal.removeEventListener('abort', stop)
    if (!ended) child.kill()
  }
  signal.addEventListener('abort', stop, { once: true })
  const startup = AbortSignal.any([signal, AbortSignal.timeout(30000)])
  try {
    while (!startup.aborted && !ended) {
      const response = await fetch(`${origin}/ready`, {
        headers: { authorization: `Bearer ${token}` }, redirect: 'error',
        signal: AbortSignal.any([startup, AbortSignal.timeout(1500)])
      }).catch(() => null)
      if (response?.ok && gpuObserved) {
        const ready = await response.json()
        if (ready.device === device && ready.ready !== false) {
          startup.throwIfAborted()
          return { origin, token, stop }
        }
      }
      await wait(250, undefined, { signal: startup })
    }
    throw Error('Local Nemotron did not confirm startup on the selected Vulkan GPU')
  } catch {
    stop()
    signal.throwIfAborted()
    throw Error('Local Nemotron could not start on the selected Vulkan GPU')
  }
}

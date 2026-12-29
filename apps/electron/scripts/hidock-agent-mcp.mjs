// A stdio adapter for the single MCP endpoint hosted by the running HiDock app.
// It forwards protocol messages, and never starts HiDock or opens its database.
import { readFile } from 'node:fs/promises'
import { request } from 'node:http'
import { isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'

const profile = process.env.HIDOCK_AGENT_PROFILE || (
  process.env.APPDATA && join(process.env.APPDATA, 'hidock-universal-knowledge-hub')
)

const unavailable = 'Open HiDock Next for the configured profile and retry.'
let protocolVersion

function reply(message) {
  process.stdout.write(JSON.stringify(message) + '\n')
}

function fail(message, id, code = -32000) {
  reply({ jsonrpc: '2.0', id, error: { code, message } })
}

function localRequest(lock, { path, method, headers, body, timeout }) {
  return new Promise(resolve => {
    const req = request({
      hostname: '127.0.0.1', port: lock.port, path, method,
      headers: { ...headers, authorization: 'Bearer ' + lock.token },
      // Use a direct connection even when Node is configured to use proxies.
      agent: false, signal: AbortSignal.timeout(timeout),
    }, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('error', () => resolve(null))
      res.on('end', () => {
        let payload
        try { payload = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { /* empty or unrecognized response */ }
        resolve({ status: res.statusCode, payload })
      })
    })
    req.on('error', () => resolve(null))
    req.end(body)
  })
}

async function forward(message) {
  if (!profile || !isAbsolute(profile)) {
    throw new Error('Set HIDOCK_AGENT_PROFILE to the absolute HiDock profile directory.')
  }

  let lock
  try {
    lock = JSON.parse(await readFile(join(profile, 'brain.json'), 'utf8'))
  } catch {
    throw new Error(unavailable)
  }
  if (lock?.kind !== 'app' || !Number.isSafeInteger(lock.port) || lock.port < 1 || lock.port > 65535 ||
      typeof lock.instanceId !== 'string' || typeof lock.token !== 'string' || !lock.token) {
    throw new Error(unavailable)
  }

  const probe = await localRequest(lock, { path: '/health', method: 'GET', timeout: 1500 })
  const health = probe?.status === 200 && probe.payload
  if (health?.kind !== 'app' || health.instanceId !== lock.instanceId || health.pid !== lock.pid) {
    throw new Error(unavailable)
  }

  const body = JSON.stringify(message)
  const response = await localRequest(lock, {
    path: '/mcp', method: 'POST',
    headers: {
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(body),
      ...(protocolVersion ? { 'mcp-protocol-version': protocolVersion } : {}),
    },
    body, timeout: 30000,
  })
  if (!response || response.status === 401) {
    throw new Error('HiDock Next stopped responding. Check its status and retry.')
  }
  if (response.status === 404 || response.status === 405) {
    throw new Error('Update HiDock Next to a version that supports the transcript MCP endpoint.')
  }
  if (response.status === 202 && message.id === undefined) return

  const result = response.payload
  if (!result || result.jsonrpc !== '2.0' || result.id !== message.id) {
    throw new Error('HiDock Next could not complete the transcript MCP request.')
  }
  if (message.method === 'initialize' && typeof result.result?.protocolVersion === 'string') {
    protocolVersion = result.result.protocolVersion
  }
  if (message.id !== undefined) reply(result)
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false })
for await (const line of lines) {
  if (!line.trim()) continue
  let message
  try {
    message = JSON.parse(line)
  } catch {
    fail('Invalid MCP JSON.', null, -32700)
    continue
  }
  if (message?.jsonrpc !== '2.0' || typeof message.method !== 'string') {
    fail('Invalid MCP request.', message?.id ?? null, -32600)
    continue
  }
  try {
    await forward(message)
  } catch (error) {
    if (message.id !== undefined) fail(error.message, message.id)
  }
}

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('./hidock-agent-mcp.mjs', import.meta.url))
const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } }
const list = { jsonrpc: '2.0', id: 2, method: 'tools/list' }

function runBridge(profile, messages) {
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [script], {
      env: {
        ...process.env, HIDOCK_AGENT_PROFILE: profile,
        NODE_USE_ENV_PROXY: '1', HTTP_PROXY: 'http://127.0.0.1:1', NO_PROXY: '',
      },
      timeout: 5000, windowsHide: true,
    }, (error, stdout, stderr) => {
      if (error) return reject(error)
      assert.equal(stderr, '')
      resolve(stdout.trim().split('\n').map(line => JSON.parse(line)))
    })
    child.stdin.end(messages.map(message => JSON.stringify(message)).join('\n') + '\n')
  })
}

async function profileDirectory(t) {
  const profile = await mkdtemp(join(tmpdir(), 'hidock-bridge-test-'))
  t.after(() => rm(profile, { recursive: true }))
  return profile
}

test('instructs the client to open HiDock when the app lock is missing', async t => {
  const profile = await profileDirectory(t)
  const [result] = await runBridge(profile, [init])
  assert.equal(result.id, init.id)
  assert.match(result.error.message, /Open HiDock Next/)
})

test('keeps the bearer on localhost and dispatches negotiated MCP requests', async t => {
  const profile = await profileDirectory(t)
  const token = randomUUID()
  const instanceId = randomUUID()
  const seen = []
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== 'Bearer ' + token) return res.writeHead(401).end()
    res.setHeader('content-type', 'application/json')
    if (req.url === '/health') return res.end(JSON.stringify({ kind: 'app', instanceId, pid: process.pid }))
    if (req.url !== '/mcp') return res.writeHead(404).end()
    let data = ''
    for await (const chunk of req) data += chunk
    const message = JSON.parse(data)
    seen.push([message.method, req.headers['mcp-protocol-version']])
    const result = message.method === 'initialize' ? { protocolVersion: '2025-06-18' } : { tools: [] }
    res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const lock = { kind: 'app', token, instanceId, pid: process.pid, port: server.address().port }
  await writeFile(join(profile, 'brain.json'), JSON.stringify(lock))
  const responses = await runBridge(profile, [init, list])
  assert.deepEqual(responses.map(response => response.id), [1, 2])
  assert.deepEqual(seen, [['initialize', undefined], ['tools/list', '2025-06-18']])
  assert.equal(JSON.stringify(responses).includes(token), false)

  await writeFile(join(profile, 'brain.json'), JSON.stringify({ ...lock, instanceId: randomUUID() }))
  const [stale] = await runBridge(profile, [list])
  assert.match(stale.error.message, /Open HiDock Next/)
  assert.equal(seen.length, 2)
})

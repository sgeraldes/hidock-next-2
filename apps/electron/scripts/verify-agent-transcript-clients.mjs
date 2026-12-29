// Exercise a native MCP client against a running synthetic HiDock profile.
// The local model endpoint deterministically requests tools without using an LLM.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, isAbsolute, join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'

const [client, inputProfile, query, marker, filename, executable, installedBridge] = process.argv.slice(2)
assert(['claude', 'codex', 'opencode'].includes(client) && inputProfile && isAbsolute(inputProfile) &&
  query && marker && filename && basename(filename) === filename && executable,
'Usage: node verify-agent-transcript-clients.mjs <claude|codex|opencode> <synthetic profile> <search> <read marker> <staged filename> <client exe> [installed bridge]')
const profile = await realpath(inputProfile)
assert((await stat(join(profile, '.hidock-agent-acceptance'))).isFile(), 'Use a marked synthetic profile.')
assert((await stat(join(profile, 'agent-audio', filename))).isFile(), 'Stage the synthetic audio first.')
const bridge = installedBridge
  ? await realpath(installedBridge)
  : fileURLToPath(new URL('./hidock-agent-mcp.mjs', import.meta.url))
const cliHome = await mkdtemp(join(tmpdir(), 'hidock-mcp-client-'))
const work = join(cliHome, 'work')
await mkdir(work)

const toolNames = ['search_recordings', 'read_transcript', 'request_transcription', 'get_transcription_status']
const requestId = randomUUID()
const proof = { client, results: [], polls: 0 }
const routes = new Set()
const prompt = 'Exercise the HiDock MCP tools against the synthetic acceptance fixture.'
const success = 'HIDOCK_SYNTHETIC_ACCEPTANCE_PASSED'
let recordingId
let submittedId
let lastAction
let nextStep = 0
let failure

// MCP SDKs wrap tool results in different transport envelopes. Prefer structured
// content, and follow text wrappers only when they contain structured JSON.
function unpack(value, predicate) {
  if (typeof value === 'string') {
    // Codex can prepend its tool execution summary to structured JSON.
    const json = value.replace(/^Wall time: [^\r\n]+\r?\nOutput:\r?\n/, '')
    try { return unpack(JSON.parse(json), predicate) } catch { return undefined }
  }
  if (!value || typeof value !== 'object') return undefined
  if (predicate(value)) return value
  for (const item of Object.values(value)) {
    const result = unpack(item, predicate)
    if (result !== undefined) return result
  }
}

function findTimedSegment(result, expectedMarker) {
  const segment = unpack(result, candidate =>
    typeof candidate.text === 'string' && candidate.text.trim().length > 0 &&
    (!expectedMarker || candidate.text.includes(expectedMarker)) &&
    typeof candidate.start === 'number' && typeof candidate.end === 'number' &&
    candidate.end > candidate.start &&
    (!expectedMarker || typeof candidate.speaker === 'string' && candidate.speaker.length > 0))
  assert(segment, 'Expected a timed transcript segment and the seeded speaker when specified.')
  return segment
}

function lastResult(body) {
  const messages = body.messages ?? body.input ?? []
  const callId = lastAction?.callId
  const anthropic = messages.flatMap(message => Array.isArray(message.content) ? message.content : [])
    .findLast(item => item.type === 'tool_result' && item.tool_use_id === callId)
  const openai = messages.findLast(item => item.call_id === callId && item.type === 'function_call_output' ||
    item.tool_call_id === callId && item.role === 'tool')
  const result = anthropic?.content ?? openai?.output ?? openai?.content
  assert(result !== undefined && !anthropic?.is_error, 'Expected the actual client tool result.')
  return result
}

async function countMarkerFiles(root, marker) {
  let files = 0
  let logs = 0
  let skipped = 0
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    const file = join(entry.parentPath, entry.name)
    if ((await stat(file)).size > 64 * 1024 * 1024) {
      skipped += 1
      continue
    }
    // Count raw markers in text files and uncompressed local stores (including
    // SQLite pages and journals) without exporting data or filesystem paths.
    if ((await readFile(file)).includes(Buffer.from(marker))) {
      files += 1
      if (/\.log(?:\.\d+)?$|[\\/](?:logs?|debug)[\\/]/i.test(file)) logs += 1
    }
  }
  return { files, logs, skipped }
}

async function modelAction(body) {
  if (nextStep === 6) return { text: success }
  const tools = (body.tools ?? []).flatMap(tool => tool.type === 'namespace'
    ? tool.tools.map(nested => ({ name: nested.name, namespace: tool.name }))
    : [{ name: tool.name ?? tool.function?.name }]).filter(tool => tool.name)
  // OpenCode also asks its model for a session title with no tools attached.
  if (client === 'opencode' && tools.length === 0) return { text: 'Synthetic HiDock acceptance' }
  const tool = (name, args) => {
    const match = tools.find(candidate => candidate.name === name || candidate.name.endsWith('_' + name))
    assert(match, 'Client did not discover tool ' + name + '.')
    return { ...match, args, callId: 'call_hidock_' + nextStep + '_' + proof.polls }
  }
  if (nextStep === 0) {
    for (const name of toolNames) assert(tools.some(t => t.name.endsWith(name)), 'Missing tool ' + name + '.')
    proof.results.push('discovery')
    nextStep = 1
    return tool('search_recordings', { query, limit: 10 })
  }
  const result = lastResult(body)
  if (nextStep === 1) {
    const recording = unpack(result, item => typeof item.recordingId === 'string' &&
      typeof item.filename === 'string' && item.filename.includes(query) && item.hasTranscript === true)
    assert(recording, 'Expected the seeded recording in search results.')
    recordingId = recording.recordingId
    proof.results.push('search')
    nextStep = 2
    return tool('read_transcript', { recordingId })
  }
  if (nextStep === 2) {
    assert(unpack(result, item => item.recordingId === recordingId && Array.isArray(item.segments)), 'Expected the seeded transcript ID.')
    findTimedSegment(result, marker)
    proof.results.push('read-timed-speaker')
    nextStep = 3
    return tool('request_transcription', { filename, requestId })
  }
  if (nextStep === 3) {
    submittedId = unpack(result, item => item.requestId === requestId && typeof item.recordingId === 'string')?.recordingId
    assert(submittedId && submittedId !== recordingId, 'Expected the imported synthetic audio ID.')
    proof.results.push('submit-file')
    nextStep = 4
    return tool('get_transcription_status', { recordingId: submittedId })
  }
  if (nextStep === 4) {
    const poll = unpack(result, item => item.recordingId === submittedId && Array.isArray(item.jobs))
    const job = poll?.jobs.at(0)
    const status = job?.status
    proof.polls += 1
    if (['pending', 'queued', 'processing', 'transcribing', 'running', 'completed', 'failed', 'cancelled'].includes(status)) {
      proof.lastJobStatus = status
    }
    if (status !== 'completed' || !poll.hasTranscript) {
      assert(['pending', 'queued', 'processing', 'transcribing', 'running', 'completed'].includes(status), 'Transcription did not reach a supported active or completed state.')
      await pause(1000)
      return tool('get_transcription_status', { recordingId: submittedId })
    }
    if (typeof job.provider === 'string' && /^[a-z0-9_-]{1,64}$/.test(job.provider)) proof.provider = job.provider
    proof.results.push('completed')
    nextStep = 5
    return tool('read_transcript', { recordingId: submittedId })
  }
  assert(unpack(result, item => item.recordingId === submittedId && Array.isArray(item.segments)), 'Expected the submitted audio transcript.')
  const segment = findTimedSegment(result)
  proof.newTranscriptHasSpeaker = typeof segment.speaker === 'string' && segment.speaker.length > 0
  proof.results.push('read-new-transcript')
  nextStep = 6
  return { text: success }
}

function sendEvents(response, events) {
  response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
  for (const event of events) {
    if (event.type) response.write('event: ' + event.type + '\n')
    response.write('data: ' + JSON.stringify(event) + '\n\n')
  }
  response.end()
}

function anthropic(response, action, body) {
  const content = action.name
    ? { type: 'tool_use', id: action.callId, name: action.name, input: action.args }
    : { type: 'text', text: action.text }
  const usage = { input_tokens: 32, output_tokens: 8 }
  const stop_reason = action.name ? 'tool_use' : 'end_turn'
  const message = { id: 'msg_' + randomUUID(), type: 'message', role: 'assistant', model: body.model, usage }
  if (!body.stream) return response.end(JSON.stringify({ ...message, content: [content], stop_reason }))
  sendEvents(response, [
    { type: 'message_start', message: { ...message, content: [], stop_reason: null } },
    { type: 'content_block_start', index: 0, content_block: action.name ? { ...content, input: {} } : { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: action.name
      ? { type: 'input_json_delta', partial_json: JSON.stringify(action.args) }
      : { type: 'text_delta', text: action.text } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason, stop_sequence: null }, usage },
    { type: 'message_stop' },
  ])
}

function responses(response, action, body) {
  const id = 'resp_' + randomUUID()
  const item = action.name
    ? { id: 'fc_' + id, type: 'function_call', call_id: action.callId, name: action.name,
        namespace: action.namespace, arguments: JSON.stringify(action.args) }
    : { id: 'msg_' + id, type: 'message', role: 'assistant', content: [{ type: 'output_text', text: action.text, annotations: [] }] }
  const created = { id, object: 'response', model: body.model, status: 'in_progress', output: [] }
  const completed = { ...created, status: 'completed', output: [{ ...item, status: 'completed' }] }
  const events = [
    { type: 'response.created', response: created },
    { type: 'response.output_item.added', output_index: 0, item: action.name ? { ...item, arguments: '' } : { ...item, content: [] } },
  ]
  if (!action.name) events.push({ type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: action.text })
  events.push(
    { type: 'response.output_item.done', output_index: 0, item: completed.output[0] },
    { type: 'response.completed', response: completed },
  )
  sendEvents(response, events)
}

function chatCompletions(response, action, body) {
  const base = { id: 'chatcmpl-' + randomUUID(), object: 'chat.completion.chunk', created: 0, model: body.model }
  const delta = action.name
    ? { role: 'assistant', tool_calls: [{ index: 0, id: action.callId, type: 'function', function: { name: action.name, arguments: JSON.stringify(action.args) } }] }
    : { role: 'assistant', content: action.text }
  const finish_reason = action.name ? 'tool_calls' : 'stop'
  if (!body.stream) return response.end(JSON.stringify({ ...base, object: 'chat.completion', choices: [{ index: 0, message: delta, finish_reason }] }))
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  response.write('data: ' + JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: null }] }) + '\n\n')
  response.write('data: ' + JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason }] }) + '\n\n')
  response.end('data: [DONE]\n\n')
}

const server = createServer(async (req, res) => {
  const path = new URL(req.url, 'http://127.0.0.1').pathname
  routes.add(path)
  try {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = raw ? JSON.parse(raw) : {}
    if (path.endsWith('/count_tokens')) return res.end('{"input_tokens":32}')
    if (path.endsWith('/models')) return res.end('{"object":"list","data":[]}')
    const protocol = { '/v1/messages': anthropic, '/v1/responses': responses, '/v1/chat/completions': chatCompletions }[path]
    if (!protocol) return res.writeHead(404).end('{}')
    const action = await modelAction(body)
    if (action.name) lastAction = action
    protocol(res, action, body)
  } catch (error) {
    failure ??= error instanceof assert.AssertionError ? error.message : 'Local model protocol rejected a request.'
    if (!res.headersSent) res.writeHead(400, { 'content-type': 'application/json' })
    res.end('{"error":{"message":"Synthetic acceptance assertion failed"}}')
  }
})

try {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = 'http://127.0.0.1:' + server.address().port
  // Preserve Windows runtime essentials only, keeping authenticated provider
  // settings, connectors, session history and arbitrary inherited proxies out.
  const inherited = ['Path', 'SystemRoot', 'SystemDrive', 'WINDIR', 'ComSpec',
    'PATHEXT', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramData']
  const env = Object.fromEntries(inherited.filter(key => process.env[key]).map(key => [key, process.env[key]]))
  Object.assign(env, {
    HOME: cliHome, USERPROFILE: cliHome, APPDATA: cliHome, LOCALAPPDATA: cliHome,
    XDG_CONFIG_HOME: cliHome, XDG_DATA_HOME: cliHome, XDG_STATE_HOME: cliHome, XDG_CACHE_HOME: cliHome,
    TEMP: cliHome, TMP: cliHome, HIDOCK_AGENT_PROFILE: profile,
    HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', ALL_PROXY: 'http://127.0.0.1:1',
    NO_PROXY: '127.0.0.1,localhost', DO_NOT_TRACK: '1',
  })
  const command = [process.execPath, bridge]
  const json = JSON.stringify
  let args
  if (client === 'claude') {
    Object.assign(env, {
      CLAUDE_CONFIG_DIR: cliHome, ANTHROPIC_BASE_URL: base,
      ANTHROPIC_API_KEY: 'local-fixture', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      DISABLE_NONESSENTIAL_TRAFFIC: '1', ENABLE_TOOL_SEARCH: 'false', DISABLE_PROMPT_CACHING: '1',
    })
    const config = join(cliHome, 'mcp.json')
    await writeFile(config, json({ mcpServers: { hidock: { command: command[0], args: command.slice(1) } } }))
    args = ['--bare', '--strict-mcp-config', '--mcp-config', config, '--no-session-persistence',
      '--allowed-tools', 'mcp__hidock__*', '--model', 'claude-sonnet-4-6', '-p', prompt]
  } else if (client === 'codex') {
    Object.assign(env, { CODEX_HOME: cliHome, HIDOCK_QA_MODEL_KEY: 'local-fixture' })
    await writeFile(join(cliHome, 'config.toml'), [
      'model = "gpt-5.4"', 'model_provider = "fixture"', 'web_search = "disabled"',
      'approval_policy = "never"', 'sandbox_mode = "read-only"', 'check_for_update_on_startup = false',
      '[analytics]', 'enabled = false', '[otel]', 'log_user_prompt = false', 'exporter = "none"',
      'log_exporter = "none"', 'trace_exporter = "none"', 'metrics_exporter = "none"',
      '[model_providers.fixture]', 'name = "Local fixture"', 'base_url = ' + json(base + '/v1'),
      'env_key = "HIDOCK_QA_MODEL_KEY"', 'wire_api = "responses"',
      '[mcp_servers.hidock]', 'command = ' + json(command[0]), 'args = ' + json(command.slice(1)),
      'env_vars = ["HIDOCK_AGENT_PROFILE"]', 'required = true', 'default_tools_approval_mode = "approve"',
    ].join('\n'))
    args = ['exec', '--ephemeral', '--skip-git-repo-check', '--color', 'never', prompt]
  } else {
    Object.assign(env, {
      OPENCODE_CONFIG: join(work, 'opencode.json'), OPENCODE_DISABLE_AUTOUPDATE: 'true',
      OPENCODE_DISABLE_MODELS_FETCH: 'true', OPENCODE_DISABLE_LSP_DOWNLOAD: 'true',
    })
    await writeFile(env.OPENCODE_CONFIG, json({
      model: 'fixture/local',
      providers: { fixture: {
        package: '@opencode/ai/providers/openai-compatible',
        settings: { baseURL: base + '/v1', apiKey: 'local-fixture' },
        models: { local: { modelID: 'local', name: 'Local fixture', toolCall: true } },
      } },
      mcp: { servers: { hidock: { type: 'local', command, codemode: false, environment: { HIDOCK_AGENT_PROFILE: profile } } } },
    }))
    args = ['--standalone', 'run', '--model', 'fixture/local', '--auto', '--format', 'json', prompt]
  }

  const processHandle = spawn(executable, args, { cwd: work, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  processHandle.stdout.on('data', chunk => { output = (output + chunk).slice(-65536) })
  processHandle.stderr.resume()
  const timer = setTimeout(() => processHandle.kill(), 180000)
  let exit
  try {
    [exit] = await once(processHandle, 'close')
  } finally {
    clearTimeout(timer)
  }
  const markerFiles = await countMarkerFiles(cliHome, marker)
  console.log(json({ ...proof, modelRoutes: [...routes], exit, markerFiles, pass: exit === 0 && nextStep === 6 && output.includes(success) && !failure }))
  assert(!failure, failure)
  assert(exit === 0 && nextStep === 6 && output.includes(success), 'Native client did not finish the synthetic MCP flow.')
} finally {
  server.closeAllConnections()
  server.close()
  await rm(cliHome, { recursive: true, maxRetries: 4, retryDelay: 250 })
}

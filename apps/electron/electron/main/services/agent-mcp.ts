const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26']

const recordingId = { type: 'string', minLength: 1, maxLength: 200 }
const object = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object', properties, required, additionalProperties: false,
})

const tools = [
  {
    name: 'search_recordings',
    description: 'Find eligible HiDock recordings by filename or meeting title. Omit query to list the newest recordings.',
    inputSchema: object({ query: { type: 'string', maxLength: 200 }, limit: { type: 'integer', minimum: 1, maximum: 50 } }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'read_transcript',
    description: 'Read a HiDock transcript with speaker labels and times in seconds. Large results require paging by part (text or segments). Pass the returned nextCursor with the same recordingId and part until it is null.',
    inputSchema: object({
      recordingId,
      part: { type: 'string', enum: ['text', 'segments'] },
      cursor: { type: 'string', minLength: 1, maxLength: 100 },
    }, ['recordingId']),
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'request_transcription',
    description: 'Queue the configured HiDock transcription pipeline for a recording ID or an audio basename staged in agent-audio. Reuse the request ID on retry.',
    inputSchema: {
      ...object({ recordingId, filename: { type: 'string', minLength: 1, maxLength: 200 }, requestId: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,100}$' } }),
      oneOf: [{ required: ['recordingId'] }, { required: ['filename'] }],
    },
    annotations: { destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'get_transcription_status',
    description: 'Check durable HiDock queue status. Use read_transcript when a readable result is available.',
    inputSchema: object({ recordingId }, ['recordingId']),
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
]

export interface AgentTranscriptionTools {
  search_recordings(args: Record<string, unknown>): Record<string, unknown>
  read_transcript(args: Record<string, unknown>): Record<string, unknown>
  request_transcription(args: Record<string, unknown>): Record<string, unknown>
  get_transcription_status(args: Record<string, unknown>): Record<string, unknown>
}

/** Only fixed, user-facing messages are eligible for return through MCP. */
export class AgentToolError extends Error {}

export function supportsAgentMcpVersion(version: string): boolean {
  return PROTOCOL_VERSIONS.includes(version)
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

export function runAgentMcp(message: Record<string, unknown>, handlers: AgentTranscriptionTools): Record<string, unknown> | undefined {
  const { id, method } = message
  const validId = typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id))
  const error = (code: number, text: string) => ({ jsonrpc: '2.0', id: validId ? id : null, error: { code, message: text } })
  const respond = (result: unknown) => ({ jsonrpc: '2.0', id, result })
  if (message.jsonrpc !== '2.0' || typeof method !== 'string' || (id !== undefined && !validId)) return error(-32600, 'Invalid Request')
  // JSON-RPC notifications never have a response or execute tool calls.
  if (!validId) return undefined

  const params = asObject(message.params)
  if (message.params !== undefined && !params) return error(-32602, 'Invalid params')
  if (method === 'initialize') {
    if (typeof params?.protocolVersion !== 'string') return error(-32602, 'protocolVersion is required')
    return respond({
      protocolVersion: supportsAgentMcpVersion(params.protocolVersion) ? params.protocolVersion : PROTOCOL_VERSIONS[0],
      capabilities: { tools: {} },
      serverInfo: { name: 'hidock-transcriptions', version: '1.0.0' },
    })
  }
  if (method === 'ping') return respond({})
  if (method === 'tools/list') return respond({ tools })
  if (method !== 'tools/call') return error(-32601, 'Method not found')

  const name = params?.name
  const args = params?.arguments === undefined ? {} : asObject(params.arguments)
  if (typeof name !== 'string' || !tools.some(tool => tool.name === name) || !args) return error(-32602, 'Invalid tool name or arguments')

  try {
    const structuredContent = handlers[name as keyof AgentTranscriptionTools](args)
    return respond({ content: [{ type: 'text', text: JSON.stringify(structuredContent) }], structuredContent })
  } catch (cause) {
    const message = cause instanceof AgentToolError ? cause.message : 'HiDock could not complete the request. Check the operation in HiDock and retry.'
    return respond({ content: [{ type: 'text', text: message }], isError: true })
  }
}

// @vitest-environment node
import { beforeAll, afterAll, beforeEach, expect, it, vi } from 'vitest'
import { createServer, type Server } from 'https'
import { execFileSync } from 'child_process'
import { mkdtempSync, readFileSync, rmSync } from 'fs'
import { join, resolve } from 'path'
import { tmpdir } from 'os'
import { GENERATION_PROFILE_MODELS, preferredGenerationBinding, type GenerationProfile, type GenerationTaskSelections }
  from '../../../../../src/shared/generation-profiles'
import type { ProcessingTaskSelections } from '../../../../../src/shared/processing-task-settings'
const state = vi.hoisted(() => ({ config: { processingTasks: {} as ProcessingTaskSelections, generationProfiles: {} as GenerationTaskSelections, transcription: { modelHostUrl: '', modelHostToken: 'test-only', modelHostCertificatePem: '' }, brains: { enabled: { 'model-host-generate': true }, modelHostGeneration: { modelVersion: 'fixture-version' } } } }))
vi.mock('../../config', () => ({ getConfig: () => state.config }))
import { ModelHostGenerateBrain, readAvailableGenerationProfiles, readRemoteGenerationCapability } from '../model-host-generate-brain'
import { resolveGenerationTaskSelection } from '../../generation-task-route'
import { createHarnessUsageCollector } from '../harness-usage'
import { MANAGED_CHAT_RESERVE, managedMeetingMessageBytes, planManagedMeeting } from '../../managed-meeting-context'
import type { BrainMessage } from '../types'

interface FixtureGenerationRequest {
  profile?: GenerationProfile
  expectedModelVersion: string
  messages: BrainMessage[]
  maxOutputTokens: number
}

const defaultLimits = { maxContextTokens: 8192, maxOutputTokens: 2048 }
const namedProfiles = {
  speed: { ready: true, model: GENERATION_PROFILE_MODELS.speed, modelVersion: 'fixture-speed-version', ...defaultLimits },
  precision: { ready: true, model: GENERATION_PROFILE_MODELS.precision, modelVersion: 'fixture-precision-version', ...defaultLimits }
}
let mismatchedResult: 'profile' | 'model' | 'modelVersion' | undefined
let fixtureLimits: typeof defaultLimits
let busyChecks = 0
let longInput: boolean
let failOnGeneration: number | undefined
let received: Array<{ body: string; input: FixtureGenerationRequest }>
let server: Server, directory: string, requests: string[], version: string, status: number, unknownUsage: boolean, exclude: boolean
let ready: boolean, invalidJson: boolean, mutate: boolean
let errorResponse: string | undefined
const brain = new ModelHostGenerateBrain()
const messages = [{role: 'user' as const, content: 'Synthetic fixture'}]
beforeAll(async () => {
 directory=mkdtempSync(join(tmpdir(),'hidock-generation-tls-'))
 execFileSync('python',[resolve('../model-host/src/provision_tls.py'),directory],{windowsHide:true})
 const cert=readFileSync(join(directory,'host-certificate.pem'),'utf8'); state.config.transcription.modelHostCertificatePem=cert
 server=createServer({cert,key:readFileSync(join(directory,'host-private-key.pem'))},async(req,res)=>{
  expect(req.headers.authorization).toBe('Bearer test-only');requests.push(req.method+' '+req.url);res.setHeader('content-type','application/json')
   if(req.url==='/health'){exclude=true;res.end(JSON.stringify({state:busyChecks > 0 ? (busyChecks--, 'busy') : 'ready',textGeneration:{ready,model:'fixture-model',modelVersion:version,...fixtureLimits}, generationProfiles: namedProfiles}));return}
   const chunks: Buffer[] = []
   for await (const chunk of req) chunks.push(chunk)
   const body = Buffer.concat(chunks).toString('utf8')
   const input = JSON.parse(body) as FixtureGenerationRequest
   received.push({ body, input })
   const chosen = input.profile ? namedProfiles[input.profile] : { model: 'fixture-model', modelVersion: version }
   expect(input.expectedModelVersion).toBe(input.profile ? chosen.modelVersion : 'fixture-version')
   if (!longInput) expect(input.messages).toEqual(messages)
  if(mutate)state.config.brains.modelHostGeneration.modelVersion='changed'
   res.statusCode=received.length === failOnGeneration ? 503 : status;res.end(errorResponse ?? JSON.stringify({text:invalidJson?'not json':'{"answer":"fixture"}',profile:mismatchedResult==='profile'?'invalid':input.profile,model:mismatchedResult==='model'?'invalid':chosen.model,modelVersion:mismatchedResult==='modelVersion'?'invalid':chosen.modelVersion,inputTokens:unknownUsage?null:12,outputTokens:unknownUsage?null:6,device:'cpu'}))
  });await new Promise<void>(r=>server.listen(0,'localhost',r));state.config.transcription.modelHostUrl=`https://localhost:${(server.address() as {port:number}).port}`
})
afterAll(async()=>{server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));rmSync(directory,{recursive:true,force:true})})
beforeEach(()=>{requests=[];version='fixture-version';status=200;unknownUsage=false;exclude=false;ready=true;invalidJson=false;mutate=false;state.config.brains.enabled['model-host-generate']=true;state.config.brains.modelHostGeneration.modelVersion='fixture-version'})
beforeEach(() => {
  fixtureLimits = defaultLimits
  mismatchedResult = undefined
  state.config.generationProfiles = {}
  state.config.processingTasks = {}
  busyChecks = 0
  longInput = false
  failOnGeneration = undefined
  errorResponse = undefined
  received = []
})
it('stops before upload or waits for admission without repeating generation', async () => {
  const { model, modelVersion } = namedProfiles.speed
  const binding = { profile: 'speed' as const, model, modelVersion }
  state.config.generationProfiles.summary = binding
  const generationSelection = { task: 'summary' as const, binding }
  state.config.processingTasks.summary = { whenBusy: 'stop' }
  busyChecks = 1
  await expect(brain.generate(messages, { generationSelection })).rejects.toThrow(/busy or paused/)
  expect(received).toHaveLength(0)
  state.config.processingTasks.summary = { whenBusy: 'wait' }
  busyChecks = 1
  await brain.generate(messages, { generationSelection })
  expect(received).toHaveLength(1)
})
it.each(['speed', 'precision'] as const)('pins and verifies the %s task profile without the legacy binding', async profile => {
  const { model, modelVersion } = namedProfiles[profile]
  const binding = { profile, model, modelVersion }
  state.config.generationProfiles.summary = binding
  state.config.brains.enabled['model-host-generate'] = false
  expect((await readAvailableGenerationProfiles())[profile]).toEqual(binding)

  expect(await brain.generate(messages, { generationSelection: { task: 'summary', binding } }))
    .toBe('{"answer":"fixture"}')
  expect(received[0].input).toMatchObject({ profile, expectedModelVersion: modelVersion })
})

it('skips a higher-ranked profile when its verified context cannot satisfy the task', () => {
  const speed = { ...namedProfiles.speed, profile: 'speed' as const, maxContextTokens: 4096 }
  const precision = { ...namedProfiles.precision, profile: 'precision' as const }
  expect(preferredGenerationBinding('summary', 'latency', { speed, precision }, { contextTokens: 8192 }))
    .toMatchObject({ profile: 'precision', modelVersion: precision.modelVersion })
  expect(preferredGenerationBinding('summary', 'accuracy', { speed }, { contextTokens: 8192 })).toBeUndefined()
})

it.each([
  ['summary', 'summary', 'balanced', 'speed'],
  ['graphExtract', 'graph', 'balanced', 'precision'],
  ['actionable', 'actions', 'accuracy', 'precision'],
  ['timeline', 'timeline', 'memory', 'speed'],
  ['summary', 'summary', 'latency', 'speed'],
] as const)('dispatches %s with %s settings and %s preference to %s', async (task, settingsTask, preference, profile) => {
  Object.assign(state.config.processingTasks, { [settingsTask]: { execution: 'remote', preference, outputTokens: 512 } })
  const selection = await resolveGenerationTaskSelection(task)
  expect(selection).toMatchObject({ task, preference, binding: { profile, modelVersion: namedProfiles[profile].modelVersion } })
  expect(state.config.generationProfiles[task]).toBeUndefined()
  await brain.generate(messages, { generationSelection: selection })
  expect(received[0].input).toMatchObject({ profile, maxOutputTokens: 512, expectedModelVersion: namedProfiles[profile].modelVersion })
})

it('does not discover a remote model merely because a local or cloud task has a preference', async () => {
  state.config.processingTasks.timeline = { preference: 'accuracy' }
  expect(await resolveGenerationTaskSelection('timeline')).toBeUndefined()
  state.config.processingTasks.timeline = { ...state.config.processingTasks.timeline, execution: 'local' }
  await expect(resolveGenerationTaskSelection('timeline')).rejects.toThrow('requires local')
  expect(requests).toEqual([])
})

it('does not route to a different provider when a task preference points to a disabled inherited Model Host', async () => {
  Object.assign(state.config.brains, { taskRouting: { summary: 'model-host-generate' } })
  state.config.brains.enabled['model-host-generate'] = false
  state.config.processingTasks.summary = { preference: 'accuracy' }
  try {
    await expect(resolveGenerationTaskSelection('summary')).rejects.toThrow('route is disabled')
    expect(requests).toEqual([])
  } finally {
    Reflect.deleteProperty(state.config.brains, 'taskRouting')
  }
})

it('keeps an explicit compatible pin above the preference and blocks it when local was selected', async () => {
  const binding = { profile: 'precision' as const, model: namedProfiles.precision.model,
    modelVersion: namedProfiles.precision.modelVersion }
  state.config.processingTasks.summary = { execution: 'remote', preference: 'latency' }
  state.config.generationProfiles.summary = binding
  expect(await resolveGenerationTaskSelection('summary')).toEqual({ task: 'summary', binding })
  state.config.processingTasks.summary = { ...state.config.processingTasks.summary, execution: 'local' }
  await expect(brain.generate(messages, { generationSelection: { task: 'summary', binding } }))
    .rejects.toThrow('Enable and bind')
  expect(requests).toEqual([])
})

it('waits when no verified profile can satisfy the task and refuses a stale selected host before upload', async () => {
  state.config.processingTasks.summary = { execution: 'remote', preference: 'accuracy', contextTokens: 16384 }
  await expect(resolveGenerationTaskSelection('summary')).rejects.toThrow('No verified model')
  state.config.processingTasks.summary = { ...state.config.processingTasks.summary, contextTokens: 8192 }
  const selection = await resolveGenerationTaskSelection('summary')
  const token = state.config.transcription.modelHostToken
  state.config.transcription.modelHostToken = 'different-fixture'
  try {
    await expect(brain.generate(messages, { generationSelection: selection })).rejects.toThrow('Enable and bind')
    expect(received).toEqual([])
  } finally {
    state.config.transcription.modelHostToken = token
  }
})

it('applies the selected task output and response variation to the pinned model request', async () => {
  const { model, modelVersion } = namedProfiles.speed
  const binding = { profile: 'speed' as const, model, modelVersion }
  state.config.generationProfiles.summary = binding
  state.config.processingTasks.summary = { outputTokens: 512, variation: 'deterministic' }

  await brain.generate(messages, { generationSelection: { task: 'summary', binding } })
  expect(received[0].input).toMatchObject({ maxOutputTokens: 512, temperature: 0 })
})

it('refuses an output limit above the validated capability before uploading text', async () => {
  const { model, modelVersion } = namedProfiles.speed
  const binding = { profile: 'speed' as const, model, modelVersion }
  state.config.generationProfiles.summary = binding
  state.config.processingTasks.summary = { outputTokens: 4096 }

  await expect(brain.generate(messages, { generationSelection: { task: 'summary', binding } }))
    .rejects.toThrow('options exceed validated limits')
  expect(requests).toEqual(['GET /health'])
  expect(received).toEqual([])
})

it.each(['profile', 'model', 'modelVersion'] as const)('rejects a response with a different %s', async field => {
  const binding = { profile: 'speed' as const, model: namedProfiles.speed.model, modelVersion: namedProfiles.speed.modelVersion }
  state.config.generationProfiles.summary = binding
  mismatchedResult = field

  await expect(brain.generate(messages, { generationSelection: { task: 'summary', binding } }))
    .rejects.toThrow('response failed validation')
  expect(requests).toEqual(['GET /health', 'POST /v1/generate'])
})

it('keeps stale named selections from uploading source text', async () => {
  const binding = { profile: 'speed' as const, model: namedProfiles.speed.model, modelVersion: 'previous-version' }
  state.config.generationProfiles.summary = binding

  await expect(brain.generate(messages, { generationSelection: { task: 'summary', binding } }))
    .rejects.toThrow('refused before text upload')
  expect(requests).toEqual(['GET /health'])
})

it('uses authenticated pinned TLS and records measured usage',async()=>{const c=createHarnessUsageCollector();expect(await c.run(()=>brain.chat(messages,{json:true}))).toBe('{"answer":"fixture"}');expect(c.total()).toMatchObject({inputTokens:12,outputTokens:6,calls:1});expect(requests).toEqual(['GET /health','POST /v1/generate'])})
it('keeps missing usage unknown',async()=>{unknownUsage=true;const c=createHarnessUsageCollector();await c.run(()=>brain.generate(messages));expect(c.total()).toBeNull()})
it('refuses unavailable capability before upload',async()=>{ready=false;await expect(brain.generate(messages)).rejects.toThrow('not ready');expect(requests).toEqual(['GET /health'])})
it('refuses changed model before upload',async()=>{version='changed';await expect(brain.generate(messages)).rejects.toThrow('before text upload');expect(requests).toEqual(['GET /health'])})
it('requires explicit enablement',async()=>{state.config.brains.enabled['model-host-generate']=false;await expect(brain.generate(messages)).rejects.toThrow('Enable and bind');expect(requests).toEqual([])})
it('bounds input before network',async()=>{await expect(brain.generate([{role:'user',content:'x'.repeat(65537)}])).rejects.toThrow('bounded input');expect(requests).toEqual([])})
it('bounds output before upload',async()=>{await expect(brain.generate(messages,{maxTokens:2049})).rejects.toThrow('validated limits');expect(requests).toEqual(['GET /health'])})
it('rechecks eligibility after metadata',async()=>{expect(await brain.generate(messages,{shouldGenerate:()=>!exclude})).toBeNull();expect(requests).toEqual(['GET /health'])})
it('never retries failed HTTP requests',async()=>{status=503;await expect(brain.generate(messages)).rejects.toThrow('503');expect(requests).toEqual(['GET /health','POST /v1/generate'])})
it('rejects invalid JSON for structured callers',async()=>{invalidJson=true;await expect(brain.generate(messages,{json:true})).rejects.toThrow('invalid JSON')})
it('discards response after model binding changes',async()=>{mutate=true;await expect(brain.generate(messages)).rejects.toThrow('selection changed during inference')})
it('honors caller cancellation before network',async()=>{const c=new AbortController();c.abort();await expect(brain.generate(messages,{signal:c.signal})).rejects.toThrow();expect(requests).toEqual([])})
it('rejects an untrusted TLS certificate before transmitting messages',async()=>{
 const saved=state.config.transcription.modelHostCertificatePem
 state.config.transcription.modelHostCertificatePem=''
 try { await expect(brain.generate(messages)).rejects.toThrow();expect(requests).toEqual([]) }
 finally { state.config.transcription.modelHostCertificatePem=saved }
})

it('sends a stable long-input plan within advertised bounds after an explicit fixture retry', async () => {
  fixtureLimits = { maxContextTokens: 2048, maxOutputTokens: 384 }
  longInput = true
  failOnGeneration = 2
  const beginning = 'Inicio: «primera señal» 🙂'
  const middle = 'Centro: "señal intermedia" 東京'
  const end = 'Final: última señal ✓'
  const padding = '\r\nPrueba sintética con tildes y café 🙂. '.repeat(120)
  const source = [beginning, middle, end].join(padding)
  const promptPrefix = 'Synthetic source: '
  const prompt = (part: string) => promptPrefix + JSON.stringify(part)
  const planFor = (capability: typeof defaultLimits) =>
    planManagedMeeting(source, capability, part => managedMeetingMessageBytes(prompt(part)))
  const send = async (plan: ReturnType<typeof planManagedMeeting>, model: string) => {
    for (const part of plan.parts) {
      const response = await brain.generate([{ role: 'user', content: prompt(part.text) }], {
        model, json: true, temperature: 0, maxTokens: plan.maxOutputTokens
      })
      expect(response).toBe('{"answer":"fixture"}')
    }
  }

  // This integration ends at the generation transport. It does not write any derivatives.
  const firstCapability = await readRemoteGenerationCapability()
  const firstPlan = planFor(firstCapability)
  expect(firstPlan.parts.length).toBeGreaterThan(3)
  await expect(send(firstPlan, firstCapability.model)).rejects.toThrow('503')
  expect(received).toHaveLength(2)

  const firstAttempt = received.splice(0)
  failOnGeneration = undefined
  const retryCapability = await readRemoteGenerationCapability()
  const retryPlan = planFor(retryCapability)
  expect(retryPlan).toEqual(firstPlan)
  await send(retryPlan, retryCapability.model)
  expect(received).toHaveLength(retryPlan.parts.length)
  expect(received.slice(0, firstAttempt.length)).toEqual(firstAttempt)

  let cursor = 0
  const recovered = received.map(({ body, input }, index) => {
    expect(input.messages).toHaveLength(1)
    const serializedMessages = JSON.stringify(input.messages)
    expect(body).toContain(`"messages":${serializedMessages}`)
    expect(input.maxOutputTokens).toBe(retryPlan.maxOutputTokens)
    expect(input.maxOutputTokens).toBeLessThanOrEqual(retryCapability.maxOutputTokens)
    expect(Buffer.byteLength(serializedMessages, 'utf8') + MANAGED_CHAT_RESERVE + input.maxOutputTokens)
      .toBeLessThanOrEqual(retryCapability.maxContextTokens)

    const { content, role } = input.messages[0]
    expect(role).toBe('user')
    expect(content.startsWith(promptPrefix)).toBe(true)
    const text = JSON.parse(content.slice(promptPrefix.length)) as string
    const part = retryPlan.parts[index]
    expect(part.start).toBe(cursor)
    expect(text).toBe(source.slice(part.start, part.end))
    cursor = part.end
    return text
  }).join('')
  expect(cursor).toBe(source.length)
  expect(recovered).toBe(source)
  expect(recovered.startsWith(beginning)).toBe(true)
  expect(recovered.slice(padding.length + beginning.length, padding.length + beginning.length + middle.length)).toBe(middle)
  expect(recovered.endsWith(end)).toBe(true)
})

it('preserves an authenticated allowlisted generation phase without leaking response details', async () => {
  status = 502
  errorResponse = JSON.stringify({
    error: 'Bearer synthetic-secret', output: 'private-model-output',
    failure: { phase: 'output', code: 'truncated-json', raw: 'private-diagnostic' },
  })
  await expect(brain.generate(messages)).rejects.toMatchObject({
    reason: 'host output/truncated-json',
    message: 'Managed generation failed (502, host output/truncated-json); no fallback',
  })
  expect(requests).toEqual(['GET /health', 'POST /v1/generate'])
})

it.each([
  { phase: 'context', code: 'truncated-json' },
  { phase: 'output', code: 'constructor' },
  { phase: 'output', code: 'secret-value' },
  { phase: 'output', code: 'truncated-json', raw: 'x'.repeat(4096) },
])('handles an unrecognized or oversized failure as ordinary HTTP 502', async failure => {
  status = 502
  errorResponse = JSON.stringify({ error: 'no raw host content', failure })
  await expect(brain.generate(messages)).rejects.toMatchObject({
    reason: 'host HTTP 502 (no failure detail)',
    message: 'Managed generation failed (502); no fallback',
  })
  expect(requests).toEqual(['GET /health', 'POST /v1/generate'])
})

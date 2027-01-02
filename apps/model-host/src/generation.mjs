import { spawn, execFile } from 'node:child_process'
import { createServer } from 'node:net'
import { join, dirname, isAbsolute } from 'node:path'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { cpus, freemem, totalmem } from 'node:os'
import { readFile, stat, readdir } from 'node:fs/promises'
import { benchmarkGenerationProfile, GENERATION_PROFILE_IDS } from './generation-catalog.mjs'
import { hasNativeCudaProcess } from './realtime-native-runtime.mjs'
import { fingerprintMatchesAsync, sourceDigest } from './source-fingerprint.mjs'
const FAILURE_PHASE = Object.freeze({
  'runtime-unavailable': 'preflight',
  'insufficient-resources': 'preflight',
  'runtime-start-failed': 'startup',
  'cuda-attribution-unavailable': 'startup',
  'cuda-offload-incomplete': 'startup',
  'native-model-mismatch': 'inference',
  'context-check-failed': 'context',
  'context-limit-exceeded': 'context',
  'native-request-failed': 'inference',
  'runtime-timeout': 'runtime',
  'invalid-result': 'output',
  'invalid-json': 'output',
  'truncated-json': 'output',
  'runtime-cleanup-failed': 'teardown',
})

class GenerationFailure extends Error {
  constructor(code) {
    super(`Managed generation failed (${code})`)
    this.code = code
  }
}

export function describeGenerationFailure(error) {
  if (!(error instanceof GenerationFailure) || !Object.hasOwn(FAILURE_PHASE, error.code)) {
    return { phase: 'unknown', code: 'unknown' }
  }
  return { phase: FAILURE_PHASE[error.code], code: error.code }
}

export function validateNativeGenerationResult(data, maxOutputTokens, jsonMode) {
  const choice = data?.choices?.[0]
  const text = choice?.message?.content
  const usage = data?.usage
  if (typeof text !== 'string' || !text.trim() ||
      !Number.isInteger(usage?.prompt_tokens) || usage.prompt_tokens < 0 ||
      !Number.isInteger(usage?.completion_tokens) || usage.completion_tokens < 0 ||
      usage.completion_tokens > maxOutputTokens) throw new GenerationFailure('invalid-result')
  if (jsonMode) {
    try {
      JSON.parse(text)
    } catch {
      throw new GenerationFailure(choice.finish_reason === 'length' ? 'truncated-json' : 'invalid-json')
    }
  }
  return { text, inputTokens: usage.prompt_tokens, outputTokens: usage.completion_tokens }
}

export const GENERATION_MODEL = 'Qwen/Qwen3-8B-GGUF'
export const GENERATION_VERSION = '7c41481f57cb95916b40956ab2f0b139b296d974:Q4_K_M:llama-b11560'
export const GENERATION_SHA = 'd98cdcbd03e17ce47681435b5150e34c1417f50b5c0019dd560e4882c5745785'
const LEGACY_GENERATION = { model: GENERATION_MODEL, modelVersion: GENERATION_VERSION }
const GENERATION_LIMITS = { maxContextTokens: 8192, maxOutputTokens: 2048 }

export function generationIdentity(profile) {
  return profile === undefined ? LEGACY_GENERATION : benchmarkGenerationProfile(profile)
}

export function generationPaths(root, profile, benchmarkRoot) {
  if (profile === undefined) {
    return { model: join(root, 'models', 'qwen3-8b-gguf', 'Qwen3-8B-Q4_K_M.gguf'),
      exe: join(root, 'runtime', 'generation', 'llama-server.exe'), proof: join(root, 'generation-ready.json') }
  }
  const spec = benchmarkGenerationProfile(profile)
  if (!spec || typeof benchmarkRoot !== 'string' || !isAbsolute(benchmarkRoot)) {
    throw Error('A local generation benchmark root is required')
  }
  const modelFiles = spec.files.map(([name]) => join(benchmarkRoot, 'overnight', spec.directory, name))
  return { model: modelFiles[0], modelFiles, exe: join(benchmarkRoot, 'runtime', 'llama-server.exe'),
    proof: join(root, 'generation-' + profile + '-ready.json') }
}
export function validateGenerationRequest(r) {
  if (!r || r.expectedModelVersion !== generationIdentity(r.profile)?.modelVersion || !r.expectedModelVersion) throw Error('Generation model version mismatch')
  if (!Array.isArray(r.messages) || !r.messages.length || r.messages.length > 64 ||
      r.messages.some(m => !m || !['system','user','assistant'].includes(m.role) || typeof m.content !== 'string') ||
      r.messages.reduce((n,m)=>n+Buffer.byteLength(m.content),0)>64000) throw Error('Invalid or oversized generation messages')
  const max = r.maxOutputTokens ?? 1024
  const temperature = r.temperature ?? .7
  if (!Number.isInteger(max) || max<1 || max>2048 || !Number.isFinite(temperature) || temperature<0 || temperature>2 ||
      (r.jsonMode !== undefined && typeof r.jsonMode !== 'boolean')) throw Error('Invalid generation limits')
  return { messages:r.messages, max_tokens:max, temperature, stream:false, top_p:.8, top_k:20,
    min_p:0, presence_penalty:1.5,
    ...(generationIdentity(r.profile).lowReasoning ? {} : { chat_template_kwargs: { enable_thinking: false } }),
    ...(r.jsonMode ? {response_format:{type:'json_object'}} : {}) }
}
/** The model and runtime binaries by size and time, the host's own scripts by content:
 * an update rewrites the scripts, so their time changes even when the code does not. */
export async function generationFingerprint(root, form = 'lf', profile, benchmarkRoot) {
  const paths = generationPaths(root, profile, benchmarkRoot)
  const runtime = dirname(paths.exe)
  const runtimeBinaries = (await readdir(runtime)).filter(name => /\.(dll|exe)$/i.test(name)).sort()
  if (!runtimeBinaries.includes('llama-server.exe')) throw Error('Prepared runtime missing')
  const files = [...(paths.modelFiles ?? [paths.model]), ...runtimeBinaries.map(name => join(runtime, name))]
  const binaries = await Promise.all(files.map(async file => {
    const info = await stat(file)
    if (!info.isFile()) throw Error('Prepared artifact must be a file')
    return profile === undefined ? [file, info.size, info.mtimeMs] : [file, info.size, info.mtimeMs, info.ctimeMs]
  }))
  const source = dirname(fileURLToPath(import.meta.url))
  const scripts = ['generation_supervisor.py', 'generation.mjs']
  if (profile !== undefined) scripts.push('generation-catalog.mjs', 'validate-generation.mjs')
  return JSON.stringify([...binaries, ...scripts.map(name => [name, sourceDigest(join(source, name), form)])])
}

export async function generationReadiness(root, profile, benchmarkRoot) {
  const identity = generationIdentity(profile)
  if (!identity) return null
  const { model, modelVersion } = identity
  const base = { ready: false, model, modelVersion, ...GENERATION_LIMITS }
  try {
    const proof = JSON.parse(await readFile(generationPaths(root, profile, benchmarkRoot).proof, 'utf8'))
    if (proof.modelVersion !== modelVersion || proof.device !== 'cuda' || proof.cleanShutdown !== true) return base
    if (profile !== undefined &&
        (proof.profile !== profile || proof.model !== model || proof.cudaLayers !== identity.cudaLayers)) return base
    return { ...base, ready: await fingerprintMatchesAsync(proof.fingerprint,
      form => generationFingerprint(root, form, profile, benchmarkRoot)) }
  } catch {
    return base
  }
}

export async function generationProfileCapabilities(root, benchmarkRoot) {
  return Object.fromEntries(await Promise.all(GENERATION_PROFILE_IDS.map(async profile =>
    [profile, await generationReadiness(root, profile, benchmarkRoot)])))
}
export async function generationJsonFetch(url, options, signal) {
  const response=await fetch(url,{...options,signal})
  const reader=response.body.getReader(); let bytes=0;const chunks=[]
  while(true){const {value,done}=await reader.read();if(done)break;bytes+=value.length;if(bytes>1048576){await reader.cancel();throw Error('Generation response exceeds limit')}chunks.push(Buffer.from(value))}
  if(!response.ok)throw Error(`Native generation HTTP ${response.status}`)
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}
/** Caller owns shared heavy lane. No resident model survives this request. */
export async function runGeneration(request,{root,pythonPath,workerPath,signal,cpuPercent=50,validation=false,benchmarkRoot}) {
  const body=validateGenerationRequest(request)
  const { profile } = request
  const identity = generationIdentity(profile)
  const { model, modelVersion, cudaLayers } = identity
  if(!validation && !(await generationReadiness(root, profile, benchmarkRoot)).ready)throw new GenerationFailure('runtime-unavailable')
  if(process.platform!=='win32')throw new GenerationFailure('runtime-unavailable')
  const memoryMb=Math.floor(Math.min(16384,totalmem()/1048576*.25,freemem()/1048576*.5))
  if(memoryMb<8192)throw new GenerationFailure('insufficient-resources')
  const controller=new AbortController(), abort=()=>controller.abort();signal?.addEventListener('abort',abort,{once:true})
  if(signal?.aborted)controller.abort()
  const timer=setTimeout(abort,120000), p=generationPaths(root, profile, benchmarkRoot)
  const nativeAlias = profile === undefined ? undefined : randomUUID()
  let child, exited=false, stop=false, buffer='', diag={}, result, done
  let failureCode = 'runtime-start-failed'
  try {
    const probe=createServer();await new Promise((r,j)=>{probe.once('error',j);probe.listen(0,'127.0.0.1',r)})
    const port=probe.address().port;await new Promise(r=>probe.close(r));controller.signal.throwIfAborted()
    child=spawn(pythonPath,['-S',join(dirname(fileURLToPath(import.meta.url)),'generation_supervisor.py'),'--policy',join(dirname(workerPath),'resource_policy.py'),'--exe',p.exe,'--model',p.model,'--port',String(port),
      ...(nativeAlias ? ['--benchmark-alias', nativeAlias, '--gpu-layers-expected', String(cudaLayers)] : []),
      ...(identity.lowReasoning ? ['--low-reasoning'] : [])],{windowsHide:true,stdio:['pipe','pipe','pipe'],env:{...process.env,PYTHONUTF8:'1',PYTHONIOENCODING:'utf-8',HIDOCK_WORKER_MEMORY_MB:String(memoryMb),HIDOCK_DIARIZATION_THREADS:String(Math.max(1,Math.floor(cpus().length*Math.max(1,Math.min(100,Number.isFinite(cpuPercent)?cpuPercent:50))/100))),HIDOCK_WORKER_PRIORITY:'below-normal'}})
    done=new Promise(resolve=>{child.once('close',code=>{exited=true;diag.childExitCode=code;resolve()});child.once('error',e=>{diag.spawnError=e.message;resolve()})})
    child.stdin.on('error',()=>{});child.stderr.on('data',()=>{})
    child.stdout.on('data',chunk=>{buffer+=chunk.toString('utf8');if(buffer.length>16000){diag.protocolError=true;controller.abort();return}let i;while((i=buffer.indexOf('\n'))>=0){try{Object.assign(diag,JSON.parse(buffer.slice(0,i)))}catch{diag.protocolError=true;controller.abort()}buffer=buffer.slice(i+1)}})
    controller.signal.addEventListener('abort',()=>child.stdin.end(),{once:true})
    const base=`http://127.0.0.1:${port}`
    for(;;){controller.signal.throwIfAborted();if(exited||diag.spawnError)throw Error('Generation runtime exited during load');try{await generationJsonFetch(base+'/health',{},AbortSignal.any([controller.signal,AbortSignal.timeout(1000)]));break}catch(e){controller.signal.throwIfAborted();await new Promise(r=>setTimeout(r,150))}}
    const csv=await new Promise(resolve=>execFile('nvidia-smi',['--query-compute-apps=pid,used_gpu_memory','--format=csv,noheader'],{windowsHide:true,timeout:2000,maxBuffer:65536},(e,out)=>resolve(e?'':out)))
    if(!hasNativeCudaProcess(csv,diag.nativePid))throw new GenerationFailure('cuda-attribution-unavailable')
    if (nativeAlias && diag.cudaLayers !== cudaLayers) throw new GenerationFailure('cuda-offload-incomplete')
    failureCode = 'context-check-failed'
    // Actual tokenizer count includes chat template. Never truncate silently.
    const templated=await generationJsonFetch(base+'/apply-template',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({messages:body.messages,chat_template_kwargs:body.chat_template_kwargs})},controller.signal)
    if(typeof templated.prompt!=='string')throw new GenerationFailure('context-check-failed')
    const tokens=await generationJsonFetch(base+'/tokenize',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({content:templated.prompt,add_special:true})},controller.signal)
    if(!Array.isArray(tokens.tokens))throw new GenerationFailure('context-check-failed')
    if(tokens.tokens.length + body.max_tokens > GENERATION_LIMITS.maxContextTokens)throw new GenerationFailure('context-limit-exceeded')
    failureCode = 'native-request-failed'
    const data=await generationJsonFetch(base+'/v1/chat/completions',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(nativeAlias ? { ...body, model: nativeAlias } : body)},controller.signal)
    if (nativeAlias && data.model !== nativeAlias) throw new GenerationFailure('native-model-mismatch')
    result = { ...validateNativeGenerationResult(data, body.max_tokens, request.jsonMode),
      model, modelVersion, device: 'cuda', ...(nativeAlias ? { profile, cudaLayers } : {}) }
  } catch (error) {
    if (signal?.aborted || error instanceof GenerationFailure) throw error
    throw new GenerationFailure(controller.signal.aborted ? 'runtime-timeout' : failureCode)
  } finally {
    stop=true;clearTimeout(timer);signal?.removeEventListener('abort',abort)
    if(child){child.stdin.end();const kill=setTimeout(()=>{diag.forcedTermination=true;child.kill()},2000);await done;clearTimeout(kill)}
  }
  if(!stop||diag.forcedTermination||diag.spawnError||diag.protocolError||diag.childExitCode!==0||diag.nativeTerminatedOnStop!==true)throw new GenerationFailure('runtime-cleanup-failed')
  return {...result,resourcePolicy:diag.resourcePolicy,cleanShutdown:true}
}

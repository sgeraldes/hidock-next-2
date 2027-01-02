import { resolveAudioRoute } from '../services/audio-execution-route'
import { REMOTE_ASR_MODELS } from '../../../src/shared/asr-models'
/**
 * IPC for the HiDock Model Host, the machine with the GPU.
 *
 * HiDock is in charge and the gamestation has no settings of its own (Sebastián,
 * 4-oct-2026). So pairing here also hands the host what it needs: this computer's
 * Hugging Face token (the host runs the voice model once with it) and when to step
 * aside. Check sends the token again to a host still waiting for it. Diarization
 * itself never comes through here; it is decided inside speaker-linking, where the
 * fall back to the local worker lives.
 */

import { dialog, ipcMain } from 'electron'
import { z } from 'zod'
import {
  checkModelHost,
  pairWithModelHost, revokeOwnPairing,
  resetModelHostHealthCache,
  sendHfTokenToModelHost,
  manageModelHost,
  setModelHostStepAside,
  getModelHostDiagnostics,
  repairModelHostRuntime,
  sendModelHostUpdate,
  prepareModelHostAsr,
  prepareModelHostRole,
  decideOnModelHost,
  ModelHostDecisionError,
  type ModelHostDecisionRequest,
  type ModelHostSettings,
} from '../services/model-host-client'
import { getConfig, replaceConfigSection, saveConfig } from '../services/config'
import { ModelHostGenerateBrain, readAvailableGenerationProfiles, readVerifiedGenerationProfiles } from '../services/brains/model-host-generate-brain'
import { generationTaskIntent } from '../services/generation-task-policy'
import { resolveGenerationTaskSelection } from '../services/generation-task-route'
import {
  GENERATION_PROFILES, GENERATION_TASKS, preferredGenerationBinding, sameGenerationBinding,
  type GenerationBinding, type GenerationProfilesState, type GenerationTask
} from '../../../src/shared/generation-profiles'
import { resolveSpeakerEngine } from '../services/speaker-engines'
import type {
  ModelHostStatus,
} from '../../../src/shared/model-host-status'

const AddressSchema = z.object({
  url: z.string().trim().min(1).max(2048),
})

const PairSchema = AddressSchema.extend({
  // Eight digits from the host's tray icon, or nothing while its automatic
  // pairing is open.
  code: z.string().trim().regex(/^(\d{4,12})?$/),
})

const StepAsideSchema = z.object({ value: z.enum(['any-use', 'games', 'never']) })

// Jev's body with the host's two models; the host checks each question's shape itself.
const DecisionSchema = z.object({
  model: z.enum(['clef', 'clef-flash']),
  state: z.union([z.string(), z.record(z.string(), z.unknown()), z.array(z.unknown())]),
  questions: z.record(z.string(), z.object({ type: z.enum(['noul', 'choice', 'score']) }).passthrough()).refine(
    (questions) => Object.keys(questions).length > 0,
    'at least one question is required'
  ),
})

let generationProfileWrites = Promise.resolve()

export function registerModelHostHandlers(): void {
  ipcMain.handle('model-host:generation-profiles', async (): Promise<GenerationProfilesState> => {
    const target = getConfig().transcription
    const reported = await readVerifiedGenerationProfiles().catch(() => ({}))
    const config = getConfig()
    const current = config.transcription
    const offers: NonNullable<GenerationProfilesState['offers']> = target.modelHostUrl === current.modelHostUrl && target.modelHostToken === current.modelHostToken &&
      target.modelHostCertificatePem === current.modelHostCertificatePem ? reported : {}
    const available = Object.fromEntries(Object.values(offers).map(offer => [
      offer.profile, { profile: offer.profile, model: offer.model, modelVersion: offer.modelVersion },
    ]))
    const preferred: GenerationProfilesState['preferred'] = {}
    const blocked: GenerationProfilesState['blocked'] = {}
    for (const task of Object.keys(GENERATION_TASKS) as GenerationTask[]) {
      const intent = generationTaskIntent(config, task)
      if (intent.kind === 'blocked') blocked[task] = intent.reason
      if (intent.kind === 'preference') {
        preferred[task] = { preference: intent.preference, binding: preferredGenerationBinding(task, intent.preference, offers, intent.limits) }
      }
    }
    return { available, offers, selections: { ...config.generationProfiles }, preferred, blocked }
  })
  ipcMain.handle('model-host:test-generation', async (_event, raw: unknown) => {
    if (typeof raw !== 'string' || !Object.hasOwn(GENERATION_TASKS, raw)) throw new Error('Unknown generation task')
    const task = raw as GenerationTask
    const selection = await resolveGenerationTaskSelection(task)
    if (!selection) throw new Error('Choose a remote model or a remote execution preference first.')
    const { binding } = selection
    const started = Date.now()
    const reply = await new ModelHostGenerateBrain().generate([{ role: 'user', content: 'Reply with OK.' }], {
      generationSelection: selection, maxTokens: 64,
    })
    if (!reply) throw new Error('No response from the paired computer.')
    return { model: binding.model, durationMs: Date.now() - started }
  })
  ipcMain.handle('model-host:set-generation-profile', async (_event, raw: unknown) => {
    const args = z.object({
      task: z.custom<GenerationTask>(value => typeof value === 'string' && Object.hasOwn(GENERATION_TASKS, value)),
      binding: z.object({
        profile: z.enum(['speed', 'precision']), model: z.string(), modelVersion: z.string()
      }).nullable()
    }).parse(raw)
    const save = generationProfileWrites.then(async () => {
      let choice: GenerationBinding | undefined
      if (args.binding) {
        const before = getConfig().transcription
        const available = await readAvailableGenerationProfiles()
        const after = getConfig().transcription
        if (before.modelHostUrl !== after.modelHostUrl || before.modelHostToken !== after.modelHostToken ||
            before.modelHostCertificatePem !== after.modelHostCertificatePem) {
          throw new Error('The paired computer changed. Refresh and select the model again.')
        }
        choice = available[args.binding.profile]
        if (!choice || !sameGenerationBinding(choice, args.binding)) {
          throw new Error(`${GENERATION_PROFILES[args.binding.profile]} changed or is unavailable. Refresh and select it again.`)
        }
      }
      const selections = { ...getConfig().generationProfiles }
      if (choice) selections[args.task] = choice
      else delete selections[args.task]
      await replaceConfigSection('generationProfiles', selections)
    })
    generationProfileWrites = save.catch(() => {})
    await save
    return { success: true }
  })
  ipcMain.handle('model-host:telemetry', async () => {
    const telemetry = await import('../services/pipeline-telemetry')
    telemetry.startPipelineMonitor()
    return telemetry.getPipelineTelemetry()
  })
  ipcMain.handle('model-host:check', async (_event, raw: unknown) => {
    const parsed = AddressSchema.safeParse(raw)
    if (!parsed.success) return { success: false, error: 'Enter the host address.' }
    const config = getConfig().transcription
    // Checking a draft address must not forward the previous computer's pairing token.
    const previousAddress = config.modelHostUrl?.trim().replace(/\/+$/, '')
    const checkedAddress = parsed.data.url.trim().replace(/\/+$/, '')
    const settings = {
      url: parsed.data.url,
      token: checkedAddress === previousAddress ? config.modelHostToken || '' : '',
    }
    let health = await checkModelHost(settings, fetch, { forceRefresh: true })
    if (!health) {
      return { success: false, error: 'No host answered at that address.' }
    }
    const stepAside = config.modelHostStepAside
    if (settings.token && stepAside && health.stepAside && health.stepAside !== stepAside) {
      try {
        await setModelHostStepAside(settings, stepAside)
        health = (await checkModelHost(settings, fetch, { forceRefresh: true })) ?? health
      } catch { /* The saved availability preference can be sent after reconnection. */ }
    }
    return { success: true, health }
  })

  // The host's state in words, for Settings and the voice evidence panel. Uses
  // the same short-lived health answer as the diarization path, so a status
  // line that polls does not add traffic or disagree with what a job would see.
  ipcMain.handle('model-host:status', async () => {
    const config = getConfig().transcription
    const address = config.modelHostUrl?.trim() || ''
    const configured = Boolean(address)
    const health = configured
      ? await checkModelHost({ url: address, token: config.modelHostToken || '' })
      : null
    const status: ModelHostStatus = {
      configured,
      paired: Boolean(config.modelHostToken),
      usedForSpeakers: resolveSpeakerEngine(config) === 'model-host',
      localFallback: config.modelHostLocalFallback === true,
      hasHfToken: Boolean(config.localAsrHfToken),
      address,
      health,
    }
    return { success: true, status }
  })

  ipcMain.handle('model-host:test-audio', async (_event, raw: unknown) => {
    const config = getConfig().transcription
    try {
      const draft = z.object({ provider: z.enum(['gemini', 'local-asr', 'vibevoice', 'remote-worker']).optional() }).parse(raw || {})
      const provider = draft.provider || config.provider
      const route = await resolveAudioRoute({ provider, language: config.language,
        location: provider === 'remote-worker' ? 'remote' : config.transcriptionExecution,
        geminiModel: config.geminiModel, vibevoiceModel: config.vibevoiceModelId,
        remoteAsrModel: config.remoteAsrModel,
        base: config.modelHostUrl, token: config.modelHostToken })
      return { success: true, route }
    } catch (error) { return { success: false, error: error instanceof Error ? error.message : String(error) } }
  })

  ipcMain.handle('model-host:pair', async (_event, raw: unknown) => {
    const parsed = PairSchema.safeParse(raw)
    if (!parsed.success) {
      return { success: false, error: 'Enter the address, and the code from the host’s tray icon if it shows one.' }
    }
    try {
      const { token } = await pairWithModelHost(parsed.data.url, parsed.data.code)
      // Awaited: a pairing that says "done" while the token never reached disk
      // would work until the next restart and then quietly stop.
      await saveConfig({
        transcription: { modelHostUrl: parsed.data.url, modelHostToken: token },
      } as Parameters<typeof saveConfig>[0])
      const stepAside = getConfig().transcription.modelHostStepAside
      if (stepAside) {
        try {
          await setModelHostStepAside({ url: parsed.data.url, token }, stepAside)
        } catch (error) {
          return { success: true, warning: `The host did not confirm its availability policy: ${(error as Error).message}` }
        }
      }
      return { success: true }
    } catch (error) {
      return { success: false, error: (error as Error).message }
    }
  })

  // The availability preference for the gamestation. Saved here first; the host gets it now
  // if it answers, and on the next Check or pairing if it does not.
  ipcMain.handle('model-host:set-step-aside', async (_event, raw: unknown) => {
    const parsed = StepAsideSchema.safeParse(raw)
    if (!parsed.success) return { success: false, error: 'Choose any use, games or never.' }
    await saveConfig({
      transcription: { modelHostStepAside: parsed.data.value },
    } as Parameters<typeof saveConfig>[0])
    const config = getConfig().transcription
    if (!config.modelHostUrl || !config.modelHostToken) return { success: true, sent: false }
    try {
      await setModelHostStepAside({ url: config.modelHostUrl, token: config.modelHostToken }, parsed.data.value)
      return { success: true, sent: true }
    } catch {
      return { success: true, sent: false }
    }
  })

  // Looking after the host: HiDock is in charge, and nobody needs to sit at the
  // gamestation to read its logs, repair its runtime or update it.
  const pairedSettings = (): ModelHostSettings | null => {
    const config = getConfig().transcription
    return config.modelHostUrl && config.modelHostToken
      ? { url: config.modelHostUrl, token: config.modelHostToken }
      : null
  }
  const notPaired = { success: false, error: 'This computer is not paired with a model host.' }

  ipcMain.handle('model-host:manage', async (_event, raw: unknown) => {
    const schema = z.union([
      z.object({ action: z.enum(['pause-admission', 'resume-admission']) }).strict(),
      z.object({ backend: z.enum(['automatic', 'cpu', 'cuda', 'vulkan']).optional(),
        cpuPercent: z.number().int().min(1).max(100).optional(),
        minCudaFreeMiB: z.number().int().nonnegative().optional(),
        temporaryAudio: z.enum(['erase', 'recover-interrupted']).optional(),
      }).strict().refine(value => Object.keys(value).length > 0),
      z.undefined(),
    ])
    const parsed = schema.safeParse(raw)
    if (!parsed.success) return { success: false, error: 'Choose a valid host control.' }
    const settings = pairedSettings()
    if (!settings) return notPaired
    try {
      return { success: true, report: await manageModelHost(settings, parsed.data) }
    } catch (error) {
      return { success: false, error: (error as Error).message }
    }
  })

  ipcMain.handle('model-host:grant-hf-access', async () => {
    const settings = pairedSettings()
    if (!settings) return notPaired
    const credential = getConfig().transcription.localAsrHfToken
    if (!credential) return { success: false, error: 'Add a Hugging Face token in Settings > Secrets first.' }
    try {
      return { success: true, setup: await sendHfTokenToModelHost(settings, credential) }
    } catch (error) {
      return { success: false, error: (error as Error).message }
    }
  })

  ipcMain.handle('model-host:test-stereo', async () => {
    const settings = pairedSettings()
    if (!settings) return notPaired
    try {
      const { checkHostStereo } = await import('../services/model-host-stereo-check')
      const silero = getConfig().processingTasks?.voiceDetection?.detector === 'silero'
      await checkHostStereo(settings, silero, getConfig().processingTasks?.voiceDetection?.sensitivity)
      if (silero) return { success: true, detector: 'Silero 6.2' }
      return { success: true }
    } catch (error) {
      return { success: false, error: (error as Error).message }
    }
  })

  ipcMain.handle('model-host:diagnostics', async () => {
    const settings = pairedSettings()
    if (!settings) return notPaired
    try {
      return { success: true, diagnostics: await getModelHostDiagnostics(settings) }
    } catch (error) {
      return { success: false, error: (error as Error).message }
    }
  })

  ipcMain.handle('model-host:repair', async () => {
    const settings = pairedSettings()
    if (!settings) return notPaired
    try {
      return { success: true, setup: await repairModelHostRuntime(settings) }
    } catch (error) {
      return { success: false, error: (error as Error).message }
    }
  })

  ipcMain.handle('model-host:update', async () => {
    const settings = pairedSettings()
    if (!settings) return notPaired
    try {
      const picked = await dialog.showOpenDialog({
        title: 'Choose a trusted service installer',
        properties: ['openFile'], filters: [{ name: 'Windows installer', extensions: ['exe'] }]
      })
      const cancelled = { success: false, error: 'Update cancelled. Nothing was sent.' }
      if (picked.canceled || !picked.filePaths[0]) return cancelled
      const confirmation = await dialog.showMessageBox({
        type: 'warning', buttons: ['Cancel', 'Send and install'], defaultId: 0, cancelId: 0,
        message: `Update the service on ${settings.url}?`,
        detail: `${picked.filePaths[0]}
Only continue if you trust this installer. The remote service will restart.`
      })
      if (confirmation.response !== 1) return cancelled
      const current = pairedSettings()
      if (current?.url !== settings.url || current.token !== settings.token) return notPaired
      await sendModelHostUpdate(settings, picked.filePaths[0])
      return { success: true }
    } catch (error) {
      return { success: false, error: (error as Error).message }
    }
  })

  ipcMain.handle('model-host:prepare-role', async (_event, raw: unknown) => {
    const parsed = z.object({ role: z.enum(['semantic', 'realtime', 'generation']) }).strict().safeParse(raw)
    if (!parsed.success) return { success: false, error: 'Choose semantic, realtime, or generation preparation.' }
    const settings = pairedSettings()
    if (!settings) return notPaired
    try {
      await prepareModelHostRole(settings, parsed.data.role)
      return { success: true }
    } catch (error) { return { success: false, error: (error as Error).message } }
  })

  ipcMain.handle('model-host:prepare-asr', async (_event, raw: unknown) => {
    const parsed = z.object({ model: z.enum(REMOTE_ASR_MODELS) }).safeParse(raw)
    if (!parsed.success) return { success: false, error: 'Choose a supported transcription engine.' }
    const settings = pairedSettings()
    if (!settings) return notPaired
    try {
      await prepareModelHostAsr(settings, parsed.data.model)
      return { success: true }
    } catch (error) { return { success: false, error: (error as Error).message } }
  })

  // Clef or Clef-Flash on the host, with Jev's body. Which feature uses which is decided later.
  ipcMain.handle('model-host:decide', async (_event, raw: unknown) => {
    const parsed = DecisionSchema.safeParse(raw)
    if (!parsed.success) return { success: false, error: parsed.error.issues.map((issue) => issue.message).join('; ') }
    const settings = pairedSettings()
    if (!settings) return notPaired
    try {
      return { success: true, response: await decideOnModelHost(settings, parsed.data as ModelHostDecisionRequest) }
    } catch (error) {
      if (error instanceof ModelHostDecisionError) {
        return { success: false, error: error.message, status: error.status, ...(error.decide ? { decide: error.decide } : {}) }
      }
      return { success: false, error: (error as Error).message }
    }
  })

  ipcMain.handle('model-host:forget', async () => {
    resetModelHostHealthCache()
    try {
      const settings = pairedSettings()
      const revoked = settings ? await revokeOwnPairing(settings) : undefined
      const current = pairedSettings()
      if (current?.url !== settings?.url || current?.token !== settings?.token) return { success: false }
      // Empty, not undefined: saveConfig deep-merges and drops undefined, so
      // undefined would leave the old address in place and look like a no-op.
      await saveConfig({
        transcription: { modelHostUrl: '', modelHostToken: '', modelHostCertificatePem: '' },
      } as Parameters<typeof saveConfig>[0])
      return { success: true, revoked }
    } catch (error) {
      // Saying "forgotten" while the token is still on disk is the one answer
      // this must never give.
      return { success: false, error: (error as Error).message }
    }
  })
}

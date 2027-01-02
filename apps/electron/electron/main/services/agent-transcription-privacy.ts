import { queryOne, run } from './database'
import type { EngineStep } from './transcription-engine-chain'

/** Audio may go only to the Model Host that the app owner has paired. */
export function privateAgentTranscriptionRefusal(config: {
  provider?: string
  modelHostUrl?: string
  modelHostToken?: string
  speakerEngine?: string
}): string | null {
  if (config.provider !== 'remote-worker' || !config.modelHostUrl || !config.modelHostToken?.trim()) {
    return 'Select Remote Worker and pair your HiDock Model Host before transcribing from an agent.'
  }
  if (config.speakerEngine === 'pyannoteai') {
    return 'Select Model Host or a local speaker engine in HiDock before transcribing from an agent.'
  }
  try {
    const host = new URL(config.modelHostUrl)
    const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(host.hostname)
    if (!host.username && !host.password && !host.search && !host.hash &&
      (host.protocol === 'https:' || (loopback && host.protocol === 'http:'))) return null
  } catch { /* malformed destinations are refused below */ }
  return 'Configure HTTPS for the paired HiDock Model Host before transcribing from an agent.'
}

/** Agent audio remains eligible for local reads while automatic enrichment stays local. */
export function isPrivateAgentRecording(recordingId: string): boolean {
  return queryOne<{ privateAgent: number }>('SELECT 1 AS privateAgent FROM agent_transcription_privacy WHERE recording_id = ?', [recordingId])?.privateAgent === 1
}

export function markAgentRecordingPrivate(recordingId: string): void {
  run('INSERT OR IGNORE INTO agent_transcription_privacy (recording_id) VALUES (?)', [recordingId])
}

export function privateAgentEngineSteps(chain: EngineStep[]): EngineStep[] {
  return chain.filter(step => step.provider === 'remote' ||
    ((step.provider === 'configured' || step.provider === 'requested') && step.model === 'remote-worker'))
}

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LIVE_SAMPLE_RATE, wavHeader } from './realtime-recorder'
import { randomUUID } from 'node:crypto'
import { withRemoteInput, runRemoteWorkerJob, type RemoteJobIdentity } from './remote-worker-jobs'
import type { ModelHostSettings } from './model-host-client'

/** A fixed synthetic signal. The renderer cannot specify a file, host, or model. */
export async function checkHostStereo({ url, token }: ModelHostSettings, testSilero = false,
  sensitivity?: 'high' | 'standard' | 'low' | 'adaptive' | null): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'next-stereo-'))
  try {
    const path = join(dir, 'test.wav')
    const pcm = Buffer.alloc(3 * LIVE_SAMPLE_RATE * 4)
    // Left active 0–2s, right active 1–3s. Opposite phase would cancel in a downmix.
    for (let frame = 0; frame < 3 * LIVE_SAMPLE_RATE; frame++) {
      const value = Math.round(12000 * Math.sin(2 * Math.PI * 440 * frame / LIVE_SAMPLE_RATE))
      if (frame < 2 * LIVE_SAMPLE_RATE) pcm.writeInt16LE(value, frame * 4)
      if (frame >= LIVE_SAMPLE_RATE) pcm.writeInt16LE(-value, frame * 4 + 2)
    }
    await writeFile(path, Buffer.concat([wavHeader(pcm.length), pcm]))
    const identities = new Map<string, RemoteJobIdentity>()
    const recordingId = randomUUID()
    const run = (model: string) => runRemoteWorkerJob({
      recordingId, path, base: url, token, stage: 'vad', model, sensitivity: model.startsWith('silero-') ? sensitivity : undefined, timeoutMs: 30000,
      store: { load: k => identities.get(k), save: (k, v) => { identities.set(k, v) } }
    })
    await withRemoteInput(recordingId, path, async () => {
      const result = await run('energy-vad-stereo-v2') as { tracks: { sourceChannel: number; durationSeconds: number; activityIntervals: { start: number; end: number }[] }[] }
      if (result.tracks.length !== 2) throw Error('Expected two independent tracks.')
      for (const [index, track] of result.tracks.entries()) {
        const [span] = track.activityIntervals
        if (track.sourceChannel !== index || track.durationSeconds !== 3 ||
            track.activityIntervals.length !== 1 || !(Math.abs(span.start - index) < 0.05) ||
            !(Math.abs(span.end - index - 2) < 0.05)) throw Error('The host did not preserve both tracks and their overlap.')
      }
      if (testSilero) {
        // Unlike the energy test, a neural detector need not classify pure tones as speech.
        const response = await run('silero-6.2-stereo') as typeof result
        if (response.tracks.some(track => track.durationSeconds !== 3)) throw Error('Invalid neural VAD duration.')
      }
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

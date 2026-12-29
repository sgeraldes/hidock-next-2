import { constants, copyFileSync, existsSync, statSync, unlinkSync } from 'fs'
import { basename, extname, join } from 'path'
import { randomUUID } from 'crypto'
import { RECORDING_AUDIO_EXTENSIONS } from '../../../src/shared/audio-extensions'
import { getRecordingById, getRecordingByFilename, insertRecording, runInTransaction, updateRecordingDuration, type Recording } from './database'
import { markAgentRecordingPrivate } from './agent-transcription-privacy'
import { getRecordingsPath } from './file-storage'
import { parseHiDockFilenameDateIso } from './hidock-filename'
import { BrowserWindow } from 'electron'
import { queueTranscriptionIfEnabled } from './transcription'

/** The recordings:addExternalByPath import path, shared with PC capture/recovery.
 * PC filenames include a UUID, so re-import after an interrupted cleanup is idempotent.
 * Completed files enter the same settings-gated transcription funnel as downloads.
 */
export function importExternalRecording(filePath: string, options: { preserveFilename?: boolean; deferProcessing?: boolean; durationSeconds?: number; durationSource?: 'file' | 'recorder'; agentRecordingId?: string } = {}): {
  success: boolean; recording?: Recording; error?: string
} {
  let agentCopy: string | undefined
  try {
    // Agents use the same import, then submit through HiDock's directed queue.
    const queue = (id: string) => options.agentRecordingId ? false : options.deferProcessing
      ? queueTranscriptionIfEnabled(id, { deferProcessing: true })
      : queueTranscriptionIfEnabled(id)
    const extension = extname(filePath).toLowerCase()
    if (!(RECORDING_AUDIO_EXTENSIONS as readonly string[]).includes(extension)) {
      return { success: false, error: `Unsupported file type: ${extension}. Supported: ${RECORDING_AUDIO_EXTENSIONS.join(', ')}` }
    }
    if (!existsSync(filePath)) return { success: false, error: 'File does not exist' }
    const originalFilename = basename(filePath)
    const id = options.agentRecordingId ?? randomUUID()
    const filename = options.preserveFilename ? originalFilename : `external-${id}${extension}`
    if (options.preserveFilename) {
      const existing = getRecordingByFilename(filename)
      if (existing) {
        if (options.durationSeconds && options.durationSource) updateRecordingDuration(existing.id, options.durationSeconds, options.durationSource)
        if (existing.transcription_status === 'none') queue(existing.id)
        return { success: true, recording: getRecordingById(existing.id) ?? existing }
      }
    }
    const stats = statSync(filePath)
    const destination = join(getRecordingsPath(), filename)
    copyFileSync(filePath, destination, options.agentRecordingId ? constants.COPYFILE_EXCL : 0)
    if (options.agentRecordingId) agentCopy = destination
    const recordingRow = {
      id, filename, original_filename: originalFilename, file_path: destination,
      file_size: stats.size, duration_seconds: undefined,
      // PC staging is created at Record. Never feed its UUID to the device-name parser.
      date_recorded: options.preserveFilename ? stats.birthtime.toISOString() : parseHiDockFilenameDateIso(originalFilename) ?? stats.mtime.toISOString(),
      meeting_id: undefined, correlation_confidence: undefined, correlation_method: undefined,
      status: 'ready', location: 'local-only', transcription_status: 'none', on_device: 0,
      device_last_seen: undefined, on_local: 1, source: 'external', is_imported: 1
    } satisfies Omit<Recording, 'created_at'>
    if (options.agentRecordingId) {
      runInTransaction(() => {
        insertRecording(recordingRow)
        markAgentRecordingPrivate(id)
      })
    } else {
      insertRecording(recordingRow)
    }
    if (options.durationSeconds && options.durationSource) updateRecordingDuration(id, options.durationSeconds, options.durationSource)
    const recording = getRecordingById(id)
    if (!recording) return { success: false, error: 'Failed to retrieve recording after insert' }
    queue(recording.id)
    if (options.preserveFilename) {
      for (const window of BrowserWindow.getAllWindows()) {
        if (!window.isDestroyed()) window.webContents.send('recording:new', { recording })
      }
    }
    return { success: true, recording }
  } catch (error) {
    if (options.agentRecordingId) {
      // A completed DB insert owns its audio. Clean up only our uncommitted copy.
      try {
        if (agentCopy && !getRecordingById(options.agentRecordingId)) unlinkSync(agentCopy)
      } catch { /* cleanup is best effort */ }
      return { success: false, error: 'HiDock could not import the staged audio.' }
    }
    console.error('recordings:addExternalByPath error:', error)
    return { success: false, error: error instanceof Error ? error.message : String(error) }
  }
}

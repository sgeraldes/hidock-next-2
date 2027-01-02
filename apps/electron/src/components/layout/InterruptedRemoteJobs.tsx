import { useCallback, useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import type { InterruptedRemoteJob } from '@/shared/remote-recovery'

export function InterruptedRemoteJobs() {
  const [jobs, setJobs] = useState<InterruptedRemoteJob[]>([])
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const [reviewed, setReviewed] = useState<{ jobId: string; revision: number } | null>(null)
  const busy = useRef(false)
  const [recovering, setRecovering] = useState(false)
  const generation = useRef(0)
  const refresh = useCallback(async () => {
    const request = ++generation.current
    if (!window.electronAPI.recordings?.listInterruptedRemoteJobs) return
    try {
      const result = await window.electronAPI.recordings.listInterruptedRemoteJobs()
      if (request !== generation.current) return
      if (!result.success) throw new Error(result.error.message)
      setJobs(result.data)
      setError('')
    } catch (cause) {
      if (request !== generation.current) return
      setJobs([])
      setError(cause instanceof Error ? cause.message : 'Could not verify retained jobs.')
    }
  }, [])

  useEffect(() => {
    void refresh()
    const timer = setInterval(() => { if (!busy.current) void refresh() }, 15000)
    return () => { generation.current++; clearInterval(timer) }
  }, [refresh])

  async function recover(job: InterruptedRemoteJob) {
    if (busy.current || job.revision === null || (job.recoveryExpiresAt ?? 0) <= Date.now()) return
    busy.current = true
    setRecovering(true)
    setMessage('')
    setReviewed(null)
    try {
      const result = await window.electronAPI.recordings.recoverInterruptedRemoteJob({
        recordingId: job.recordingId, jobId: job.jobId, expectedRevision: job.revision
      })
      if (!result.success) throw new Error(result.error.message)
      setMessage(result.data.status === 'reconciling'
        ? 'The host response was inconclusive. Next is checking the same job without resending the request.'
        : result.data.status === 'completed' ? 'The same job finished on the host. Next is verifying its result.'
          : 'The host resumed the same job. Next is checking its progress.')
    } catch (cause) {
      setMessage(cause instanceof Error ? cause.message : 'Recovery could not be confirmed.')
    } finally {
      await refresh()
      busy.current = false
      setRecovering(false)
    }
  }

  if (!jobs.length && !message && !error && !recovering) return null
  return <section className="mb-4 space-y-2 rounded-md border p-3" aria-label="Interrupted remote jobs">
    <h3 className="font-medium">Interrupted remote jobs</h3>
    {message && <p role="status" className="text-sm">{message}</p>}
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {jobs.map(job => <div key={job.jobId} className="space-y-2 border-t py-2">
      <p className="break-words text-sm font-medium">{job.recordingName}</p>
      <p className="break-words text-xs text-muted-foreground">{job.model} · {job.unavailableReason ??
        ('Retained until ' + new Date(job.recoveryExpiresAt!).toLocaleTimeString())}</p>
      {job.revision !== null && (job.recoveryExpiresAt ?? 0) > Date.now() && (
        reviewed?.jobId === job.jobId && reviewed.revision === job.revision ? <div className="space-y-2">
          <p className="text-sm">Resume processing the retained audio for this recording on the paired computer?</p>
          <div className="flex gap-2">
            <Button type="button" size="sm" disabled={recovering} onClick={() => void recover(job)}>Resume retained job</Button>
            <Button type="button" size="sm" variant="outline" disabled={recovering} onClick={() => setReviewed(null)}>Cancel</Button>
          </div>
        </div> : <Button type="button" size="sm" variant="outline" disabled={recovering}
          onClick={() => job.revision !== null && setReviewed({ jobId: job.jobId, revision: job.revision })}>Review recovery</Button>
      )}
    </div>)}
  </section>
}

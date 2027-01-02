import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { TranscriptionAttempts } from './TranscriptionAttempts'
import type { RecordingRoutingCheck, RoutingRetryReceipt } from '@/shared/transcription-routing'
import { transcriptionAttemptReason, type TranscriptionAttemptView } from '@/shared/transcription-engines'

function attemptReasons(attempts: TranscriptionAttemptView[]) {
  return attempts.filter(a => a.outcome !== 'succeeded').map(a => a.reason ?? transcriptionAttemptReason(a.message ?? ''))
}

// Keep an uncertain submission's id across dialog closes and reader remounts.
const pendingRequestIds = new Map<string, string>()

export function RecoveryStatus({ recordingId, refreshKey, onOpen }: {
  recordingId: string; refreshKey?: unknown; onOpen: () => void
}) {
  const [attempts, setAttempts] = useState<TranscriptionAttemptView[] | null>(null)
  useEffect(() => {
    let active = true
    setAttempts(null)
    window.electronAPI?.recordings?.getTranscriptionAttempts?.(recordingId).then(
      rows => { if (active) setAttempts(rows ?? []) },
      () => { if (active) setAttempts(null) }
    )
    return () => { active = false }
  }, [recordingId, refreshKey])
  const reasons = attemptReasons(attempts ?? [])
  const descriptions = [reasons.includes('billing-depleted') && 'The provider reported depleted credit.',
    reasons.includes('upload-unconfirmed') && 'The remote computer did not confirm receipt of the audio.',
    reasons.includes('rate-limited') && 'The provider reported a rate limit.'].filter(Boolean)
  return <div className="flex flex-wrap items-center gap-3 px-4 pb-3 text-xs" data-testid="recovery-status">
    <span className="rounded-full bg-amber-500/15 px-2 py-1 font-medium text-amber-700 dark:text-amber-400">Transcription needs attention</span>
    <div className="space-y-1"><p className="text-muted-foreground">{descriptions.length ? descriptions.join(' ') : 'Review the attempt details and check the current route.'}</p>
      <div className="flex flex-wrap gap-2"><Button size="sm" onClick={onOpen}>Resolve transcription</Button>
      {attempts && attempts.length > 0 && <Button size="sm" variant="outline" onClick={onOpen}>View {attempts.length} {attempts.length === 1 ? 'attempt' : 'attempts'}</Button>}</div></div>
  </div>
}

/** A failed recording can only be retried after an explicit fresh routing check. */
export function RecordingRecovery({ recordingId, rawError, open, onOpenChange }: {
  recordingId: string; rawError?: string; open: boolean; onOpenChange: (open: boolean) => void
}) {
  const [attempts, setAttempts] = useState<TranscriptionAttemptView[]>([])
  const [check, setCheck] = useState<RecordingRoutingCheck | null>(null)
  const [receipt, setReceipt] = useState<RoutingRetryReceipt | null>(null)
  const [recovered, setRecovered] = useState(false)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const generation = useRef(0)
  const pending = useRef(false)
  const requestId = useRef<string | null>(null)
  useEffect(() => {
    generation.current++
    setCheck(null); setReceipt(null); setRecovered(false); setAttempts([]); setError(''); setBusy(false)
    pending.current = false; requestId.current = pendingRequestIds.get(recordingId) ?? null
    if (!open) return
    let active = true
    window.electronAPI.recordings.getTranscriptionAttempts(recordingId).then(
      rows => { if (active) setAttempts(rows ?? []) },
      () => { if (active) setError('Attempt history is unavailable.') }
    )
    return () => { active = false; generation.current++ }
  }, [recordingId, open])
  const checkRoute = async () => {
    if (pending.current) return
    pending.current = true; setBusy(true); setError(''); setCheck(null)
    const current = generation.current
    try {
      const result = await window.electronAPI.recordings.checkRecordingRouting(recordingId)
      if (current !== generation.current) return
      if (result.success) setCheck(result.data)
      else setError(result.error.message)
    } catch { if (current === generation.current) setError('Could not check the current route.') }
    finally { if (current === generation.current) { pending.current = false; setBusy(false) } }
  }
  const retry = async () => {
    if (!check?.canRetry || pending.current || receipt) return
    pending.current = true; setBusy(true); setError('')
    const current = generation.current
    requestId.current ??= crypto.randomUUID()
    pendingRequestIds.set(recordingId, requestId.current)
    try {
      const result = await window.electronAPI.recordings.retryRecordingWithRouting({ recordingId, requestId: requestId.current })
      if (current !== generation.current) return
      setCheck(null)
      if (result.success) { pendingRequestIds.delete(recordingId); setReceipt(result.data) }
      else setError(result.error.message)
    } catch { if (current === generation.current) { setCheck(null); setError('Retry result is unknown. Check the route again before trying again.') } }
    finally { if (current === generation.current) { pending.current = false; setBusy(false) } }
  }
  const recover = async () => {
    const completed = check?.completedRemote
    if (!completed || pending.current || recovered) return
    pending.current = true; setBusy(true); setError('')
    const current = generation.current
    try {
      const response = await window.electronAPI.recordings.recoverCompletedRemoteJob({
        recordingId, jobId: completed.jobId, expectedRevision: completed.expectedRevision
      })
      if (current !== generation.current) return
      if (response.success) { setCheck(null); setRecovered(true) }
      else setError(response.error.message)
    } catch {
      if (current === generation.current) setError('Recovery result is unknown. Try recovering the same saved result again.')
    } finally { if (current === generation.current) { pending.current = false; setBusy(false) } }
  }
  const reasons = attemptReasons(attempts)
  const billing = reasons.includes('billing-depleted')
  const rateLimited = reasons.includes('rate-limited')
  const uploadUnknown = reasons.includes('upload-unconfirmed')
  return <Dialog open={open} onOpenChange={onOpenChange}><DialogContent aria-describedby={undefined} className="max-w-2xl max-h-[85vh] overflow-y-auto">
    <DialogHeader><DialogTitle>Resolve transcription</DialogTitle></DialogHeader>
    <p className="text-sm text-muted-foreground">Check the current route before retrying this recording.</p>
    {billing && <div className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm"><strong>Gemini billing needs attention</strong><p>HTTP 402 or depleted credit was reported in the attempt history.</p></div>}
    {uploadUnknown && <div className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm"><strong>Audio receipt unconfirmed</strong><p>The previous remote delivery is unknown. Check its route before retrying.</p></div>}
    {rateLimited && <div className="rounded-md border p-3 text-sm"><strong>Provider rate limit</strong><p>HTTP 429 or a rate limit was reported. Check the current route before retrying.</p></div>}
    <div className="flex flex-wrap gap-2">
      {billing && <Button asChild variant="outline" size="sm"><a href="https://aistudio.google.com/billing" target="_blank" rel="noreferrer">View billing details</a></Button>}
      <Button variant="outline" size="sm" onClick={checkRoute} disabled={busy || recovered}>Check current route</Button>
      <Button asChild variant="outline" size="sm"><Link to="/settings/transcription">Review matching rule</Link></Button>
      <Button asChild variant="outline" size="sm"><Link to="/settings/processing?tab=computers">Manage computers</Link></Button>
    </div>
    <TranscriptionAttempts recordingId={recordingId} refreshKey={open} showEmpty />
    {rawError && <details className="text-xs text-muted-foreground"><summary>Technical details</summary><p className="break-words">{rawError}</p></details>}
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {check && <div className="rounded-md border p-3 text-sm" data-testid="routing-check"><strong>{check.completedRemote ? 'Saved transcript available' : check.canRetry ? 'Route available' : 'Retry unavailable'}</strong><p>{check.completedRemote ? 'The paired computer has a verified completed result.' : check.decision.reason}</p>{check.decision.action === 'reconcile-remote' && !check.completedRemote && <p>Audio receipt is unconfirmed. The existing job must be reconciled before another destination can be used.</p>}</div>}
    {check?.completedRemote && <Button onClick={recover} disabled={busy}>Recover saved transcript</Button>}
    {recovered && <p className="rounded-md border p-3 text-sm" role="status">Transcript recovered. Open the transcript to continue with the available analysis actions.</p>}
    {check?.canRetry && <Button onClick={retry} disabled={busy}>Retry this recording</Button>}
    {receipt && <div className="rounded-md border p-3 text-sm" role="status">Retry {receipt.status}{receipt.queueItemId && <details className="mt-2 text-xs text-muted-foreground"><summary>Queue details</summary><p className="break-all">Queue item {receipt.queueItemId}</p></details>}</div>}
  </DialogContent></Dialog>
}

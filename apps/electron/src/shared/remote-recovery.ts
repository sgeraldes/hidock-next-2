export interface InterruptedRemoteJob {
  recordingId: string
  recordingName: string
  jobId: string
  model: string
  revision: number | null
  recoveryExpiresAt: number | null
  unavailableReason?: string
}

export interface RemoteRecoveryReceipt {
  jobId: string
  status: 'running' | 'completed' | 'reconciling'
}

export interface CompletedRemoteRecoveryOffer {
  jobId: string
  expectedRevision: number
  model: string
}

export interface CompletedRemoteRecoveryReceipt {
  recordingId: string
  jobId: string
  status: 'recovered'
  replayed?: true
}

export type AudioNullChannelKind = 'silent' | 'noise' | 'quiet' | 'activity'

export interface AudioNullEvidence {
  readonly category: 'silent' | 'quiet-floor' | 'noise'
  readonly duration: number
  readonly channels: Array<{
    kind: AudioNullChannelKind
    peak: number
    counts: number[]
    longest: number[]
    noiseFloor: { medianDbfs: number; p10: number; p90: number; maxRmsDbfs: number } | null
  }>
  readonly thresholds: number[]
  readonly windowMs: 10
  readonly contradicted: boolean
}

export class AudioNullSignal {
  constructor(count: number)
  write(chunk: Buffer): void
  isComplete(seconds: number): boolean
  finish(seconds: number, contradicted: boolean): AudioNullEvidence | null
}

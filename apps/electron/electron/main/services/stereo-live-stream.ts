import type { RealtimeData } from '@hidock/jensen-protocol'

export const STEREO_LIVE_PATH = '/v2/audio/transcriptions/realtime'
export const STEREO_TRACKS = ['channel-0', 'channel-1'] as const
const HZ = 16000
const FRAME_BYTES = 4
const MAX_FRAMES = 1600

interface Span {
  firstSample: bigint
  frameCount: number
  muteMask: number
  pcm: Buffer
}

export class StereoLiveStream {
  captureId = ''
  epoch = 0
  firstSample = 0n
  endSample = 0n
  private limit = HZ * 2
  private queue: Span[] = []
  private queued = 0
  private seq = 0

  begin(captureId: string, startupBufferMs = 2000): void {
    if (this.captureId !== captureId) {
      this.captureId = captureId
      this.epoch = 0
      this.endSample = 0n
    }
    this.epoch++
    this.firstSample = this.endSample
    this.limit = Math.floor(Math.min(60000, Math.max(0, startupBufferMs)) * HZ / 1000)
    this.clear()
    this.seq = 0
  }

  clear(): void {
    this.queue = []
    this.queued = 0
  }

  private packetFrames(packet: RealtimeData): number {
    const length = packet.data.length - 8
    if (length < 0 || length % FRAME_BYTES) throw Error('Live stereo audio frame is incomplete')
    const frameCount = length / FRAME_BYTES
    if (frameCount > HZ * 2) throw Error('Live stereo packet exceeded two seconds')
    return frameCount
  }

  skip(packet: RealtimeData): void {
    this.endSample += BigInt(this.packetFrames(packet))
  }

  get queuedFrames(): number { return this.queued }

  accept(packet: RealtimeData, send?: (data: Buffer) => void, preserveQueued = false): void {
    const frameCount = this.packetFrames(packet)
    const packetStart = this.endSample
    this.endSample += BigInt(frameCount)
    if (!send && preserveQueued && this.queued + frameCount > this.limit) throw Error('Stereo reconnect buffer is full')
    // Exact H1E firmware reports microphone mute with lane A already
    // suppressed. Strip lane A defensively. Legacy mute has no lane evidence.
    const muteMask = packet.microphoneMuted === true ? 1 : packet.microphoneMuted === undefined && packet.muted ? 3 : 0
    const data = Buffer.from(packet.data.buffer, packet.data.byteOffset + 8, frameCount * FRAME_BYTES)
    for (let frame = 0; frame < frameCount; frame += MAX_FRAMES) {
      const count = Math.min(frameCount - frame, MAX_FRAMES)
      const pcm = Buffer.from(data.subarray(frame * FRAME_BYTES, (frame + count) * FRAME_BYTES))
      if (muteMask === 3) pcm.fill(0)
      else if (muteMask === 1) {
        for (let offset = 0; offset < pcm.length; offset += FRAME_BYTES) {
          pcm[offset] = 0
          pcm[offset + 1] = 0
        }
      }
      const span = { firstSample: packetStart + BigInt(frame), frameCount: count, muteMask, pcm }
      if (send) this.send(span, send)
      else {
        this.queue.push(span)
        this.queued += count
        while (this.queued > this.limit) {
          const oldest = this.queue[0]
          const discard = Math.min(oldest.frameCount, this.queued - this.limit)
          this.queued -= discard
          if (discard === oldest.frameCount) this.queue.shift()
          else this.queue[0] = { ...oldest, firstSample: oldest.firstSample + BigInt(discard),
            frameCount: oldest.frameCount - discard, pcm: oldest.pcm.subarray(discard * FRAME_BYTES) }
        }
      }
    }
  }

  announceInitialGap(gap: (first: bigint, end: bigint) => void): void {
    const first = this.queue[0]?.firstSample ?? this.endSample
    if (first > this.firstSample) gap(this.firstSample, first)
  }

  sendQueued(maxFrames: number, send: (data: Buffer) => void): number {
    let taken = 0
    while (this.queue.length && taken < maxFrames) {
      const span = this.queue[0]
      const count = Math.min(span.frameCount, maxFrames - taken)
      this.send(count === span.frameCount ? span :
        { ...span, frameCount: count, pcm: span.pcm.subarray(0, count * FRAME_BYTES) }, send)
      if (count === span.frameCount) this.queue.shift()
      else this.queue[0] = { ...span, firstSample: span.firstSample + BigInt(count),
        frameCount: span.frameCount - count, pcm: span.pcm.subarray(count * FRAME_BYTES) }
      this.queued -= count
      taken += count
    }
    return taken
  }

  private send(span: Span, send: (data: Buffer) => void): void {
    const header = Buffer.from(JSON.stringify({ epoch: this.epoch, seq: this.seq++,
      firstSample: String(span.firstSample), frameCount: span.frameCount, trackIds: STEREO_TRACKS,
      muteMask: span.muteMask }))
    const length = Buffer.allocUnsafe(4)
    length.writeUInt32BE(header.length)
    send(Buffer.concat([length, header, span.pcm]))
  }
}

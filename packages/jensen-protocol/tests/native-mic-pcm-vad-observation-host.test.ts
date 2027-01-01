import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  JensenDevice,
  NATIVE_MIC_PCM_VAD_OBSERVATION_COMMAND,
  USB_PRODUCT_IDS,
  encodeCustomRecordingProfile,
} from '../src/index.js'

const profile = Uint8Array.of(0, ...encodeCustomRecordingProfile({ profile: 2, gainLeftQ15: 32768, gainRightQ15: 32768 }))
function vadReply(version = 3): Uint8Array {
  const body = new Uint8Array(32), view = new DataView(body.buffer)
  body[0] = 0; body[1] = version; body[2] = 7
  view.setUint32(4, 12, false); view.setUint32(8, 0x01020304, false); view.setUint32(12, 1024, false)
  view.setUint32(16, 321, false); view.setUint32(20, 654, false); view.setUint32(24, 21, false); view.setUint32(28, 8, false)
  return body
}
function frame(command: number, sequence: number, body: Uint8Array): Uint8Array {
  const bytes = new Uint8Array(12 + body.length), view = new DataView(bytes.buffer)
  view.setUint16(0, 0x1234); view.setUint16(2, command); view.setUint32(4, sequence); view.setUint32(8, body.length); bytes.set(body, 12)
  return bytes
}
const command = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint16(2)
const sequence = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(4)
async function drainProtocolCommands(): Promise<void> {
  for (let index = 0; index < 6; index++) { await vi.advanceTimersByTimeAsync(25); await Promise.resolve() }
}

const devices: JensenDevice[] = []
async function owner(versionNumber = 394008, versionCode = '6.3.24', capability = profile,
  responseFor?: (id: number) => Uint8Array) {
  vi.useFakeTimers()
  const pending: Uint8Array[] = [], sent: Uint8Array[] = []
  const endpoint = Object.assign(new EventEmitter(), {
    startPoll() { for (const bytes of pending.splice(0)) this.emit('data', bytes) },
    stopPoll(done?: () => void) { done?.() },
  })
  const emit = (bytes: Uint8Array) => endpoint.listenerCount('data') ? endpoint.emit('data', bytes) : pending.push(bytes)
  const fallback = (id: number) => id === 0xf111 ? capability : id === NATIVE_MIC_PCM_VAD_OBSERVATION_COMMAND ? vadReply() : id === 28 ? Uint8Array.of(0) : new Uint8Array()
  const handle = {
    vendorId: 0x10d6, productId: USB_PRODUCT_IDS.H1E, opened: true,
    async open() {}, async close() {}, async reset() { throw Error('Unexpected reset') },
    async selectConfiguration() {}, async claimInterface() {}, async selectAlternateInterface() {},
    transferOut: vi.fn(async (_endpoint: number, data: Uint8Array) => {
      const bytes = Uint8Array.from(data); sent.push(bytes); const id = command(bytes)
      emit(frame(id, sequence(bytes), responseFor?.(id) ?? fallback(id)))
      return { status: 'ok', bytesWritten: bytes.length }
    }),
    device: { interface: () => ({ endpoint: () => endpoint }) },
  }
  const device = new JensenDevice({ getDevices: async () => [], requestDevice: async () => { throw Error('Offline only') }, addEventListener() {}, removeEventListener() {} } as unknown as USB)
  devices.push(device)
  const connecting = device.tryConnect(handle as unknown as USBDevice)
  await vi.advanceTimersByTimeAsync(350); expect(await connecting).toBe(true)
  device.model = 'hidock-h1e'; device.versionNumber = versionNumber; device.versionCode = versionCode
  device.serialNumber = `SYNTHETIC${versionNumber}`; device.deviceValidationReadOnly = true
  return { device, sent }
}

afterEach(async () => {
  vi.useRealTimers()
  for (const device of devices.splice(0)) await device.disconnect()
})

describe('PCM VAD F11A selector-03 host admission', () => {
  it.each([[394008, '6.3.24'], [394024, '6.3.40']] as const)('qualifies %i/%s and sends one selector 03', async (number, code) => {
    const h = await owner(number, code)
    const reading = h.device.getNativeMicPcmVadObservation()
    await drainProtocolCommands()
    expect(await reading).toMatchObject({
      version: 3, status: 'ok', hasFrame: true, classifierEnabled: true, lastFrameActive: true,
      calls: 12, totalFrames: 0x01020304, lastSpanBytes: 1024, lane0MeanAbs: 321, lane1MeanAbs: 654,
      noiseFloor: 21, sequence: 8, source: 'unknown', freshness: 'unknown', age: null, imageAttested: false,
    })
    expect(h.sent.map(command)).toEqual([0xf111, NATIVE_MIC_PCM_VAD_OBSERVATION_COMMAND])
    expect(Array.from(h.sent[1].subarray(12))).toEqual([3])
  })

  it('rejects crossed targets before USB and rejects malformed capability or v3 replies', async () => {
    for (const [version, code] of [[394006, '6.3.22'], [394008, '6.3.23'], [394009, '6.3.24'], [394024, '6.3.24'], [394025, '6.3.41']] as const) {
      const crossed = await owner(version, code)
      expect(await crossed.device.getNativeMicPcmVadObservation()).toBeNull()
      expect(crossed.sent).toEqual([])
    }

    const badCapability = await owner(394008, '6.3.24', new Uint8Array())
    const rejectedCapability = badCapability.device.getNativeMicPcmVadObservation()
    await drainProtocolCommands()
    expect(await rejectedCapability).toBeNull(); expect(badCapability.sent.map(command)).toEqual([0xf111])

    const badReply = await owner(394008, '6.3.24', profile, id => id === 0xf111 ? profile : vadReply(2))
    const rejectedReply = badReply.device.getNativeMicPcmVadObservation()
    await drainProtocolCommands()
    expect(await rejectedReply).toBeNull(); expect(badReply.sent.map(command)).toEqual([0xf111, NATIVE_MIC_PCM_VAD_OBSERVATION_COMMAND])
  })
})

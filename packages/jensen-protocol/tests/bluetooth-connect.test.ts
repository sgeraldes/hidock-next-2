import { describe, expect, it, vi } from 'vitest'
import { CMD, JensenDevice } from '../src/index'

function p1() {
  const device = new JensenDevice({} as USB)
  vi.spyOn(device, 'isP1Device').mockReturnValue(true)
  const send = vi.spyOn(device as any, 'sendCommand').mockResolvedValue({ result: 'success' })
  const packet = () => Array.from((send.mock.calls[0][0] as any).make() as Uint8Array)
  return { device, send, packet }
}

describe('P1 Bluetooth connect/disconnect', () => {
  it.each(['AA:BB:CC:00:11:22', 'aa-bb-cc-00-11-22'])('connects with 0 followed by the MAC (%s)', async mac => {
    const { device, packet } = p1()
    await device.connectBluetoothDevice(mac)
    expect(packet().slice(2, 4)).toEqual([CMD.BLUETOOTH_CMD >> 8, CMD.BLUETOOTH_CMD & 0xff])
    expect(packet().slice(12)).toEqual([0, 0xaa, 0xbb, 0xcc, 0x00, 0x11, 0x22])
  })

  it('disconnects with 1', async () => {
    const { device, packet } = p1()
    await device.disconnectBluetoothDevice()
    expect(packet().slice(12)).toEqual([1])
  })

  it.each(['', 'AA:BB:CC:00:11', 'AA:BB:CC:00:11:ZZ'])('rejects an invalid MAC (%s)', async mac => {
    const { device, send } = p1()
    expect(await device.connectBluetoothDevice(mac)).toBeNull()
    expect(send).not.toHaveBeenCalled()
  })

  it('does not send for a missing MAC or when a JS caller passes the old timeout argument', async () => {
    const { device, send } = p1()
    expect(await Reflect.apply(device.connectBluetoothDevice, device, [])).toBeNull()
    expect(await Reflect.apply(device.connectBluetoothDevice, device, [5])).toBeNull()
    expect(send).not.toHaveBeenCalled()
  })

  it('does not send connect, disconnect or status commands for non-P1 devices', async () => {
    const { device, send } = p1()
    vi.mocked(device.isP1Device).mockReturnValue(false)
    expect(await device.connectBluetoothDevice('AA:BB:CC:00:11:22')).toBeNull()
    expect(await device.disconnectBluetoothDevice()).toBeNull()
    expect(await device.getBluetoothStatus()).toBeNull()
    expect(send).not.toHaveBeenCalled()
  })
})

describe('P1 Bluetooth status', () => {
  it.each([
    ['empty', [], false],
    ['disconnected', [1], false],
    ['scanning', [2], false],
    ['connecting', [3], false],
    ['connected with a name and MAC', [0, 0, 1, 0x41, 0xaa, 0xbb, 0xcc, 0, 0x11, 0x22, 1, 1, 1, 128], true],
    ['missing name length', [0], null],
    ['truncated MAC', [0, 0, 1, 0x41, 0xaa], null],
  ])('decodes a %s reply through the mocked transport', async (_label, payload, connected) => {
    const device = new JensenDevice({} as USB)
    vi.spyOn(device, 'isP1Device').mockReturnValue(true)
    const transport = device as unknown as {
      device: USBDevice
      readLoopRunning: boolean
      receiveChunks: DataView[]
      processBufferedData(): void
    }
    const body = Uint8Array.from(payload)
    const transferOut = vi.fn(async (_endpoint: number, request: Uint8Array) => {
      const reply = new Uint8Array(12 + body.length)
      reply.set(request.subarray(0, 12))
      new DataView(reply.buffer).setUint32(8, body.length)
      reply.set(body, 12)
      transport.receiveChunks.push(new DataView(reply.buffer))
      transport.processBufferedData()
      return { status: 'ok', bytesWritten: request.length }
    })
    transport.readLoopRunning = true
    transport.device = { opened: true, transferOut } as unknown as USBDevice

    const status = await device.getBluetoothStatus()
    expect(status).toEqual(connected === null ? null : { connected, raw: body })
    expect(transferOut).toHaveBeenCalledOnce()
    expect(transferOut.mock.calls[0][1].slice(2, 4)).toEqual(
      Uint8Array.of(CMD.BLUETOOTH_STATUS >> 8, CMD.BLUETOOTH_STATUS & 0xff),
    )
  })
})

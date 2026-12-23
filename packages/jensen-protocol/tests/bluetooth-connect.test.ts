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
})

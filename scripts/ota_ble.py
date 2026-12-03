"""Flash firmware.bin to ADV390-CAN wirelessly over BLE OTA.

Usage:
  .\\.venv\\Scripts\\python.exe scripts\\ota_ble.py [path/to/firmware.bin]
Defaults to .pio/build/esp32-c3-supermini/firmware.bin
"""
import asyncio
import struct
import sys
import time
import zlib
from pathlib import Path

SERVICE = '4b544d39-0000-4a10-8c00-ca0000000001'
OTA_UUID = '4b544d39-0004-4a10-8c00-ca0000000001'


async def flash(bin_path: Path):
    from bleak import BleakClient, BleakScanner

    data = bin_path.read_bytes()
    if len(data) < 4096 or data[0] != 0xE9:
        sys.exit(f'Invalid ESP32 firmware image: {bin_path}')
    crc = zlib.crc32(data) & 0xFFFFFFFF
    print(f'Firmware: {bin_path} ({len(data):,} bytes, CRC32=0x{crc:08X})')

    dev = await BleakScanner.find_device_by_filter(
        lambda d, a: (d.name or '').startswith('ADV390') or SERVICE in (a.service_uuids or []),
        timeout=15,
    )
    if not dev:
        sys.exit('ADV390-CAN not found. Is it powered and disconnected from the browser?')

    queue: asyncio.Queue[bytes] = asyncio.Queue()

    def on_notify(_, payload: bytearray):
        queue.put_nowait(bytes(payload))

    async def wait_msg(expected_types: tuple[int, ...], timeout: float = 10.0) -> bytes:
        deadline = time.monotonic() + timeout
        while True:
            rem = deadline - time.monotonic()
            if rem <= 0:
                raise TimeoutError('Timed out waiting for BLE OTA response')
            msg = await asyncio.wait_for(queue.get(), timeout=rem)
            if msg and msg[0] in expected_types:
                return msg

    async with BleakClient(dev) as client:
        print(f'Connected to {dev.name or dev.address} (MTU {client.mtu_size})')
        await client.start_notify(OTA_UUID, on_notify)

        await client.write_gatt_char(OTA_UUID, struct.pack('<BII', 0x10, len(data), crc), response=True)
        rsp = await wait_msg((0x80, 0x83))
        if rsp[0] == 0x83 or rsp[1] != 0:
            raise RuntimeError(f'OTA begin failed (code {rsp[1]})')
        max_chunk = max(15, min(240, struct.unpack_from('<I', rsp, 2)[0] or 200))
        print(f'Erased OTA slot; streaming in {max_chunk}-byte chunks...')

        t0 = time.monotonic()
        offset = 0
        last_pct = -1
        while offset < len(data):
            chunk = data[offset:offset + max_chunk]
            pkt = struct.pack('<BI', 0x11, offset) + chunk
            await client.write_gatt_char(OTA_UUID, pkt, response=False)
            ack = await wait_msg((0x81, 0x83))
            if ack[0] == 0x83:
                raise RuntimeError(f'OTA write error (code {ack[1]})')
            next_off = struct.unpack_from('<I', ack, 1)[0]
            if next_off == offset:
                raise RuntimeError('OTA stalled at same offset')
            offset = next_off
            pct = int(offset * 100 / len(data))
            if pct >= last_pct + 5 or offset == len(data):
                last_pct = pct
                rate = offset / max(0.01, time.monotonic() - t0) / 1024
                print(f'  {pct:3d}% ({offset:,}/{len(data):,} bytes, {rate:.1f} KB/s)')

        await client.write_gatt_char(OTA_UUID, bytes([0x12]), response=True)
        done = await wait_msg((0x82, 0x83), timeout=15.0)
        if done[0] == 0x83 or done[1] != 0:
            raise RuntimeError(f'OTA verification failed (code {done[1]})')
        print(f'OTA verified in {time.monotonic() - t0:.1f} s! ESP32 is rebooting.')


if __name__ == '__main__':
    default_bin = Path(__file__).resolve().parents[1] / '.pio' / 'build' / 'esp32-c3-supermini' / 'firmware.bin'
    target = Path(sys.argv[1]) if len(sys.argv) > 1 else default_bin
    asyncio.run(flash(target))

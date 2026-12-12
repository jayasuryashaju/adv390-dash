import test from 'node:test';
import assert from 'node:assert/strict';
import { CaptureStore, decodeSignal, validateSignal, toCsv, frameKey, parseFramePacket, encodeFramePacket, createClock,
  commands, decodeKtm, IdHunter, demoFrames, signed12, DEFAULT_CALIBRATION, RearBrake, Trip, WHEEL_PER_ECU_STEP } from '../web/core.mjs';

const frame = (id, hexBytes, extra = {}) => ({ id, extended: false, remote: false, dlc: 8, us: 1000, count: 1,
  data: hexBytes.split(',').map(b => parseInt(b, 16)), ...extra });
const rowsOf = (...frames) => { const s = new CaptureStore(); s.ingest(frames); return s.rows; };
const base = { name: 'x', id: 0x120, extended: false, signed: false, start: 0, length: 2, endian: 'big', scale: 1, offset: 0, unit: '' };

test('decodes big/little endian, signed, scaled values', () => {
  const f = frame(0x120, '01,02,FF,FE,00,00,00,00');
  assert.equal(decodeSignal(f, base), 0x0102);
  assert.equal(decodeSignal(f, { ...base, endian: 'little' }), 0x0201);
  assert.equal(decodeSignal(f, { ...base, start: 2, signed: true }), -2);
  assert.equal(decodeSignal(f, { ...base, scale: 0.5, offset: -1 }), 0x0102 * 0.5 - 1);
  assert.equal(decodeSignal({ ...f, id: 0x121 }, base), null);
});

test('bit-mask signals read a shifted flag from one byte', () => {
  const f = frame(0x2a0, '00,02,00,80,00,00,00,00');
  assert.equal(decodeSignal(f, { ...base, id: 0x2a0, start: 1, length: 1, mask: 0x02 }), 1);
  assert.equal(decodeSignal(f, { ...base, id: 0x2a0, start: 1, length: 1, mask: 0x01 }), 0);
  assert.equal(decodeSignal(f, { ...base, id: 0x2a0, start: 3, length: 1, mask: 0xc0 }), 2);
  assert.throws(() => validateSignal({ ...base, mask: 0x01 }), /single byte/);
});

test('rejects invalid mappings', () => {
  assert.throws(() => validateSignal({ ...base, id: 0x800 }), /outside/);
  assert.throws(() => validateSignal({ ...base, start: 7, length: 2 }), /within payload/);
  assert.throws(() => validateSignal({ ...base, name: '' }), /name/);
});

test('BLE frame packets round-trip, including extended and remote frames', () => {
  const frames = [
    { id: 0x120, extended: false, remote: false, dlc: 8, us: 123456, count: 3, data: [1, 2, 3, 4, 5, 6, 7, 8] },
    { id: 0x18ff0100, extended: true, remote: false, dlc: 2, us: 123999, count: 1, data: [0xaa, 0xbb] },
    { id: 0x7df, extended: false, remote: true, dlc: 8, us: 124000, count: 1, data: [] }
  ];
  assert.deepEqual(parseFramePacket(encodeFramePacket(frames)), frames);
  assert.throws(() => parseFramePacket(new Uint8Array([0x01, 0x20, 0x01, 0, 0, 0, 0, 0, 0, 1, 0, 8, 1])), /Truncated/);
  assert.throws(() => parseFramePacket(new Uint8Array([0x09])), /Unknown/);
});

test('device clock unwraps 32-bit microsecond rollover', () => {
  const clock = createClock();
  assert.equal(clock.unwrap(0xfffffff0), 0xfffffff0);
  assert.equal(clock.unwrap(0x10), 0x100000010);
  assert.equal(clock.unwrap(0x20), 0x100000020);
});

test('control commands encode bitrate little-endian', () => {
  assert.deepEqual([...commands.start(500000)], [0x01, 0x20, 0xa1, 0x07, 0x00]);
  assert.deepEqual([...commands.stop()], [0x02]);
  assert.deepEqual([...commands.mode(true)], [0x03, 0x01]);
});

test('capture store counts folded frames and derives the per-frame interval', () => {
  const store = new CaptureStore(3, 2);
  store.ingest([frame(1, '00', { us: 0 }), frame(1, '01', { us: 40000, count: 4 })]);
  const row = store.rows.get('S:D:1');
  assert.equal(row.count, 5);
  assert.equal(row.interval, 10);
  assert.deepEqual(row.changed, [true]);
  store.ingest([frame(2, '00'), frame(3, '00')]);
  assert.equal(store.evicted, 1);
  assert.equal(store.idEvictions, 1);
  assert.equal(frameKey({ id: 1, extended: true, remote: true }), 'E:R:1');
});

test('CSV includes frames represented per record', () => {
  const csv = toCsv([{ seq: 1, us: 2, id: 0x120, extended: false, remote: false, dlc: 2, count: 4, data: [0x0a, 0xff] }]);
  assert.match(csv, /0x120,standard,data,2,4,0A FF$/);
});

// Vectors from blalor/ktm-can tests (2020 KTM 690 Enduro R).
test('KTM map: 0x540 rpm (690 vector); side stand D3 bit 0x01 and coolant D5–D6 (390 captures)', () => {
  assert.equal(decodeKtm(rowsOf(frame(0x540, '00,00,00,01,89,03,C2,00'))).coolant, 96.2);
  assert.equal(decodeKtm(rowsOf(frame(0x541, '04,00,08,00,3b,03,be,95'))).quickshifter, true);   // owner capture 2026-10-26
  assert.equal(decodeKtm(rowsOf(frame(0x541, '00,00,08,00,3b,03,be,95'))).quickshifter, false);
  assert.equal(decodeKtm(rowsOf(frame(0x540, '00,00,00,11,00,02,25,00'))).standUp, true);   // stand up
  assert.equal(decodeKtm(rowsOf(frame(0x540, '00,00,00,10,00,02,25,00'))).standUp, false);  // stand down
});

test('390 controls: throttle 0–253, kill switch 0x08 = RUN, closed-throttle switch', () => {
  assert.equal(decodeKtm(rowsOf(frame(0x120, '00,00,FD,00,00,00,00,30'))).throttle, 100);
  assert.equal(decodeKtm(rowsOf(frame(0x120, '00,00,00,08,00,00,00,30'))).killRun, true);
  assert.equal(decodeKtm(rowsOf(frame(0x120, '00,00,00,00,00,00,00,30'))).killRun, false);
  assert.equal(decodeKtm(rowsOf(frame(0x120, '00,00,00,18,00,00,00,30'))).startButton, true);   // owner capture: 08 -> 18 -> 08
  assert.equal(decodeKtm(rowsOf(frame(0x120, '00,00,00,08,00,00,00,30'))).startButton, false);
  assert.equal(decodeKtm(rowsOf(frame(0x128, '13,88,03,00,00,00,00,37'))).throttleClosed, true);
  assert.equal(decodeKtm(rowsOf(frame(0x128, '13,88,02,00,00,00,00,37'))).throttleClosed, false);
});

test('KTM map: 0x12B wheels, tilt and lean', () => {
  const tel = decodeKtm(rowsOf(frame(0x12b, '00,00,02,16,00,02,8F,FD')), { ...DEFAULT_CALIBRATION, speedScale: 1, leanScale: 1 });
  assert.equal(tel.frontWheel, 0);
  assert.equal(tel.rearWheel, 534);
  assert.equal(tel.tilt, 40);
  assert.equal(tel.leanRaw, -3);
  assert.equal(signed12(0xfff), -1);
});

test('KTM map: 0x120 and 0x129 take priority, values go stale', () => {
  const rows = rowsOf(frame(0x120, '1F,40,80,08,01,00,00,30'), frame(0x129, '38,00,00,00,00,00,00,20'), frame(0x540, '02,06,65,00,01,00,01,DD'));
  const tel = decodeKtm(rows);
  assert.equal(tel.rpm, 8000);
  assert.equal(tel.throttle, 51);
  assert.equal(tel.killRun, true);
  assert.equal(tel.rideMode, 'Offroad');
  assert.equal(tel.gear, '3');
  assert.equal(tel.clutch, true);
  assert.deepEqual(decodeKtm(rows, DEFAULT_CALIBRATION, 1000 + 3e6), {});
});

test('front brake: rest noise reads 0, full squeeze reads 100 %', () => {
  assert.equal(decodeKtm(rowsOf(frame(0x290, '00,30,00,02,00,00,00,DC'))).frontBrakePct, 0);
  assert.equal(decodeKtm(rowsOf(frame(0x290, '59,D8,00,02,00,00,00,DC'))).frontBrakePct, 100);
  assert.equal(decodeKtm(rowsOf(frame(0x290, '22,2E,00,02,00,00,00,DC'))).frontBrakePct, 50); // 8,750 of 17,500
  assert.equal(decodeKtm(rowsOf(frame(0x290, '2C,EC,00,02,00,00,00,DC')), { ...DEFAULT_CALIBRATION, brakeMax: 11500 }).frontBrakePct, 100);
});

test('brake light is either brake (0x290 D3)', () => {
  assert.equal(decodeKtm(rowsOf(frame(0x290, '00,00,00,02,00,00,00,3D'))).brakeLight, false);
  assert.equal(decodeKtm(rowsOf(frame(0x290, '2C,EC,00,0E,00,00,00,DC'))).brakeLight, true);
});

test('rear brake: brake light on with no front pressure is rear only', () => {
  const rear = new RearBrake();
  rear.observe([frame(0x290, '00,10,00,02,00,00,00,00')]);
  assert.deepEqual(rear.read(), { rearBrake: false, rearBrakePct: 0 });   // released
  rear.observe([frame(0x290, '1F,40,00,0E,00,00,00,00')]);
  assert.equal(rear.read().rearBrake, false);                              // front lever held (rear cannot be told)
  rear.observe([frame(0x290, '00,10,00,0E,00,00,00,00')]);
  assert.deepEqual(rear.read(), { rearBrake: true, rearBrakePct: 100 });  // light on, only noise on the front sensor
});

test('lean from 0x12F D0-D1 (owner capture 2026-10-26: tilted by hand on the side stand)', () => {
  const cal = { ...DEFAULT_CALIBRATION, leanScale: 1, leanZero: 0 };
  assert.equal(decodeKtm(rowsOf(frame(0x12f, '08,D0,00,20,00,00,00,70')), cal).leanRaw, 141);   // right
  assert.equal(decodeKtm(rowsOf(frame(0x12f, 'FA,10,00,20,00,00,00,56')), cal).leanRaw, -95);   // left
  assert.equal(decodeKtm(rowsOf(frame(0x12f, '00,A0,00,20,00,00,00,91')), cal).leanRaw, 10);    // upright, noise
  assert.equal(decodeKtm(rowsOf(frame(0x12f, '08,D0,00,20,00,00,00,70')), { ...cal, leanZero: 1, leanScale: 0.1 }).lean, 14);
});

test('odometer: 0x55A D0–D2 ÷ 10 km (owner dash 2,143 km)', () => {
  assert.equal(decodeKtm(rowsOf(frame(0x55a, '00,53,B6,00,00,00,00,00'))).odometer, 2143);
});

test('wheel speeds from 0x12D packed 12-bit pairs (hand-spin and rolling capture), smoothed copy in 0x12E', () => {
  const stand = decodeKtm(rowsOf(frame(0x12d, '00,00,52,00,00,00,80,30'), frame(0x12e, '00,00,3B,00,00,00,C0,2E')));
  assert.equal(stand.frontWheelRaw, 0);
  assert.equal(stand.rearWheelRaw, 82);
  assert.ok(Math.abs(stand.speed - 59 * DEFAULT_CALIBRATION.speedScale) < 1e-9); // the ECU's 0x12E speed
  assert.equal(stand.speedFilteredRaw, 59);
  assert.equal(decodeKtm(rowsOf(frame(0x12d, '00,00,52,00,00,00,80,30')), { ...DEFAULT_CALIBRATION, speedScale: 0.25 }).speed, 82 * WHEEL_PER_ECU_STEP * 0.25); // no 0x12E: wheel speed stands in

  // Real 2026-12-03 rolling capture frames: D0-D1 top 12 bits = front wheel (0x04B = 75), D1[3:0]+D2 = rear wheel (0x047 = 71).
  // Previously be16(d, 1) yielded 0xB047 = 45,127 -> 4,512.7 km/h.
  const roll = decodeKtm(rowsOf(frame(0x12d, '04,B0,47,00,74,00,6E,94'), frame(0x12e, '02,00,22,00,00,00,C0,B6')));
  assert.equal(roll.frontWheelRaw, 75);
  assert.equal(roll.rearWheelRaw, 71);
  assert.ok(Math.abs(roll.speed - 34 * DEFAULT_CALIBRATION.speedScale) < 1e-9);
  assert.ok(Math.abs(roll.rearWheel - 71 * WHEEL_PER_ECU_STEP * DEFAULT_CALIBRATION.speedScale) < 1e-9);
  assert.equal(roll.speedFilteredRaw, 34);
});

test('ride mode 0x120 D4 and traction control 0x12A D1 (owner capture)', () => {
  const mode = d4 => decodeKtm(rowsOf(frame(0x120, `00,00,00,08,${d4},00,00,30`))).rideMode;
  assert.deepEqual([mode('00'), mode('02'), mode('01')], ['Street', 'Rain', 'Offroad']);
  assert.equal(decodeKtm(rowsOf(frame(0x12a, '10,28,10,00,20,48,02,3F'))).traction, 'On');
  assert.equal(decodeKtm(rowsOf(frame(0x12a, '10,18,10,00,00,48,02,3F'))).traction, 'Off');
  assert.equal(decodeKtm(rowsOf(frame(0x450, '00,3E,80,01,08,00,59,00'))).absMode, 'Road');
  assert.equal(decodeKtm(rowsOf(frame(0x450, '00,3E,80,02,08,00,59,00'))).absMode, 'Offroad');
});

test('fuel rate from 0x540 D1 and instant economy', () => {
  const tel = decodeKtm(rowsOf(frame(0x540, '00,15,00,11,00,02,25,00'), frame(0x12e, '00,01,F4,00,00,00,80,30')), { ...DEFAULT_CALIBRATION, fuelScale: 0.02, speedScale: 0.1 });
  assert.equal(tel.fuelRaw, 21);
  assert.ok(Math.abs(tel.fuelRate - 0.42) < 1e-9);
  assert.ok(Math.abs(tel.instantEconomy - 50 / 0.42) < 1e-9);  // 50 km/h at 0.42 L/h
  assert.equal(decodeKtm(rowsOf(frame(0x540, '00,15,00,11,00,02,25,00'))).instantEconomy, null); // stationary
});

test('trip: odometer distance, fuel integrated at 10 Hz, economy over measured km only', () => {
  const trip = new Trip();
  const fuel = us => ({ ...frame(0x540, '00,28,00,11,00,02,25,00'), us });  // raw 40 -> 0.8 L/h at 0.02
  const odo = (tenths, us) => ({ ...frame(0x55a, `00,${(tenths >> 8).toString(16)},${(tenths & 0xff).toString(16)},00,00,00,00,00`), us });
  for (let i = 0; i <= 3600; i++) {                                     // one hour at 10 Hz… compressed: 360 s
    const us = i * 100000;
    trip.observe([fuel(us)], 0.02);
    if (i % 10 === 0) trip.observe([odo(21430 + Math.floor(i / 100), us + 1)], 0.02);  // 0.1 km every 10 s
  }
  const s = trip.stats();
  assert.ok(Math.abs(s.distance - 3.6) < 1e-6);
  assert.ok(Math.abs(s.fuelL - 0.8 * 360 / 3600) < 1e-6);
  assert.ok(Math.abs(s.economy - 3.6 / 0.08) < 1e-3);
  assert.ok(Math.abs(s.rate - 0.8) < 1e-6);
  trip.observe([odo(21530, 400e6)], 0.02);                               // jump to 2,153.0 km while disconnected
  assert.ok(Math.abs(trip.stats().distance - 10) < 1e-6);
  assert.ok(Math.abs(trip.stats().economy - 3.6 / 0.08) < 1e-3);           // not counted in economy
  const restored = new Trip(JSON.parse(JSON.stringify(trip)));
  assert.equal(restored.stats().distance, trip.stats().distance);
  restored.reset();
  assert.deepEqual([restored.stats().distance, restored.fuelL], [0, 0]);
});

test('ID hunter ranks a toggling bit above background noise', () => {
  const hunter = new IdHunter();
  const sim = { rpm: 3000, throttle: 10, gear: 'N', clutch: false, speed: 0, lean: 0, tilt: 0, coolant: 80, brake: 0, killRun: true,
    map: 0, standUp: true, tcButton: false, indicatorLeft: false, indicatorRight: false, highBeam: false, fuel: 0x80 };
  hunter.begin('baseline');
  for (let i = 0; i < 100; i++) hunter.observe(demoFrames({ ...sim, rpm: 3000 + (i % 7) * 13 }, i * 40000));
  hunter.begin('action');
  for (let i = 0; i < 160; i++) hunter.observe(demoFrames({ ...sim, rpm: 3000 + (i % 7) * 13, indicatorLeft: Math.floor(i / 16) % 2 === 1 }, 4e6 + i * 40000));
  hunter.end();
  const [best] = hunter.results();
  assert.equal(best.id, 0x2a0);
  assert.equal(best.byte, 1);
  assert.equal(best.mask, 0x01);
  assert.equal(best.kind, 'switch');
});

test('ID hunter finds a control held for the whole action recording', () => {
  const hunter = new IdHunter();
  const sim = { rpm: 1400, throttle: 0, gear: 'N', clutch: false, speed: 0, lean: 0, tilt: 0, coolant: 80, brake: 0, killRun: true,
    map: 0, standUp: true, tcButton: false, indicatorLeft: false, indicatorRight: false, highBeam: false, fuel: 0x80 };
  hunter.begin('baseline');
  for (let i = 0; i < 50; i++) hunter.observe(demoFrames(sim, i * 40000));
  hunter.begin('action');
  for (let i = 0; i < 50; i++) hunter.observe(demoFrames({ ...sim, highBeam: true }, 2e6 + i * 40000));
  const held = hunter.results().find(c => c.kind === 'held');
  assert.equal(held.id, 0x2a0);
  assert.equal(held.byte, 3);
  assert.equal(held.mask, 0x80);
});

test('AutoSpeedCalibrator derives speedScale automatically from 0x55A odometer and 0x12E', async () => {
  const { AutoSpeedCalibrator } = await import('../web/core.mjs');
  const cal = new AutoSpeedCalibrator();
  // Simulate riding at true 60 km/h where 0x12E scale is 1/7 km/h per step (raw 420 in both 12-bit fields).
  // 0.1 km takes 6 seconds; prime on first 0.1 km tick, then measure 1.4 km (84 s).
  const raw = 420; // 60 km/h at 1/7 km/h per step
  const d0 = (raw >> 4) & 0xff, d1 = ((raw & 0x0f) << 4) | ((raw >> 8) & 0x0f), d2 = raw & 0xff;
  const hex = n => n.toString(16).padStart(2, '0');
  const spd = us => ({ ...frame(0x12e, `${hex(d0)},${hex(d1)},${hex(d2)},00,00,00,80,30`), us });
  const odo = (tenths, us) => ({ ...frame(0x55a, `00,${hex((tenths >> 8) & 0xff)},${hex(tenths & 0xff)},00,00,00,00,00`), us });

  cal.observe([odo(22417, 0)]); // initial anchor in mid-bucket
  for (let s = 1; s <= 95; s++) {
    for (let k = 0; k < 25; k++) cal.observe([spd((s * 1000 + k * 40 - 960) * 1000)]);
    if (s % 6 === 0) cal.observe([odo(22417 + Math.floor(s / 6), s * 1e6)]);
  }
  const scale = cal.scale();
  assert.ok(scale !== null);
  assert.ok(Math.abs(scale - 1 / 7) < 0.003);
});

test('fuel-cut coasting shows 99.9 km/L and Trip gives early average from calibrated wheel speed', async () => {
  const { decodeKtm: dec } = await import('../web/core.mjs');
  const coast = dec(rowsOf(frame(0x540, '00,00,00,00,00,02,80,00'), frame(0x12d, '00,01,90,00,00,00,80,30')), DEFAULT_CALIBRATION);
  assert.equal(coast.instantEconomy, 99.9);

  const trip = new Trip();
  // 10 seconds at 54 km/h (0.15 km) and 1.8 L/h (0.005 L) -> 30 km/L before any 0x55A tick arrives
  const spd = us => ({ ...frame(0x12e, '00,02,1C,00,00,00,80,30'), us }); // raw 540 * 0.1 = 54 km/h
  const fuel = us => ({ ...frame(0x540, '00,64,00,00,00,02,80,00'), us }); // raw 100 * 0.018 = 1.8 L/h
  for (let i = 0; i <= 100; i++) {
    const us = i * 100000;
    trip.observe([spd(us), fuel(us)], 0.018, 0.1);
  }
  const st = trip.stats();
  assert.ok(st.economy !== null && Math.abs(st.economy - 30) < 0.5);
});

test('CRC32 and BLE OTA command encoding match standard IEEE 802.3 CRC', async () => {
  const { crc32, otaCommands } = await import('../web/core.mjs');
  const bytes = new TextEncoder().encode('123456789');
  assert.equal(crc32(bytes), 0xcbf43926);

  const begin = otaCommands.begin(510848, 0xcbf43926);
  assert.equal(begin.length, 9);
  assert.equal(begin[0], 0x10);
  const v = new DataView(begin.buffer);
  assert.equal(v.getUint32(1, true), 510848);
  assert.equal(v.getUint32(5, true), 0xcbf43926);

  const chunk = otaCommands.data(240, new Uint8Array([1, 2, 3]));
  assert.equal(chunk[0], 0x11);
  assert.equal(new DataView(chunk.buffer).getUint32(1, true), 240);
  assert.deepEqual(Array.from(chunk.subarray(5)), [1, 2, 3]);
  assert.deepEqual(Array.from(otaCommands.finish()), [0x12]);
  assert.deepEqual(Array.from(otaCommands.abort()), [0x13]);
});

test('sanitizeCalibration resets corrupted speedScale values causing thousand-km/h readings', async () => {
  const { sanitizeCalibration, DEFAULT_CALIBRATION } = await import('../web/core.mjs');
  const bad = sanitizeCalibration({ speedScale: 100, speedCalibrated: true, speedManual: true });
  assert.equal(bad.speedScale, DEFAULT_CALIBRATION.speedScale);
  assert.equal(bad.speedCalibrated, false);
  assert.equal(bad.speedManual, false);

  const ok = sanitizeCalibration({ speedScale: 0.0625, speedCalibrated: true });
  assert.equal(ok.speedScale, 0.0625);
  assert.equal(ok.speedCalibrated, true);
});

test('Trip heals stale inflated wheelKm and never reports 300+ km/L on startup', () => {
  const stale = new Trip({ odoStart: 2143, odo: 2143, fuelL: 0.006, measuredKm: 0, wheelKm: 2.4, runS: 20 });
  assert.equal(stale.wheelKm, 0);
  assert.equal(stale.stats().economy, null);

  const staleNoOdo = new Trip({ odoStart: null, odo: null, fuelL: 0.006, measuredKm: 0, wheelKm: 2.4, runS: 20 });
  assert.equal(staleNoOdo.wheelKm, 0);
  assert.equal(staleNoOdo.stats().economy, null);

  const coast = new Trip({ odoStart: 2143, odo: 2143.8, fuelL: 0.005, measuredKm: 0.8, wheelKm: 0.8, runS: 30 });
  assert.equal(coast.stats().economy, 99.9);

  const tinySample = new Trip({ odoStart: 2143, odo: 2143.3, fuelL: 0.003, measuredKm: 0.3, wheelKm: 0.3, runS: 10 });
  assert.equal(tinySample.stats().economy, null);
});

test('AutoSpeedCalibrator ignores odometer distance ridden while the link was down', async () => {
  const { AutoSpeedCalibrator } = await import('../web/core.mjs');
  const cal = new AutoSpeedCalibrator();
  const raw = 420; // 60 km/h at 1/7 km/h per step
  const d0 = (raw >> 4) & 0xff, d1 = ((raw & 0x0f) << 4) | ((raw >> 8) & 0x0f), d2 = raw & 0xff;
  const hex = n => n.toString(16).padStart(2, '0');
  const spd = us => ({ ...frame(0x12e, `${hex(d0)},${hex(d1)},${hex(d2)},00,00,00,80,30`), us });
  const odo = (tenths, us) => ({ ...frame(0x55a, `00,${hex((tenths >> 8) & 0xff)},${hex(tenths & 0xff)},00,00,00,00,00`), us });
  cal.observe([odo(22417, 0)]);
  // 3 km at 60 km/h (one 0.1 km tick every 6 s); in every other stretch the link drops for 2 of its 6 s.
  for (let s = 1; s <= 180; s++) {
    const down = Math.floor((s - 1) / 6) % 2 === 1 && (s % 6 === 2 || s % 6 === 3);
    if (!down) for (let k = 0; k < 25; k++) cal.observe([spd((s * 1000 + k * 40 - 960) * 1000)]);
    if (s % 6 === 0) cal.observe([odo(22417 + s / 6, s * 1e6)]);
  }
  const scale = cal.scale();
  assert.ok(scale !== null);
  assert.ok(Math.abs(scale - 1 / 7) < 0.003, `scale ${scale}`);
});

test('Trip economy skips odometer distance ridden while fuel was not counted', () => {
  const trip = new Trip();
  const fuel = us => ({ ...frame(0x540, '00,64,00,00,00,02,80,00'), us }); // 1.8 L/h at 0.018
  const odo = (tenths, us) => ({ ...frame(0x55a, `00,${(tenths >> 8).toString(16)},${(tenths & 0xff).toString(16)},00,00,00,00,00`), us });
  // 60 km/h: a 0.1 km tick every 6 s. Every other stretch the link is down for 5 s of the 6.
  let us = 0;
  trip.observe([odo(22400, 0)], 0.018);
  for (let tick = 1; tick <= 40; tick++) {
    for (let k = 0; k < 60; k++) {
      us += 100000;
      if (tick % 2 === 0 && k < 50) continue;
      trip.observe([fuel(us)], 0.018);
    }
    trip.observe([odo(22400 + tick, us)], 0.018);
  }
  const st = trip.stats();
  // True economy: 60 km/h / 1.8 L/h = 33.3 km/L; counting the dropped stretches' distance would read about 55.
  assert.ok(Math.abs(st.economy - 33.3) < 2, `economy ${st.economy}`);
});

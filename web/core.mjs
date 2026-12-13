export const hex = (value, width = 3) => value.toString(16).toUpperCase().padStart(width, '0');
export const frameKey = frame => `${frame.extended ? 'E' : 'S'}:${frame.remote ? 'R' : 'D'}:${frame.id}`;
export const idLabel = (id, extended) => `0x${hex(id, extended ? 8 : 3)}`;

// ---------------------------------------------------------------------------
// Bluetooth protocol (mirror of src/ble_link.cpp)
// ---------------------------------------------------------------------------
export const BLE = {
  name: 'ADV390-CAN',
  service: '4b544d39-0000-4a10-8c00-ca0000000001',
  frames: '4b544d39-0001-4a10-8c00-ca0000000001',
  status: '4b544d39-0002-4a10-8c00-ca0000000001',
  control: '4b544d39-0003-4a10-8c00-ca0000000001',
  ota: '4b544d39-0004-4a10-8c00-ca0000000001'
};

export const commands = {
  start: bitrate => new Uint8Array([0x01, bitrate & 0xff, (bitrate >> 8) & 0xff, (bitrate >> 16) & 0xff, (bitrate >>> 24) & 0xff]),
  stop: () => new Uint8Array([0x02]),
  mode: raw => new Uint8Array([0x03, raw ? 1 : 0])
};

export function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i];
    for (let b = 0; b < 8; b++) crc = (crc & 1) ? ((crc >>> 1) ^ 0xedb88320) : (crc >>> 1);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export const otaCommands = {
  begin(size, crc) {
    const out = new Uint8Array(9);
    const v = new DataView(out.buffer);
    out[0] = 0x10;
    v.setUint32(1, size >>> 0, true);
    v.setUint32(5, crc >>> 0, true);
    return out;
  },
  data(offset, chunk) {
    const out = new Uint8Array(5 + chunk.length);
    out[0] = 0x11;
    new DataView(out.buffer).setUint32(1, offset >>> 0, true);
    out.set(chunk, 5);
    return out;
  },
  finish: () => new Uint8Array([0x12]),
  abort: () => new Uint8Array([0x13])
};

// Device time is sent as the low 32 bits of a microsecond clock; this restores a monotonic value.
export function createClock() {
  let high = 0, last = null;
  return {
    unwrap(low) {
      if (last !== null && low < last && last - low > 0x80000000) high += 0x100000000;
      last = low;
      return high + low;
    },
    reset() { high = 0; last = null; }
  };
}

export function parseFramePacket(bytes, clock) {
  if (bytes.length < 1 || bytes[0] !== 0x01) throw Error('Unknown packet type');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const frames = [];
  let at = 1;
  while (at + 11 <= bytes.length) {
    const raw = view.getUint32(at, true);
    const time = view.getUint32(at + 4, true);
    const count = view.getUint16(at + 8, true);
    const dlc = Math.min(8, bytes[at + 10]);
    const extended = (raw & 0x80000000) !== 0, remote = (raw & 0x40000000) !== 0;
    const length = remote ? 0 : dlc;
    if (at + 11 + length > bytes.length) throw Error('Truncated frame record');
    frames.push({ id: raw & 0x1fffffff, extended, remote, dlc, count: Math.max(1, count),
      us: clock ? clock.unwrap(time) : time, data: Array.from(bytes.subarray(at + 11, at + 11 + length)) });
    at += 11 + length;
  }
  return frames;
}

export function encodeFramePacket(frames) {
  const size = 1 + frames.reduce((n, f) => n + 11 + (f.remote ? 0 : f.data.length), 0);
  const bytes = new Uint8Array(size), view = new DataView(bytes.buffer);
  bytes[0] = 0x01;
  let at = 1;
  for (const f of frames) {
    view.setUint32(at, (f.id | (f.extended ? 0x80000000 : 0) | (f.remote ? 0x40000000 : 0)) >>> 0, true);
    view.setUint32(at + 4, f.us % 0x100000000, true);
    view.setUint16(at + 8, f.count ?? 1, true);
    bytes[at + 10] = f.dlc ?? f.data.length;
    if (!f.remote) bytes.set(f.data, at + 11);
    at += 11 + (f.remote ? 0 : f.data.length);
  }
  return bytes;
}

// ---------------------------------------------------------------------------
// Signal notebook: byte-aligned values, or one byte masked down to a flag/field
// ---------------------------------------------------------------------------
export function validateSignal(signal) {
  if (typeof signal.name !== 'string' || !signal.name.trim() || signal.name.length > 40) throw Error('Enter a name of 1-40 characters.');
  if (typeof signal.extended !== 'boolean' || typeof signal.signed !== 'boolean') throw Error('Invalid frame or number type.');
  if (!Number.isInteger(signal.id) || signal.id < 0 || signal.id > (signal.extended ? 0x1fffffff : 0x7ff)) throw Error('CAN ID is outside the selected frame format.');
  if (!Number.isInteger(signal.start) || !Number.isInteger(signal.length) || signal.start < 0 || signal.length < 1 || signal.length > 4 || signal.start + signal.length > 8) throw Error('Choose 1-4 bytes within payload bytes 0-7.');
  if (!['big', 'little'].includes(signal.endian)) throw Error('Choose a byte order.');
  if (!Number.isFinite(signal.scale) || !Number.isFinite(signal.offset)) throw Error('Scale and offset must be finite numbers.');
  if (typeof signal.unit !== 'string' || signal.unit.length > 16) throw Error('Unit must have at most 16 characters.');
  if (signal.mask !== undefined && signal.mask !== null) {
    if (!Number.isInteger(signal.mask) || signal.mask < 1 || signal.mask > 0xff) throw Error('Bit mask must be 0x01-0xFF.');
    if (signal.length !== 1) throw Error('A bit mask works on a single byte.');
  }
  return signal;
}

export function decodeSignal(frame, signal) {
  validateSignal(signal);
  if (!frame || frame.remote || frame.id !== signal.id || frame.extended !== signal.extended || frame.data.length < signal.start + signal.length) return null;
  if (signal.mask) {
    const shift = Math.log2(signal.mask & -signal.mask);
    return ((frame.data[signal.start] & signal.mask) >> shift) * signal.scale + signal.offset;
  }
  const bytes = frame.data.slice(signal.start, signal.start + signal.length);
  if (signal.endian === 'little') bytes.reverse();
  let raw = bytes.reduce((result, byte) => result * 256 + byte, 0);
  const range = 2 ** (8 * signal.length);
  if (signal.signed && raw >= range / 2) raw -= range;
  const value = raw * signal.scale + signal.offset;
  return Number.isFinite(value) ? value : null;
}

// ---------------------------------------------------------------------------
// Capture store
// ---------------------------------------------------------------------------
export class CaptureStore {
  constructor(capacity = 50000, maxIds = 512) {
    this.capacity = capacity;
    this.maxIds = maxIds;
    this.clear();
  }
  clear() {
    this.buffer = new Array(this.capacity); this.head = 0; this.size = 0;
    this.evicted = 0; this.idEvictions = 0; this.rows = new Map(); this.seq = 0; this.total = 0;
  }
  ingest(frames) {
    for (const frame of frames) {
      frame.seq ??= ++this.seq;
      const count = frame.count ?? 1;
      this.total += count;
      if (this.size === this.capacity) this.evicted++;
      else this.size++;
      this.buffer[this.head] = frame; this.head = (this.head + 1) % this.capacity;
      const key = frameKey(frame), previous = this.rows.get(key);
      if (!previous && this.rows.size >= this.maxIds) {
        this.rows.delete(this.rows.keys().next().value); this.idEvictions++;
      }
      this.rows.set(key, { frame, count: (previous?.count ?? 0) + count,
        interval: previous && frame.us > previous.frame.us ? (frame.us - previous.frame.us) / 1000 / count : previous?.interval ?? null,
        changed: frame.data.map((byte, i) => !!previous && byte !== previous.frame.data[i]),
        changedAt: frame.data.map((byte, i) => !!previous && byte !== previous.frame.data[i] ? frame.us : previous?.changedAt?.[i] ?? 0) });
    }
  }
  frames() {
    return Array.from({ length: this.size }, (_, i) => this.buffer[(this.head - this.size + i + this.capacity) % this.capacity]);
  }
}

export function toCsv(frames) {
  return 'sequence,device_time_us,can_id,format,type,dlc,frames_represented,data_hex\r\n' + frames.map(f =>
    [f.seq, f.us, idLabel(f.id, f.extended), f.extended ? 'extended' : 'standard',
      f.remote ? 'remote' : 'data', f.dlc, f.count ?? 1, f.data.map(b => hex(b, 2)).join(' ')].join(',')).join('\r\n');
}

// ---------------------------------------------------------------------------
// KTM decoding
// Source: blalor/ktm-can (verified on a 2020 690 Enduro R, derived from SuperDuke 1290 work).
// Confirmed on the owner's 390 Adventure: 0x120 rpm, throttle (D2) and kill switch (D3 0x08 set = RUN), 0x129
// gear and clutch, 0x290 front brake and brake light, 0x540 side stand (D3 0x01 set = up), 0x55A odometer.
// 0x540 coolant sits at D5-D6 on the 390 (capture 2026-10-25). 0x12B is not sent on this bike,
// so wheel speed and lean need new IDs (0x176 / 0x177 / 0x12F are the candidates).
// ---------------------------------------------------------------------------
export const signed12 = value => (value & 0x800 ? value - 0x1000 : value);
const be16 = (d, i) => (d[i] << 8) | d[i + 1];
const u12Hi = (d, i = 0) => (d[i] << 4) | (d[i + 1] >> 4);
const u12Lo = (d, i = 1) => ((d[i] & 0x0f) << 8) | d[i + 1];
// 0x12E vehicle speed: rear field (D1 low nibble + D2), the front field (D0-D1 top 12 bits) when the rear reads 0.
const ecuSpeedRaw = d => u12Lo(d, 1) || ((d[0] << 4) | (d[1] >> 4));
export const WHEEL_PER_ECU_STEP = 0.685; // one 0x12D wheel step in 0x12E steps

export const KTM_MAP = [
  { key: 'rpm', label: 'Engine speed', id: 0x120, where: 'D0-D1', rule: 'Big-endian, rpm', source: 'confirmed' },
  { key: 'throttle', label: 'Throttle grip', id: 0x120, where: 'D2', rule: '0 closed - 253 fully open → 0-100 %', source: 'confirmed' },
  { key: 'throttleClosed', label: 'Throttle closed switch', id: 0x128, where: 'D2 bit 0x01', rule: '03 closed, 02 open', source: 'confirmed' },
  { key: 'startButton', label: 'Start button', id: 0x120, where: 'D3 bit 0x10', rule: '1 while pressed (18 = RUN + start)', source: 'confirmed' },
  { key: 'killRun', label: 'Kill switch', id: 0x120, where: 'D3 bit 0x08', rule: '08 = RUN, 00 = STOP (690: bit 0x10)', source: 'confirmed' },
  { key: 'rideMode', label: 'Ride mode', id: 0x120, where: 'D4', rule: '0 Street, 2 Rain, 1 Offroad (names to confirm)', source: 'capture' },
  { key: 'gear', label: 'Gear', id: 0x129, where: 'D0 high nibble', rule: '0 = neutral, 1-6', source: 'confirmed' },
  { key: 'clutch', label: 'Clutch lever', id: 0x129, where: 'D0 bit 0x08', rule: '1 = pulled', source: 'confirmed' },
  { key: 'absMode', label: 'ABS mode', id: 0x450, where: 'D3', rule: '01 Road, 02 Offroad (names to confirm; also 0x12A D6 02/04)', source: 'capture' },
  { key: 'traction', label: 'Traction control', id: 0x12a, where: 'D1 bit 0x10', rule: '28 on, 18 off (Offroad mode also turns it off)', source: 'confirmed' },
  { key: 'rearWheel', label: 'Rear wheel speed', id: 0x12d, where: 'D1 low nibble + D2', rule: '12-bit BE (D0-D1 top 12 bits = front wheel); raw × 0.685 × speed calibration; drops to 0 below ~3', source: 'capture' },
  { key: 'speedFilteredRaw', label: 'Vehicle speed (ECU, raw)', id: 0x12e, where: 'D1 low nibble + D2', rule: '12-bit BE (D0-D1 top 12 bits = front); the speed shown, raw × speed calibration (0.1215 km/h, learned from the odometer); fades out at stop', source: 'calibrate' },
  { key: 'frontWheel', label: 'Front wheel speed (0x12D)', id: 0x12d, where: 'D0-D1, top 12 bits', rule: 'Raw × 0.685 × speed calibration; drops to 0 below ~3', source: 'capture' },
  { key: 'tilt', label: 'Pitch / tilt', id: 0x12b, where: 'D5 + D6 high nibble', rule: 'Signed 12-bit', source: 'absent' },
  { key: 'lean', label: 'Lean angle', id: 0x12f, where: 'D0-D1, top 12 bits', rule: 'Signed 12-bit, right positive, minus upright zero × lean calibration (0x12B layout of the 690 is absent here)', source: 'capture' },
  { key: 'frontBrake', label: 'Front brake pressure', id: 0x290, where: 'D0-D1', rule: 'Raw, unit unknown; rest noise ≤ 48, full squeeze ≈ 23,000', source: 'confirmed' },
  { key: 'frontBrakePct', label: 'Front brake (of full squeeze)', id: 0x290, where: 'D0-D1', rule: 'Below 128 = 0; raw ÷ calibrated maximum', source: 'confirmed' },
  { key: 'brakeLight', label: 'Brake light (either brake)', id: 0x290, where: 'D3 bits 0x0C', rule: '02 off, 0E on; front or rear', source: 'confirmed' },
  { key: 'rearBrake', label: 'Rear brake', id: 0x290, where: 'D3 bits 0x0C', rule: 'Brake light on with no front pressure = rear only. Both together cannot be told apart', source: 'capture' },
  { key: 'tcButton', label: 'Traction control button', id: 0x450, where: 'D2 bit 0x01', rule: '1 = pressed', source: 'ktm' },
  { key: 'quickshifter', label: 'Quickshifter on/off', id: 0x541, where: 'D0 bit 0x04', rule: '1 = on, 0 = off (owner-checked with the dash menu)', source: 'confirmed' },
  { key: 'standUp', label: 'Side stand', id: 0x540, where: 'D3 bit 0x01', rule: '1 = up, 0 = down (690: D4)', source: 'confirmed' },
  { key: 'coolant', label: 'Coolant temperature', id: 0x540, where: 'D5-D6', rule: 'Big-endian ÷ 10, °C (690: D6-D7)', source: 'capture' },
  { key: 'odometer', label: 'Odometer', id: 0x55a, where: 'D0-D2', rule: 'Big-endian ÷ 10, km (1 Hz)', source: 'confirmed' },
  { key: 'fuelRaw', label: 'Fuel flow (raw)', id: 0x540, where: 'D1 (+D2 high)', rule: 'Per second; idle 19-22, 0 engine off', source: 'capture' },
  { key: 'fuelRate', label: 'Fuel rate', id: 0x540, where: 'D1 (+D2 high)', rule: 'Raw × fuel calibration, L/h', source: 'calibrate' }
];

// 0x120 D4 on the 390 (owner capture): the ride mode number. Names follow KTM's menu order; confirm on the dash.
export const RIDE_MODES = { 0: 'Street', 1: 'Offroad', 2: 'Rain' };
// fuelScale: L/h per raw step of 0x540 D1. 0.018 puts a 390 idle (raw ~21) at ~0.38 L/h: a guess until a fill-up calibrates it.
export const DEFAULT_CALIBRATION = { speedScale: 0.1215, speedCalibrated: false, leanScale: 0.1, leanZero: 0, leanCalibrated: false, brakeMax: 17500, fuelScale: 0.0463, fuelCalibrated: false, tankL: 14.5 }; // brakeMax: the owner's firm stop, raw 15-20k
export const BRAKE_NOISE_FLOOR = 128; // At rest D1 wanders 0x00-0x30 on the owner's bike.

export function sanitizeCalibration(saved = {}) {
  const cal = { ...DEFAULT_CALIBRATION, ...saved };
  if (!Number.isFinite(cal.speedScale) || cal.speedScale <= 0 || cal.speedScale > 1) {
    cal.speedScale = DEFAULT_CALIBRATION.speedScale;
    cal.speedCalibrated = false;
    cal.speedManual = false;
    cal.speedAuto = false;
  }
  if (!Number.isFinite(cal.fuelScale) || cal.fuelScale <= 0 || cal.fuelScale > 1) {
    cal.fuelScale = DEFAULT_CALIBRATION.fuelScale;
    cal.fuelCalibrated = false;
  }
  return cal;
}

// nowUs: device time used to drop values older than staleUs; null skips the age check.
export function decodeKtm(rows, calibration = DEFAULT_CALIBRATION, nowUs = null, staleUs = 2000000) {
  const out = {};
  const frame = id => {
    const f = rows?.get(`S:D:${id}`)?.frame;
    return f && f.data.length === 8 && (nowUs === null || nowUs - f.us <= staleUs) ? f.data : null;
  };
  const d120 = frame(0x120), d129 = frame(0x129), d12a = frame(0x12a), d12b = frame(0x12b), d12d = frame(0x12d), d12e = frame(0x12e);
  const d128 = frame(0x128), d290 = frame(0x290), d450 = frame(0x450), d540 = frame(0x540), d541 = frame(0x541), d12f = frame(0x12f), d55a = frame(0x55a);
  if (d120) {
    out.rpm = be16(d120, 0);
    out.throttle = Math.min(100, Math.round(d120[2] / 253 * 100)); // owner capture: 0 closed, 253 fully open
    out.killRun = (d120[3] & 0x08) !== 0;                          // 08 = RUN on the 390 (owner-checked)
    out.startButton = (d120[3] & 0x10) !== 0;                      // 18 while the start button is held
    out.map = d120[4];
    out.rideMode = RIDE_MODES[d120[4]] ?? `Mode ${d120[4]}`;
  }
  if (d129) {
    const g = d129[0] >> 4;
    out.gear = g === 0 ? 'N' : g <= 6 ? String(g) : null;
    out.clutch = (d129[0] & 0x08) !== 0;
  }
  if (d128) out.throttleClosed = (d128[2] & 0x01) !== 0;
  if (d12a) out.traction = d12a[1] & 0x10 ? 'Off' : 'On'; // 0x28 on, 0x18 off (owner capture)
  // 390 Adventure (hand-spin + 2026-12-03 rolling capture): 0x12D packs two 12-bit big-endian wheel speeds
  // into D0-D2: front = (D0<<4)|(D1>>4), rear = ((D1&0x0F)<<8)|D2 (both cut to 0 below ~30 raw).
  // Previously be16(d12d, 1) mixed front wheel bits in D1's high nibble into rear speed, inflating it into thousands.
  // Speed is the ECU's vehicle speed in 0x12E (same packing): smooth, and it fades to 0 instead of cutting out
  // below ~3 km/h. speedScale is km/h per 0x12E step. The raw wheel speeds in 0x12D run at 1/0.685 of 0x12E's steps
  // (2026-12-03 rolling capture), so they share the one calibration.
  if (d12d) {
    out.frontWheelRaw = u12Hi(d12d, 0);
    out.frontWheel = out.frontWheelRaw * WHEEL_PER_ECU_STEP * calibration.speedScale;
    out.rearWheelRaw = u12Lo(d12d, 1);
    out.rearWheel = out.rearWheelRaw * WHEEL_PER_ECU_STEP * calibration.speedScale;
    out.speed = out.rearWheel > 0 ? out.rearWheel : out.frontWheel;
  }
  if (d12e) {
    out.speedFilteredRaw = ecuSpeedRaw(d12e);
    out.speed = out.speedFilteredRaw * calibration.speedScale;
  }
  if (d12b) {
    out.frontWheel = be16(d12b, 0) * calibration.speedScale;
    out.rearWheel = be16(d12b, 2) * calibration.speedScale;
    out.speed ??= out.frontWheel;
    out.tilt = signed12((d12b[5] << 4) | (d12b[6] >> 4));
    out.leanRaw = signed12(((d12b[6] & 0x0f) << 8) | d12b[7]);
    out.lean = (out.leanRaw - calibration.leanZero) * calibration.leanScale;
  }
  if (d12f) { // owner capture 2026-10-26, bike tilted by hand on the side stand: negative left, positive right, holds while held
    out.leanRaw = signed12(((d12f[0] << 8) | d12f[1]) >> 4);
    out.lean = (out.leanRaw - calibration.leanZero) * calibration.leanScale;
  }
  if (d290) {
    out.frontBrake = be16(d290, 0);
    const max = calibration.brakeMax || DEFAULT_CALIBRATION.brakeMax;
    out.frontBrakePct = out.frontBrake < BRAKE_NOISE_FLOOR ? 0 : Math.min(100, Math.round(out.frontBrake / max * 100));
    out.brakeLight = (d290[3] & 0x0c) !== 0; // 0E for front, rear or both; rear comes from RearBrake
  }
  if (d450) {
    out.tcButton = (d450[2] & 0x01) !== 0;
    out.absMode = { 1: 'Road', 2: 'Offroad' }[d450[3]] ?? `Mode ${d450[3]}`; // owner capture: 01 <-> 02
  }
  if (d55a) out.odometer = ((d55a[0] << 16) | (d55a[1] << 8) | d55a[2]) / 10; // 21430 = dash 2,143 km
  if (d541) out.quickshifter = (d541[0] & 0x04) !== 0; // owner capture 2026-10-26: bit flipped with the dash menu setting (owner-confirmed: set = on)
  if (d540) {
    out.standUp = (d540[3] & 0x01) !== 0; // 390: D3 bit 0x01 set = stand up (owner-checked)
    out.coolant = be16(d540, 5) / 10; // 390 Adventure: one byte earlier than the 690
    // D1 is fuel per second on the 390 (owner capture: 0 off, 27 just after a start, 19-22 idling,
    // half in the second the engine stopped). D2 stayed 0; it is read as the high byte for safety.
    out.fuelRaw = d540[1] | (d540[2] << 8);
    out.fuelRate = out.fuelRaw * (calibration.fuelScale ?? DEFAULT_CALIBRATION.fuelScale);
    out.instantEconomy = (out.speed ?? 0) >= 5 && out.fuelRaw === 0 ? 99.9
      : (out.speed ?? 0) >= 3 && out.fuelRate > 0 ? out.speed / out.fuelRate : null;
  }
  return out;
}

// Self-calibrates the 0x12E vehicle speed scale against the confirmed 0x55A odometer (0.1 km ticks).
// A 0.1 km stretch only counts when wheel speed arrived the whole way: a dropped link (or a new session) would add
// odometer distance with no wheel time behind it and push the scale up (2x high after a ride with many drops).
export const AUTO_SPEED_MIN_KM = 1;
const AUTO_SPEED_RANGE = [0.8, 1.25]; // around the learned 0.1215 km/h per step; anything outside is bad data
export class AutoSpeedCalibrator {
  constructor(saved = {}) {
    Object.assign(this, { lastOdo: null, primed: false, totalKm: 0, totalRawHours: 0, pendingRawHours: 0 }, saved);
    this.lastSpeedUs = null; // Device clock; never persisted across sessions.
    this.gap = true;         // no wheel speed yet this session, so the current stretch is incomplete
  }
  observe(frames) {
    for (const f of frames) {
      if (f.extended || f.remote || f.data.length !== 8) continue;
      if (f.id === 0x12e) {
        const raw = ecuSpeedRaw(f.data);
        if (this.lastSpeedUs !== null) {
          const dtH = (f.us - this.lastSpeedUs) / 3.6e9;
          // Frames come 25 times a second; half a second without one is a dropped link.
          if (dtH > 0 && dtH <= 0.5 / 3600) {
            if (raw > 0 && this.primed) this.pendingRawHours += raw * dtH;
          } else this.gap = true;
        }
        this.lastSpeedUs = f.us;
      } else if (f.id === 0x55a) {
        const odo = odometerOf(f.data);
        if (this.lastSpeedUs === null || Math.abs(f.us - this.lastSpeedUs) > 1.2e6) this.gap = true; // odometer frames may be up to 1 s old
        if (this.lastOdo === null) {
          this.lastOdo = odo;
          this.primed = false;
          this.totalKm = 0;
          this.totalRawHours = 0;
          this.pendingRawHours = 0;
        } else {
          const delta = odo - this.lastOdo;
          if (delta > 0 && delta <= 0.5) {
            if (!this.primed) {
              // Align to the first clean 0.1 km boundary before counting distance.
              this.primed = true;
              this.totalKm = 0;
              this.totalRawHours = 0;
              this.pendingRawHours = 0;
            } else if (this.gap) {
              this.pendingRawHours = 0; // incomplete stretch: start counting again from this tick
            } else {
              this.totalKm += delta;
              this.totalRawHours += this.pendingRawHours;
              this.pendingRawHours = 0;
            }
            this.gap = false;
            this.lastOdo = odo;
          } else if (delta > 0.5 || delta < 0) {
            this.lastOdo = odo;
            this.primed = false;
            this.totalKm = 0;
            this.totalRawHours = 0;
            this.pendingRawHours = 0;
          }
        }
      }
    }
  }
  scale() {
    if (this.totalKm < AUTO_SPEED_MIN_KM || this.totalRawHours <= 0) return null;
    const s = this.totalKm / this.totalRawHours, base = DEFAULT_CALIBRATION.speedScale;
    return s >= base * AUTO_SPEED_RANGE[0] && s <= base * AUTO_SPEED_RANGE[1] ? s : null;
  }
  toJSON() {
    return { lastOdo: this.lastOdo, primed: this.primed, totalKm: this.totalKm, totalRawHours: this.totalRawHours, pendingRawHours: this.pendingRawHours };
  }
}

// A trip: distance from the odometer (exact even across gaps), fuel integrated from 0x540 while frames
// arrive. Economy uses odometer km once >= 0.3 km, with wheel-speed distance fallback on very short hops.
const odometerOf = d => ((d[0] << 16) | (d[1] << 8) | d[2]) / 10;
export const newTripId = () => globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
// What the trip log keeps beside the counters: wall-clock times (ms) and the peaks of the ride.
const TRIP_EXTRAS = () => ({ id: newTripId(), startedAt: null, lastActiveAt: null, movingS: 0, maxSpeed: 0, maxRpm: 0,
  maxLeanLeft: 0, maxLeanRight: 0, maxCoolant: null });
export class Trip {
  constructor(saved = {}) {
    Object.assign(this, { odoStart: null, odo: null, fuelL: 0, measuredKm: 0, measuredFuelL: null, wheelKm: 0, runS: 0 }, TRIP_EXTRAS(), saved);
    // Economy is measured km over the fuel burned on exactly those km. Older saved trips only have the total.
    if (this.measuredFuelL === null) this.measuredFuelL = this.measuredKm > 0 ? this.fuelL : 0;
    this.stretchFuelL = 0; // fuel since the last odometer tick
    this.lastSampleAt = null; // Wall clock of the previous sample(); never saved.
    this.speedEma = null;
    // Recover from stale high wheelKm saved by earlier uncalibrated/mis-decoded speed bugs.
    const odoDist = this.odo !== null && this.odoStart !== null ? Math.max(0, this.odo - this.odoStart) : null;
    if (odoDist !== null && this.wheelKm > Math.max(0.5, odoDist + 0.5)) {
      this.wheelKm = odoDist;
    } else if (odoDist === null && this.measuredKm < 0.3 && this.fuelL < 0.02 && this.wheelKm > 1) {
      this.wheelKm = 0;
    }
    this.lastFuelUs = null;  // Device clock; meaningless across sessions, never saved.
    this.fuelGap = true;     // fuel flow missed since the last odometer tick (new session or dropped link)
    this.lastWheelUs = null; // Device clock; meaningless across sessions, never saved.
  }
  observe(frames, fuelScale = DEFAULT_CALIBRATION.fuelScale, speedScale = null) {
    for (const f of frames) {
      if (f.extended || f.remote || f.data.length !== 8) continue;
      if (f.id === 0x540) {
        const lh = (f.data[1] | (f.data[2] << 8)) * fuelScale;
        const dt = this.lastFuelUs === null ? 0 : (f.us - this.lastFuelUs) / 1e6;
        if (dt > 0 && dt <= 1) {
          this.fuelL += lh * dt / 3600;
          this.stretchFuelL += lh * dt / 3600;
          if (lh > 0) this.runS += dt;
        }
        if (!(dt > 0 && dt <= 0.5)) this.fuelGap = true; // 25 a second: half a second without one is a dropped link
        this.lastFuelUs = f.us;
      } else if (f.id === 0x12e && speedScale) {
        const spd = ecuSpeedRaw(f.data) * speedScale;
        const dtH = this.lastWheelUs === null ? 0 : (f.us - this.lastWheelUs) / 3.6e9;
        if (dtH > 0 && dtH <= 1 / 3600 && spd >= 3 && spd <= 250) this.wheelKm += spd * dtH;
        this.lastWheelUs = f.us;
      } else if (f.id === 0x55a) {
        const odo = odometerOf(f.data);
        this.odoStart ??= odo;
        const step = this.odo === null ? 0 : odo - this.odo;
        const fuelLive = this.lastFuelUs !== null && f.us - this.lastFuelUs >= 0 && f.us - this.lastFuelUs < 2e6;
        // Distance ridden while fuel was not counted would make the economy too high: skip that stretch.
        if (step > 0 && step <= 1 && fuelLive && !this.fuelGap) {
          this.measuredKm += step;
          this.measuredFuelL += this.stretchFuelL;
        }
        if (step !== 0 || this.odo === null) { this.fuelGap = !fuelLive; this.stretchFuelL = 0; }
        this.odo = odo;
      }
    }
  }
  // Decoded telemetry, a few times a second, with the wall clock. The trip starts at the first sign of riding
  // (engine running or wheels turning) and remembers the last one, which is how an auto trip knows it has ended.
  sample(tel, now = Date.now(), leanCalibrated = true) {
    const gap = this.lastSampleAt === null ? 0 : (now - this.lastSampleAt) / 1000;
    const dt = gap > 0 && gap <= 2 ? gap : 0; // a longer gap is a disconnection, not riding time
    this.lastSampleAt = now;
    if (tel.rpm === undefined && tel.speed === undefined) return;
    const speed = tel.speed ?? 0;
    this.speedEma = this.speedEma === null || speed <= 0.05 ? speed : this.speedEma + (speed - this.speedEma) * 0.3;
    if ((tel.rpm ?? 0) > 0 || speed >= 3) { this.startedAt ??= now; this.lastActiveAt = now; }
    if (this.startedAt === null) return;
    if (speed >= 3) this.movingS += dt;
    if (this.speedEma <= 250) this.maxSpeed = Math.max(this.maxSpeed, this.speedEma);
    if (tel.rpm) this.maxRpm = Math.max(this.maxRpm, tel.rpm);
    if (leanCalibrated && Number.isFinite(tel.lean) && Math.abs(tel.lean) <= 65) {
      if (tel.lean < 0) this.maxLeanLeft = Math.max(this.maxLeanLeft, -tel.lean);
      else this.maxLeanRight = Math.max(this.maxLeanRight, tel.lean);
    }
    if (Number.isFinite(tel.coolant)) this.maxCoolant = Math.max(this.maxCoolant ?? -Infinity, tel.coolant);
  }
  reset() {
    Object.assign(this, { odoStart: this.odo, fuelL: 0, measuredKm: 0, measuredFuelL: 0, wheelKm: 0, runS: 0, stretchFuelL: 0 }, TRIP_EXTRAS());
    this.speedEma = null;
  }
  stats() {
    const ecoKm = this.measuredKm >= 0.3 ? this.measuredKm : (this.wheelKm >= 0.05 ? this.wheelKm : 0);
    const hasSample = this.fuelL >= 0.0045 && ecoKm > 0 && (this.measuredKm >= 0.2 || this.wheelKm >= 0.05);
    const distance = this.odo === null || this.odoStart === null ? (this.wheelKm > 0 ? this.wheelKm : null) : Math.max(0, this.odo - this.odoStart);
    const ecoFuel = ecoKm === this.measuredKm && this.measuredFuelL >= 0.0045 ? this.measuredFuelL : this.fuelL;
    const economy = hasSample ? Math.min(99.9, ecoKm / ecoFuel) : null;
    return {
      distance,
      fuelL: this.fuelL,
      economy,
      per100: economy ? 100 / economy : null,
      rate: this.runS >= 30 ? this.fuelL / (this.runS / 3600) : null,
      runS: this.runS,
      movingS: this.movingS,
      // Average speed while the wheels turn; engine-time average when the moving clock has too little to go on.
      avgSpeed: distance && this.movingS >= 60 ? distance / (this.movingS / 3600) : distance && this.runS >= 60 ? distance / (this.runS / 3600) : null,
      maxSpeed: this.maxSpeed, maxRpm: this.maxRpm, maxLeanLeft: this.maxLeanLeft, maxLeanRight: this.maxLeanRight, maxCoolant: this.maxCoolant,
      startedAt: this.startedAt, lastActiveAt: this.lastActiveAt, odoStart: this.odoStart, odoEnd: this.odo
    };
  }
  toJSON() {
    return { odoStart: this.odoStart, odo: this.odo, fuelL: this.fuelL, measuredKm: this.measuredKm, measuredFuelL: this.measuredFuelL, wheelKm: this.wheelKm, runS: this.runS,
      id: this.id, startedAt: this.startedAt, lastActiveAt: this.lastActiveAt, movingS: this.movingS, maxSpeed: this.maxSpeed,
      maxRpm: this.maxRpm, maxLeanLeft: this.maxLeanLeft, maxLeanRight: this.maxLeanRight, maxCoolant: this.maxCoolant };
  }
}

export class RearBrake {
  // 0x12F carries the lean angle, so the pedal is read from the brake light alone: light on and no front pressure.
  constructor() { this.reset(); }
  reset() { this.light = undefined; this.front = 0; this.on = false; }
  observe(frames) {
    for (const f of frames) {
      if (f.id !== 0x290 || f.extended || f.remote || f.data.length !== 8) continue;
      this.light = (f.data[3] & 0x0c) !== 0;
      this.front = be16(f.data, 0);
      this.on = this.light && this.front < BRAKE_NOISE_FLOOR;
    }
  }
  read() {
    if (this.light === undefined) return {};
    return { rearBrake: this.on, rearBrakePct: this.on ? 100 : 0 };
  }
}

// ---------------------------------------------------------------------------
// ID hunter: compare a still baseline with a capture taken while operating a control
// ---------------------------------------------------------------------------
const popcount = v => { let n = 0; for (; v; v &= v - 1) n++; return n; };

export class IdHunter {
  constructor() { this.reset(); }
  reset() { this.phases = { baseline: new Map(), action: new Map() }; this.phase = null; }
  begin(phase) { this.phases[phase] = new Map(); this.phase = phase; }
  end() { this.phase = null; }
  observe(frames) {
    if (!this.phase) return;
    const table = this.phases[this.phase];
    for (const f of frames) {
      if (f.remote) continue;
      const key = frameKey(f);
      let entry = table.get(key);
      if (!entry) table.set(key, entry = { id: f.id, extended: f.extended, frames: 0, bytes: [] });
      entry.frames += f.count ?? 1;
      f.data.forEach((byte, i) => {
        const b = entry.bytes[i] ??= { last: byte, first: byte, min: byte, max: byte, toggled: 0, transitions: 0, values: new Set() };
        if (byte !== b.last) { b.toggled |= byte ^ b.last; b.transitions++; }
        b.last = byte; b.min = Math.min(b.min, byte); b.max = Math.max(b.max, byte);
        if (b.values.size < 64) b.values.add(byte);
      });
    }
  }
  results(limit = 20) {
    const out = [];
    for (const [key, act] of this.phases.action) {
      const base = this.phases.baseline.get(key);
      if (!base) {
        out.push({ key, id: act.id, extended: act.extended, byte: null, mask: null, kind: 'new-id', score: 50,
          detail: 'Only present while you operated the control' });
        continue;
      }
      act.bytes.forEach((a, i) => {
        const b = base.bytes[i];
        if (!b) return;
        const fresh = a.toggled & ~b.toggled;
        const baseStill = b.toggled === 0;
        if (fresh) {
          const bits = popcount(fresh);
          // Few fresh bits that flipped repeatedly while the byte was still at rest: a switch.
          const score = (baseStill ? 40 : 15) + Math.min(a.transitions, 20) * 2 + (bits <= 2 ? 20 : 0);
          out.push({ key, id: act.id, extended: act.extended, byte: i, mask: bits <= 2 ? fresh : null, kind: bits <= 2 ? 'switch' : 'value',
            score, transitions: a.transitions, range: [a.min, a.max], baseRange: [b.min, b.max],
            detail: bits <= 2 ? `Bit ${maskLabel(fresh)} flipped ${a.transitions}× and was steady when still`
              : `Moved ${hex(a.min, 2)}-${hex(a.max, 2)}; at rest ${hex(b.min, 2)}-${hex(b.max, 2)}` });
        } else if (baseStill && a.toggled === 0 && a.last !== b.last) {
          // Held for the whole action phase: one steady value in each phase.
          const diff = a.last ^ b.last;
          out.push({ key, id: act.id, extended: act.extended, byte: i, mask: popcount(diff) <= 2 ? diff : null, kind: 'held', score: 45,
            transitions: 0, range: [a.min, a.max], baseRange: [b.min, b.max],
            detail: `Steady ${hex(b.last, 2)} at rest, steady ${hex(a.last, 2)} while held` });
        }
      });
    }
    return out.sort((x, y) => y.score - x.score).slice(0, limit);
  }
}

export const maskLabel = mask => `0x${hex(mask, 2)}`;

// ---------------------------------------------------------------------------
// Demo traffic for the preview (`?demo=1`). Same layout as the KTM map above,
// plus invented IDs 0x2A0 / 0x3C1 so the ID hunter has something to find.
// ---------------------------------------------------------------------------
export function demoFrames(sim, timeUs) {
  const f = (id, data) => ({ id, extended: false, remote: false, dlc: 8, us: timeUs, count: 1, data });
  const gear = sim.gear === 'N' ? 0 : Number(sim.gear);
  const front = Math.round(sim.speed / DEFAULT_CALIBRATION.speedScale);
  const rear = Math.round(sim.speed * 1.02 / DEFAULT_CALIBRATION.speedScale);
  const lean = Math.round(sim.lean / DEFAULT_CALIBRATION.leanScale) & 0xfff;
  const tilt = Math.round(sim.tilt) & 0xfff;
  const coolant = Math.round(sim.coolant * 10);
  const tick = Math.floor(timeUs / 20000) % 6;
  const lean12f = (Math.round(sim.lean / DEFAULT_CALIBRATION.leanScale) << 4) & 0xffff;
  const fuel = sim.rpm > 0 ? Math.round(14 + sim.rpm / 1000 * 3 + sim.throttle * 0.4) : 0;
  const odo = Math.round((sim.odo ?? 2143) * 10);
  const frontS = Math.round(front * 0.7), rearS = Math.round(rear * 0.7);
  return [
    f(0x120, [sim.rpm >> 8, sim.rpm & 0xff, Math.round(sim.throttle * 2.53), sim.killRun ? 0x08 : 0, sim.map, 0, 0, 0x30 + tick * 0x20]),
    f(0x129, [(gear << 4) | (sim.clutch ? 0x08 : 0), 0, 0, 0, 0, 0, 0, 0x20 + tick * 0x20]),
    f(0x12a, [0x10, sim.map === 1 ? 0x18 : 0x28, 0x10, 0, sim.map === 1 ? 0 : 0x20, 0x48, 0x02, 0x3f + tick * 0x20]),
    f(0x12d, [(front >> 4) & 0xff, ((front & 0x0f) << 4) | ((rear >> 8) & 0x0f), rear & 0xff, 0, Math.min(255, Math.max(0, Math.round(1.8 * (front - 10)))), 0, Math.min(255, Math.max(0, Math.round(1.8 * (rear - 10)))), 0x35 + tick * 0x20]),
    f(0x12e, [(frontS >> 4) & 0xff, ((frontS & 0x0f) << 4) | ((rearS >> 8) & 0x0f), rearS & 0xff, 0, 0, 0, 0xc0, 0x2e + tick * 0x20]),
    f(0x12b, [front >> 8, front & 0xff, rear >> 8, rear & 0xff, 0, tilt >> 4, ((tilt & 0x0f) << 4) | (lean >> 8), lean & 0xff]),
    f(0x290, [sim.brake >> 8, sim.brake & 0xff, 0, sim.brake > 1000 || sim.rearBrake ? 0x0e : 0x02, 0, 0, 0, 0]),
    f(0x12f, [lean12f >> 8, lean12f & 0xff, 0, 0x20, 0, 0, 0, tick]),
    f(0x450, [0, 0x3e, 0x80 | (sim.tcButton ? 1 : 0), sim.map === 1 ? 0x02 : 0x01, 0x08, 0, 0x59, 0]),
    f(0x128, [0x13, 0x88, sim.throttle > 0 ? 0x02 : 0x03, 0, 0, 0, 0, 0x37 + tick * 0x20]),
    f(0x541, [sim.quickshifter === false ? 0x00 : 0x04, 0, 0x08, 0, 0x3b, 0x03, 0xbe, 0]),
    f(0x540, [0x00, fuel & 0xff, fuel >> 8, sim.standUp ? 0x11 : 0x10, 0, coolant >> 8, coolant & 0xff, 0]),
    f(0x2a0, [0x40, (sim.indicatorLeft ? 0x01 : 0) | (sim.indicatorRight ? 0x02 : 0), 0, sim.highBeam ? 0x80 : 0, 0, 0, 0, tick]),
    f(0x3c1, [0x17, 0x5e, sim.fuel, 0, 0x0c, 0x80, 0, 0]),
    f(0x55a, [odo >> 16, (odo >> 8) & 0xff, odo & 0xff, 0, 0, 0, 0, 0])
  ];
}

// ---------------------------------------------------------------------------
// Bike Test Lab: multi-step snapshot, counter-filtering diff, and report export
// ---------------------------------------------------------------------------
export function summarizeCanWindow(frames) {
  const ids = {};
  let minUs = Infinity, maxUs = -Infinity;

  for (const frame of frames || []) {
    if (!frame) continue;
    if (frame.us < minUs) minUs = frame.us;
    if (frame.us > maxUs) maxUs = frame.us;

    const key = frameKey(frame);
    const data = frame.remote ? [] : (frame.data || []);
    const payloadHex = data.map(b => hex(b, 2)).join(' ');
    let entry = ids[key];

    if (!entry) {
      entry = {
        key,
        id: frame.id,
        idHex: idLabel(frame.id, frame.extended),
        extended: !!frame.extended,
        remote: !!frame.remote,
        dlc: frame.dlc,
        count: 0,
        firstUs: frame.us,
        lastUs: frame.us,
        firstData: [...data],
        lastData: [...data],
        minBytes: [...data],
        maxBytes: [...data],
        changingBytes: data.map(() => false),
        distinctPayloads: []
      };
      entry._distinctMap = new Map();
      ids[key] = entry;
    }

    entry.count += frame.count ?? 1;
    entry.lastUs = frame.us;
    for (let i = 0; i < data.length; i++) {
      if (i >= entry.lastData.length) {
        entry.firstData.push(data[i]);
        entry.lastData.push(data[i]);
        entry.minBytes.push(data[i]);
        entry.maxBytes.push(data[i]);
        entry.changingBytes.push(false);
      } else {
        if (data[i] !== entry.firstData[i]) entry.changingBytes[i] = true;
        if (data[i] < entry.minBytes[i]) entry.minBytes[i] = data[i];
        if (data[i] > entry.maxBytes[i]) entry.maxBytes[i] = data[i];
        entry.lastData[i] = data[i];
      }
    }

    const existing = entry._distinctMap.get(payloadHex);
    if (existing) {
      existing.count += frame.count ?? 1;
      existing.lastUs = frame.us;
    } else if (entry._distinctMap.size < 24) {
      const record = { hex: payloadHex, bytes: [...data], count: frame.count ?? 1, firstUs: frame.us, lastUs: frame.us };
      entry._distinctMap.set(payloadHex, record);
      entry.distinctPayloads.push(record);
    }
  }

  for (const entry of Object.values(ids)) delete entry._distinctMap;

  return {
    totalFrames: (frames || []).reduce((n, f) => n + (f?.count ?? 1), 0),
    durationMs: Number.isFinite(minUs) && maxUs >= minUs ? Math.round((maxUs - minUs) / 1000) : 0,
    uniqueIds: Object.keys(ids).length,
    ids
  };
}

export function diffWindowAgainstBaseline(baselineSummary, stepSummary) {
  const baseIds = baselineSummary?.ids || {};
  const stepIds = stepSummary?.ids || {};
  const diffs = [];

  for (const [key, step] of Object.entries(stepIds)) {
    if (step.remote) continue;
    const base = baseIds[key];

    if (!base) {
      diffs.push({
        key,
        id: step.id,
        idHex: step.idHex,
        extended: step.extended,
        status: 'new_id',
        score: 1000,
        baseData: [],
        peakData: step.lastData,
        byteChanges: step.lastData.map((val, i) => ({
          index: i, baseVal: null, peakVal: val, diffMask: 0xff, baseQuiet: true, kind: 'new_id'
        }))
      });
      continue;
    }

    const byteCount = Math.max(base.lastData.length, step.lastData.length);
    const diffMasks = new Array(byteCount).fill(0);
    let peakPayload = step.lastData;
    let bestScore = -1;

    const candidates = step.distinctPayloads?.length ? step.distinctPayloads : [{ bytes: step.lastData }];
    for (const candidate of candidates) {
      let cleanHits = 0, anyHits = 0;
      for (let i = 0; i < byteCount; i++) {
        const xor = (base.lastData[i] ?? 0) ^ (candidate.bytes[i] ?? 0);
        diffMasks[i] |= xor;
        if (xor !== 0) {
          anyHits++;
          if (!base.changingBytes[i]) cleanHits++;
        }
      }
      const score = cleanHits * 100 + anyHits;
      if (score > bestScore) { bestScore = score; peakPayload = candidate.bytes; }
    }

    const byteChanges = [];
    let cleanCount = 0, shiftCount = 0;

    for (let i = 0; i < byteCount; i++) {
      const baseQuiet = !base.changingBytes[i];
      const bVal = base.lastData[i] ?? 0;
      const pVal = peakPayload[i] ?? 0;
      const mask = diffMasks[i];
      const rangeShifted = !baseQuiet && (
        (step.minBytes[i] ?? 0) < (base.minBytes[i] ?? 0) ||
        (step.maxBytes[i] ?? 0) > (base.maxBytes[i] ?? 0)
      );

      if (baseQuiet && mask !== 0) {
        cleanCount++;
        byteChanges.push({ index: i, baseVal: bVal, peakVal: pVal, diffMask: mask, baseQuiet: true, kind: 'clean' });
      } else if (rangeShifted) {
        shiftCount++;
        byteChanges.push({
          index: i, baseVal: bVal, peakVal: pVal,
          baseMin: base.minBytes[i], baseMax: base.maxBytes[i],
          stepMin: step.minBytes[i], stepMax: step.maxBytes[i],
          diffMask: mask, baseQuiet: false, kind: 'range_shift'
        });
      }
    }

    if (cleanCount > 0 || shiftCount > 0) {
      diffs.push({
        key, id: step.id, idHex: step.idHex, extended: step.extended,
        status: cleanCount > 0 ? 'clean_change' : 'range_shift',
        score: cleanCount * 100 + shiftCount * 10,
        baseData: base.lastData, peakData: peakPayload, byteChanges
      });
    }
  }

  for (const [key, base] of Object.entries(baseIds)) {
    if (!stepIds[key]) {
      diffs.push({
        key, id: base.id, idHex: base.idHex, extended: base.extended,
        status: 'missing_id', score: 50, baseData: base.lastData, peakData: [], byteChanges: []
      });
    }
  }

  return diffs.sort((a, b) => b.score - a.score || a.id - b.id);
}

export function buildBikeTestReport({ status, calibration, baseline, steps }) {
  return {
    format: 'adv390-bike-test-v1',
    createdAt: new Date().toISOString(),
    device: status ? {
      bitrate: status.bitrate,
      mode: status.mode,
      running: status.running,
      received: status.received,
      driverMissed: status.driverMissed,
      driverOverruns: status.driverOverruns,
      busErrors: status.busErrors,
      linkDropped: status.linkDropped,
      rawSkipped: status.rawSkipped
    } : null,
    calibration: calibration || null,
    baseline: baseline || null,
    steps: (steps || []).map(step => ({
      id: step.id,
      label: step.label,
      action: step.action,
      dash: step.dash || {},
      durationMs: step.durationMs,
      totalFrames: step.summary?.totalFrames || 0,
      diffs: step.diffs || [],
      summary: step.summary || null
    }))
  };
}

import { Trip, AutoSpeedCalibrator, AUTO_SPEED_MIN_KM, RearBrake, BLE, commands, crc32, otaCommands, createClock, parseFramePacket, encodeFramePacket, hex, idLabel, frameKey, CaptureStore,
  decodeSignal, validateSignal, toCsv, KTM_MAP, DEFAULT_CALIBRATION, sanitizeCalibration, decodeKtm, IdHunter, maskLabel, demoFrames } from './core.mjs';
import { TRIP_KINDS, AUTO_TRIP_GAP_MS, autoTripEnded, worthLogging, tripRecord, acceptFix, routePath, toGpx } from './triplog.mjs';
import { TripStore, TripSync } from './tripstore.mjs';
import { DESIGNS, DESIGN_DEFAULT, DESIGN_THUMBS, drawDesign } from './designs.mjs';

const $ = id => document.getElementById(id);
const demo = new URLSearchParams(location.search).has('demo');

// Demo data must never touch the real bike's trips, calibration or saved signals.
const scope = demo ? '-demo' : '';
const keys = { signals: `adv390-signals-v1${scope}`, calibration: `adv390-calibration-v1${scope}`, autoSpeed: `adv390-autospeed-v3${scope}`, theme: 'adv390-theme', tiles: 'adv390-tiles-v2', shift: 'adv390-shift-v1', palette: 'adv390-palette-v1', hideKnown: 'adv390-hide-known-v1', trips: `adv390-trips-v1${scope}`,
  autoTrip: `adv390-autotrip-v1${scope}`, sync: 'adv390-sync-v1', gps: 'adv390-gps-v1', design: 'adv390-design-v1' };
const load = (key, fallback) => { try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; } };
const save = (key, value) => { try { localStorage.setItem(key, JSON.stringify(value)); } catch { notice('Browser storage is unavailable; settings last until you close this page.'); } };

const store = new CaptureStore();
const hunter = new IdHunter();
const clock = createClock();
const rearBrake = new RearBrake();
const telemetry = () => {
  const tel = decodeKtm(rows(), calibration, deviceNow());
  return tel.brakeLight === undefined ? tel : { ...tel, ...rearBrake.read() };
};
let signals = load(keys.signals, []).flatMap(s => { try { return [validateSignal(s)]; } catch { return []; } });
let calibration = sanitizeCalibration(load(keys.calibration, {}));
// One-time repairs of settings saved by older versions:
// - the old odometer self-calibration counted distance ridden while the link was down and learned a speed scale twice
//   too high; it starts again (adv390-autospeed-v2) from the known 1/16 km/h per step;
// - the unit's Settings only offered "Tank holds", so a fuel-left figure (6 L) was saved as the tank size.
// - speed now comes from the ECU's vehicle speed (0x12E), whose steps differ from the 0x12D wheel steps the old
//   scale (and the old self-calibration) was for: both start again.
if (calibration.speedSource !== 'ecu') {
  calibration = { ...calibration, speedScale: DEFAULT_CALIBRATION.speedScale, speedCalibrated: false, speedAuto: false,
    speedManual: false, speedSource: 'ecu' };
  for (const v of ['v1', 'v2']) localStorage.removeItem(keys.autoSpeed.replace('-v3', `-${v}`));
  save(keys.calibration, calibration);
}
if (calibration.tankL < 8 && !calibration.fuelBase) {
  calibration = { ...calibration, tankL: DEFAULT_CALIBRATION.tankL, fuelBase: { left: calibration.tankL, used: null } };
  save(keys.calibration, calibration);
}
if (demo) calibration.leanCalibrated = true; // generated lean is already in degrees
const autoSpeed = new AutoSpeedCalibrator(load(keys.autoSpeed, {}));
const trips = [0, 1].map(i => new Trip(load(keys.trips, [])[i] ?? {}));
// The auto trip exists only while riding: it starts when the engine runs and is filed in the log once the bike has
// been still for AUTO_TRIP_GAP_MS. Null in between.
let autoTrip = (saved => (saved ? new Trip(saved) : null))(load(keys.autoTrip, null));
let status = null, previousStatus = null, bootId = null, rate = 0;
let link = 'idle'; // idle | connecting | connected | reconnecting
let paused = false, frozenRows = null, view = 'ride';
let lastDeviceUs = 0, lastPacketAt = 0, lastAutoCalSave = 0, lastTripSample = 0;
let engineRunning = false, keysTimer = 0;
let lastStartPressAt = -Infinity; // The bus stays up while cranking; 0x120 D3 bit 0x10 shows the start button.

// A notice shows for a few seconds (longer ones a little longer) and then goes; a tap closes it sooner.
let noticeTimer = 0;
function notice(text) {
  clearTimeout(noticeTimer);
  $('notice').hidden = !text;
  $('notice').textContent = text || '';
  if (text) noticeTimer = setTimeout(() => notice(''), Math.min(8000, 3000 + text.length * 40));
}
$('notice').addEventListener('click', () => notice(''));

// ===========================================================================
// Transports: Web Bluetooth, and generated demo traffic with the same packets
// ===========================================================================
class BleTransport {
  constructor(handlers) { this.h = handlers; this.chain = Promise.resolve(); this.wanted = false; }
  queue(op) { // Web Bluetooth allows one GATT operation at a time.
    const next = this.chain.catch(() => {}).then(op);
    this.chain = next;
    return next;
  }
  async connect() {
    this.device = await navigator.bluetooth.requestDevice({
      filters: [{ services: [BLE.service] }, { namePrefix: BLE.name }], optionalServices: [BLE.service] });
    this.device.addEventListener('gattserverdisconnected', () => this.lost());
    this.wanted = true;
    await this.open();
  }
  async open() {
    this.h.state('connecting');
    const server = await this.device.gatt.connect();
    const service = await server.getPrimaryService(BLE.service);
    [this.frames, this.status, this.control] = await Promise.all([BLE.frames, BLE.status, BLE.control].map(u => service.getCharacteristic(u)));
    this.ota = await service.getCharacteristic(BLE.ota).catch(() => null);
    this.frames.addEventListener('characteristicvaluechanged', e => {
      const v = e.target.value;
      this.h.packet(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
    });
    await this.frames.startNotifications();
    this.retries = 0;
    this.h.state('connected');
    await this.readStatus();
    clearInterval(this.timer);
    this.timer = setInterval(() => this.readStatus(), 1000);
  }
  async flashOta(bytes, onProgress) {
    if (!this.ota) throw Error('Reader firmware does not support BLE OTA yet. Flash once via USB.');
    clearInterval(this.timer);
    const waiters = [];
    const onOtaMsg = e => {
      const v = e.target.value;
      const arr = new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
      for (let i = 0; i < waiters.length; i++) {
        if (waiters[i].pred(arr)) {
          const [w] = waiters.splice(i, 1);
          clearTimeout(w.t);
          w.resolve(arr);
          break;
        }
      }
    };
    const waitFor = (pred, ms = 10000) => new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        const idx = waiters.findIndex(x => x.resolve === resolve);
        if (idx >= 0) waiters.splice(idx, 1);
        reject(Error('BLE OTA timeout waiting for reader'));
      }, ms);
      waiters.push({ pred, resolve, t });
    });

    this.ota.addEventListener('characteristicvaluechanged', onOtaMsg);
    try {
      await this.ota.startNotifications();
      const crc = crc32(bytes);
      const beginP = waitFor(a => a[0] === 0x80 || a[0] === 0x83);
      await this.queue(() => this.ota.writeValueWithResponse(otaCommands.begin(bytes.length, crc)));
      const beginRsp = await beginP;
      if (beginRsp[0] === 0x83 || beginRsp[1] !== 0) throw Error(`OTA rejected (code ${beginRsp[1]})`);
      const maxChunk = Math.max(15, Math.min(240, new DataView(beginRsp.buffer).getUint32(2, true) || 200));

      let offset = 0;
      while (offset < bytes.length) {
        const end = Math.min(bytes.length, offset + maxChunk);
        const ackP = waitFor(a => a[0] === 0x81 || a[0] === 0x83);
        const pkt = otaCommands.data(offset, bytes.subarray(offset, end));
        if (this.ota.writeValueWithoutResponse) await this.queue(() => this.ota.writeValueWithoutResponse(pkt));
        else await this.queue(() => this.ota.writeValueWithResponse(pkt));
        const rsp = await ackP;
        if (rsp[0] === 0x83) throw Error(`OTA write error (code ${rsp[1]})`);
        const nextOffset = new DataView(rsp.buffer).getUint32(1, true);
        if (nextOffset === offset) throw Error('OTA offset stalled');
        offset = nextOffset;
        onProgress?.(offset, bytes.length);
      }

      const doneP = waitFor(a => a[0] === 0x82 || a[0] === 0x83, 15000);
      await this.queue(() => this.ota.writeValueWithResponse(otaCommands.finish()));
      const done = await doneP;
      if (done[0] === 0x83 || done[1] !== 0) throw Error(`OTA verification failed (code ${done[1]})`);
    } catch (err) {
      await this.queue(() => this.ota.writeValueWithResponse(otaCommands.abort())).catch(() => {});
      throw err;
    } finally {
      this.ota.removeEventListener('characteristicvaluechanged', onOtaMsg);
      this.timer = setInterval(() => this.readStatus(), 1000);
    }
  }
  async readStatus() {
    try {
      const value = await this.queue(() => this.status.readValue());
      this.h.status(JSON.parse(new TextDecoder().decode(value)));
    } catch {}
  }
  send(bytes) { return this.queue(() => this.control.writeValueWithResponse(bytes)).then(() => this.readStatus()); }
  lost() {
    clearInterval(this.timer);
    if (!this.wanted) { this.h.state('idle'); return; }
    this.h.state('reconnecting');
    // The reader reboots in about a second if it loses power (e.g. bike USB socket while cranking).
    const wait = Math.min(10000, 500 * 2 ** (this.retries = (this.retries || 0) + 1) / 2);
    setTimeout(() => this.open().catch(() => this.lost()), wait);
  }
  disconnect() { this.wanted = false; this.device?.gatt.disconnect(); }
}

// iPhone app: Safari has no Web Bluetooth, so the Capacitor build bundles a native BLE plugin as window.NativeBle.
class NativeBleTransport {
  constructor(handlers) { this.h = handlers; this.wanted = false; this.retries = 0; }
  async connect() {
    const ble = window.NativeBle;
    await ble.initialize();
    this.id = (await ble.requestDevice({ services: [BLE.service], namePrefix: BLE.name })).deviceId;
    this.wanted = true;
    await this.open();
  }
  async open() {
    const ble = window.NativeBle;
    this.h.state('connecting');
    await ble.connect(this.id, () => this.lost());
    await ble.startNotifications(this.id, BLE.service, BLE.frames, v => this.h.packet(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)));
    this.retries = 0;
    this.h.state('connected');
    await this.readStatus();
    clearInterval(this.timer);
    this.timer = setInterval(() => this.readStatus(), 5000); // every 5 s: less for the busy radio to carry
  }
  async readStatus() {
    try { this.h.status(JSON.parse(new TextDecoder().decode(await window.NativeBle.read(this.id, BLE.service, BLE.status)))); } catch {}
  }
  async send(bytes) {
    await window.NativeBle.write(this.id, BLE.service, BLE.control, new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    return this.readStatus();
  }
  lost() {
    clearInterval(this.timer);
    if (!this.wanted) { this.h.state('idle'); return; }
    this.h.state('reconnecting');
    // Quick retries: when Android restarts Bluetooth the reader is back within seconds. One retry pending at a time.
    const wait = Math.min(3000, 500 * 2 ** (this.retries = this.retries + 1) / 2);
    clearTimeout(this.retry);
    this.retry = setTimeout(() => this.open().catch(() => this.lost()), wait);
  }
  disconnect() { this.wanted = false; window.NativeBle.disconnect(this.id).catch(() => {}).finally(() => this.lost()); }
}

class DemoTransport {
  constructor(handlers) {
    this.h = handlers;
    this.sim = { rpm: 1350, throttle: 0, gear: 'N', clutch: false, speed: 0, lean: 0, tilt: 2, coolant: 42, brake: 0, killRun: true,
      map: 0, standUp: true, tcButton: false, indicatorLeft: false, indicatorRight: false, highBeam: false, fuel: 0x9c };
    this.state = { running: true, bitrate: 500000, mode: 'changes', received: 0, start: performance.now() };
    this.held = null;
    this.scene = new URLSearchParams(location.search).get('demo');
  }
  connect() {
    this.h.state('connected');
    this.timer = setInterval(() => this.tick(), 40);
    return Promise.resolve();
  }
  tick() {
    const t = (performance.now() - this.state.start) / 1000, s = this.sim;
    const cycle = t % 24;
    const gears = [0, 1, 2, 3, 4, 5, 6];
    const g = cycle < 2 ? 0 : Math.min(6, 1 + Math.floor((cycle - 2) / 3.2));
    const within = ((cycle - 2) % 3.2) / 3.2;
    s.gear = gears[g] === 0 ? 'N' : String(gears[g]);
    s.clutch = g > 0 && within < 0.06;
    s.rpm = g === 0 ? 1350 + Math.round(Math.random() * 30) : Math.round(4200 + within * 4800);
    s.throttle = g === 0 ? 0 : Math.round(25 + within * 60);
    s.speed = g === 0 ? 0 : (s.rpm / 1000) * [0, 4.4, 6.9, 9.3, 11.4, 13.3, 15][g];
    s.lean = Math.sin(t / 2.3) * 28;
    s.odo = (s.odo ?? 2143) + s.speed * 0.04 / 3600;
    s.coolant = Math.min(88, 42 + t * 1.5);
    s.brake = cycle > 22 ? 15000 : Math.round(Math.random() * 3) * 16;
    s.rearBrake = cycle > 21.5 || (cycle > 9 && cycle < 10.5);
    s.standUp = t > 1.5;
    // The ID hunter's demo: the selected control only moves while "Record with control" runs.
    const blink = Math.floor(t * 1.5) % 2 === 0;
    s.indicatorLeft = this.held === 'indicator-left' && blink;
    s.indicatorRight = this.held === 'indicator-right' && blink;
    s.highBeam = this.held === 'high-beam';
    s.tcButton = this.held === 'other' && blink;
    const scene = this.scene;
    if (scene === 'kill' || scene === 'off') Object.assign(s, { rpm: 0, throttle: 0, speed: 0, gear: 'N', clutch: false, killRun: scene === 'off', standUp: false });
    if (scene === 'rain') s.map = 2;
    if (scene === 'offroad') s.map = 1;
    if (scene === 'modes') s.map = [0, 2, 1][Math.floor(t / 6) % 3];
    if (scene === 'hot') s.coolant = 108;
    if (scene === 'stand') s.standUp = false;
    if (scene === 'qsoff') s.quickshifter = false;
    if (!this.state.running) return;
    const frames = demoFrames(s, Math.round(t * 1e6));
    frames.forEach(f => { f.count = this.state.mode === 'raw' ? 1 : 2; });
    this.state.received += frames.length * 2;
    this.h.packet(encodeFramePacket(frames));
    if (Math.floor(t * 25) % 25 === 0) this.h.status(this.statusJson(t));
  }
  statusJson(t) {
    const st = this.state;
    return { bootId: 'demo', running: st.running, bitrate: st.bitrate, mode: st.mode, received: st.received,
      lastFrameUs: Math.round(t * 1e6), uptimeUs: Math.round(t * 1e6), ids: 9, idOverflow: 0, driverMissed: 0,
      driverOverruns: 0, busErrors: 0, linkDropped: 0, rawSkipped: 0, error: '', freeHeap: 182000 };
  }
  send(bytes) {
    if (bytes[0] === 0x01) Object.assign(this.state, { running: true, bitrate: bytes[1] | bytes[2] << 8 | bytes[3] << 16 | bytes[4] << 24 });
    if (bytes[0] === 0x02) this.state.running = false;
    if (bytes[0] === 0x03) this.state.mode = bytes[1] ? 'raw' : 'changes';
    this.h.status(this.statusJson((performance.now() - this.state.start) / 1000));
    return Promise.resolve();
  }
  disconnect() { clearInterval(this.timer); this.h.state('idle'); }
}

const handlers = {
  state(next) {
    link = next;
    const text = { idle: 'Not connected', connecting: 'Connecting…', connected: demo ? 'Demo data' : 'Connected', reconnecting: 'Signal lost, reconnecting…' }[next];
    $('link-text').textContent = text;
    $('link-dot').dataset.state = next;
    $('link-dot').querySelector('use').setAttribute('href', `#i-${next === 'connected' ? 'bluetooth-connected' : next === 'reconnecting' ? 'bluetooth-slash' : 'bluetooth'}`);
    $('connect-text').textContent = next === 'idle' ? (demo ? 'Start demo' : 'Connect') : 'Disconnect';
    if (next === 'connected') keepAwake();
    syncControls();
    syncGps();
  },
  packet(bytes) {
    let frames;
    try { frames = parseFramePacket(bytes, clock); } catch { return; }
    if (!frames.length) return;
    lastDeviceUs = frames[frames.length - 1].us;
    lastPacketAt = performance.now();
    store.ingest(frames);
    hunter.observe(frames);
    rearBrake.observe(frames);
    autoSpeed.observe(frames);
    // Speed is fixed at the scale learned on the 2026-12-13 ride (0.1215 km/h per step over 6.9 km); the
    // odometer self-calibration only reports now, so the speed never wanders at the start of a ride.
    const nextScale = null;
    if (nextScale !== null) {
      const firstLock = !calibration.speedCalibrated;
      calibration = { ...calibration, speedScale: nextScale, speedCalibrated: true, speedAuto: true };
      const nowMs = performance.now();
      if (firstLock || nowMs - lastAutoCalSave > 10000) {
        save(keys.calibration, calibration);
        save(keys.autoSpeed, autoSpeed);
        lastAutoCalSave = nowMs;
      }
      if (firstLock) notice(`Speed auto-calibrated from odometer (scale ${nextScale.toPrecision(4)}).`);
    }
    trips.forEach(trip => trip.observe(frames, calibration.fuelScale, calibration.speedScale));
    autoTrip?.observe(frames, calibration.fuelScale, calibration.speedScale);
    const now = Date.now();
    if (now - lastTripSample >= 250) { lastTripSample = now; sampleTrips(now); }
  },
  status(next) {
    if (bootId && next.bootId !== bootId) {
      store.clear(); clock.reset(); rearBrake.reset();
      notice('The reader restarted. Capture starts fresh.');
    }
    bootId = next.bootId;
    if (previousStatus && next.uptimeUs > previousStatus.uptimeUs)
      rate = Math.max(0, Math.round((next.received - previousStatus.received) * 1e6 / (next.uptimeUs - previousStatus.uptimeUs)));
    previousStatus = status = next;
    if (!$('bitrate').dataset.edited) $('bitrate').value = String(next.bitrate);
    $('stream-mode').value = next.mode;
    syncControls();
  }
};

const nativeApp = !!window.NativeBle;
const isIOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const transport = demo ? new DemoTransport(handlers) : nativeApp ? new NativeBleTransport(handlers) : new BleTransport(handlers);

async function toggleConnection() {
  if (link !== 'idle') { transport.disconnect(); return; }
  if (!demo && !nativeApp && !navigator.bluetooth) {
    notice(!window.isSecureContext
      ? 'Bluetooth only works on https:// or localhost pages. Open the dashboard from its https address.'
      : isIOS
        ? 'iOS blocks Web Bluetooth in every browser — Safari, Chrome and Edge included. That is an Apple restriction, not a setting here. Install the free Bluefy browser from the App Store and open this page there to connect.'
        : 'This browser has no Bluetooth access. Use Chrome or Edge on Android, Windows, macOS or Linux.');
    return;
  }
  try {
    if (!demo) notice('');
    await transport.connect();
  } catch (err) {
    handlers.state('idle');
    if (err?.name !== 'NotFoundError') notice(`Could not connect: ${err?.message || err}. Check the reader is powered and within a few metres.`);
  }
}

let wakeLock = null;
async function keepAwake() {
  if (window.Capacitor?.Plugins?.KeepAwake) { window.Capacitor.Plugins.KeepAwake.keepAwake().catch(() => {}); return; }
  try { if (!wakeLock && navigator.wakeLock && document.visibilityState === 'visible') {
    wakeLock = await navigator.wakeLock.request('screen');
    wakeLock.addEventListener('release', () => { wakeLock = null; });
  } } catch {}
}
document.addEventListener('visibilitychange', () => { if (link === 'connected') keepAwake(); });

// Device time "now", extrapolated from the newest frame. Used to age values.
const deviceNow = () => lastPacketAt ? lastDeviceUs + (performance.now() - lastPacketAt) * 1000 : null;
const rows = () => (paused && frozenRows) || store.rows;

// ===========================================================================
// Ride
// ===========================================================================
const REV_MAX = 12000, REV_WARN = 9000;

// Programmable two-stage shift light, like the KTM: an orange frame from stage 1, the whole screen orange from stage 2.
const SHIFT_DEFAULT = { on: true, stage1: 8000, stage2: 8800 }, SHIFT_TEST_MS = 4000;
let shift = { ...SHIFT_DEFAULT, ...load(keys.shift, {}) };
let shiftTestUntil = 0;

// Cluster colour themes. Each ride mode has its own; the defaults follow the bike's mode colours.
const PALETTES = [
  { id: 'orange', name: 'KTM orange' }, { id: 'blue', name: 'Rain blue' }, { id: 'yellow', name: 'Rally yellow' },
  { id: 'red', name: 'Race red' }, { id: 'green', name: 'Lime' }, { id: 'teal', name: 'Teal' },
  { id: 'violet', name: 'Violet' }, { id: 'white', name: 'Mono white' }
];
const PALETTE_DEFAULT = { Street: 'orange', Rain: 'blue', Offroad: 'yellow' };
let palettes = { ...PALETTE_DEFAULT, ...load(keys.palette, {}) };
// Each ride mode has a design (the graphics) and a palette (the colours). A mode the dashboard does not know uses Street's.
let designs = { ...DESIGN_DEFAULT, ...load(keys.design, {}) };
const lookMode = () => (PALETTE_DEFAULT[$('view-ride').dataset.mode] ? $('view-ride').dataset.mode : 'Street');
const designOf = mode => (DESIGNS.some(d => d.id === designs[mode]) ? designs[mode] : DESIGN_DEFAULT[mode] ?? 'street');
function applyLook() {
  const cluster = $('view-ride'), mode = lookMode();
  cluster.dataset.palette = palettes[mode] ?? palettes.Street;
  const design = designOf(mode);
  if (cluster.dataset.design === design) return;
  cluster.dataset.design = design;
  cluster.classList.toggle('drawn', !!DESIGNS.find(d => d.id === design)?.drawn);
  rideEls = null;
  requestAnimationFrame(fitScreens);
}
function shiftStage(rpm) {
  const now = performance.now();
  if (now < shiftTestUntil) return now < shiftTestUntil - SHIFT_TEST_MS / 2 ? 1 : 2;
  if (!shift.on || !rpm) return 0;
  return rpm >= shift.stage2 ? 2 : rpm >= shift.stage1 ? 1 : 0;
}
const COOL_MIN = 40, COOL_MAX = 120, COOL_HOT = 105;
const clamp01 = x => Math.max(0, Math.min(1, x));
// Fuel left is an estimate until the tank sender is found on the bus: tank size minus what Trip 2 has counted since the
// last brim fill-up (the fuel calibration asks the rider to reset Trip 2 there).
const FUEL_LOW = 0.15;
const tankL = () => calibration.tankL ?? DEFAULT_CALIBRATION.tankL;
// From a brim fill-up (tank size minus Trip 2's fuel), or from "Fuel left now": the litres the rider said were in the tank
// at that moment minus what has been used since. A Trip 2 reset (a new brim fill-up) goes back to the tank-size count.
const fuelLeft = () => {
  const base = calibration.fuelBase;
  if (base && base.used === null) { // repaired setting: count from Trip 2 as it is now
    calibration = { ...calibration, fuelBase: { ...base, used: trips[1].fuelL } };
    save(keys.calibration, calibration);
  }
  if (base && trips[1].fuelL >= calibration.fuelBase.used) return Math.max(0, calibration.fuelBase.left - (trips[1].fuelL - calibration.fuelBase.used));
  return Math.max(0, tankL() - trips[1].fuelL);
};
// Range from fuel left and the measured economy (Trip 2 first, it spans the tank; else Trip 1).
const rangeKm = () => { const eco = trips[1].stats().economy ?? trips[0].stats().economy; return eco ? fuelLeft() * eco : null; };

// Street sweep: segments along a rising curve, thicker toward the redline. Each sweep carries its own geometry.
let sweepCount = 0;
function buildSweep(g) {
  // The Street rev counter: one bright line that climbs a ramp from (x0, y0) at `angle` degrees, bends through radius r
  // and rises `rise` along the top to x1, with a glow fading inward from it. Its colour runs cool blue, white, the
  // accent at the redline, red at the top. The whole scale shows dimly and the part up to the revs shows bright.
  const [x0, y0, angle, r, top, x1, rise, glow, num] = ['x0', 'y0', 'angle', 'r', 'top', 'x1', 'rise', 'glow', 'num'].map(k => Number(g.dataset[k] ?? 0));
  const a = angle * Math.PI / 180, bendY = top + r - r * Math.cos(a), ramp = (y0 - bendY) / Math.sin(a);
  const cx = x0 + ramp * Math.cos(a) + r * Math.sin(a), cy = top + r;
  const pts = [[x0, y0]];
  for (let i = 0; i <= 120; i++) { const p = a * (1 - i / 120); pts.push([cx - r * Math.sin(p), cy - r * Math.cos(p)]); }
  pts.push([x1, top - rise]);
  const cum = [0];
  for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
  const length = cum.at(-1);
  const at = (s, h) => { // the point s along the line, moved h outward (negative: inward)
    s = Math.min(length - 0.01, Math.max(0.01, s));
    let i = 1;
    while (i < pts.length - 1 && (cum[i] < s || cum[i] === cum[i - 1])) i++;
    const [ax, ay] = pts[i - 1], [bx, by] = pts[i], seg = cum[i] - cum[i - 1], f = (s - cum[i - 1]) / seg;
    const dx = (bx - ax) / seg, dy = (by - ay) / seg;
    return [ax + (bx - ax) * f + dy * h, ay + (by - ay) * f - dx * h];
  };
  const pt = p => p.map(v => v.toFixed(1)).join(',');
  const along = (from, to, h) => { const k = Math.max(2, Math.ceil((to - from) / 8)); return Array.from({ length: k + 1 }, (_, i) => at(from + (to - from) * i / k, h)); };
  const band = (from, to, h0, h1) => [...along(from, to, h0), ...along(from, to, h1).reverse()].map(pt).join(' ');
  // The glow starts at 60% depth and reaches full depth at the end of the bend, so the slanted ramp does not read
  // wider than the top run.
  const bendEnd = cum.at(-2), depth = s => glow * (0.6 + 0.4 * Math.min(1, s / bendEnd) ** 2 * (3 - 2 * Math.min(1, s / bendEnd)));
  const glowBand = (f0, f1) => {
    const k = Math.ceil(length / 8), ss = Array.from({ length: k + 1 }, (_, i) => length * i / k);
    return [...ss.map(s => at(s, -f0 * depth(s))), ...ss.reverse().map(s => at(s, -f1 * depth(s) - 0.8))].map(pt).join(' ');
  };
  const id = `rev${sweepCount++}`, sAt = rpm => rpm / REV_MAX * length, off = rpm => ((at(sAt(rpm), 0)[0] - x0) / (x1 - x0)).toFixed(3);
  const grad = `<linearGradient id="${id}g" gradientUnits="userSpaceOnUse" x1="${x0}" y1="0" x2="${x1}" y2="0">` +
    `<stop offset="0" style="stop-color: var(--rev-cool)"/><stop offset="${off(4500)}" style="stop-color: var(--rev-mid)"/>` +
    `<stop offset="${off(8300)}" style="stop-color: var(--rev-mid)"/><stop offset="${off(REV_WARN + 300)}" style="stop-color: var(--accent)"/>` +
    `<stop offset="${off(11000)}" style="stop-color: var(--red)"/><stop offset="1" style="stop-color: var(--red)"/></linearGradient>`;
  const steps = 22; // thin bands, each fainter, so the glow fades smoothly inward; each overlaps the next to hide seams
  const layers = Array.from({ length: steps }, (_, k) =>
    `<polygon points="${glowBand(k / steps, (k + 1) / steps)}" fill="url(#${id}g)" opacity="${(0.9 * (1 - (k + 0.5) / steps) ** 1.3).toFixed(3)}"/>`).join('');
  const line = `<polyline class="rev-line" points="${along(0, length, 0).map(pt).join(' ')}" stroke="url(#${id}g)"/>`;
  let ticks = '', nums = '';
  for (let v = 0; v <= REV_MAX; v += 500) {
    const s = sAt(v), major = v % 1000 === 0, tone = v >= 11000 ? ' class="red"' : v >= REV_WARN ? ' class="hot"' : '';
    const [ax, ay] = at(s, 9), [bx, by] = at(s, 9 + (major ? 16 : 9));
    ticks += `<line${tone} x1="${ax.toFixed(1)}" y1="${ay.toFixed(1)}" x2="${bx.toFixed(1)}" y2="${by.toFixed(1)}"${major ? '' : ' data-minor=""'}/>`;
    if (major) { const [x, y] = at(s, num); nums += `<text x="${x.toFixed(1)}" y="${y.toFixed(1)}" font-size="${g.dataset.font}"${tone}>${v / 1000}</text>`; }
  }
  g.innerHTML = `<defs>${grad}<clipPath id="${id}c"><polygon/></clipPath></defs>` +
    `<g class="rev-track">${layers}${line}</g><g class="rev-lit" clip-path="url(#${id}c)">${layers}${line}</g>` +
    `<line class="rev-tip"/><g class="ticks">${ticks}</g><g class="nums">${nums}</g>`;
  const clip = g.querySelector('clipPath polygon'), tip = g.querySelector('.rev-tip');
  return {
    g,
    set(f) { // f: 0..1 of the full scale
      const s = Math.min(1, Math.max(0, f)) * length;
      clip.setAttribute('points', s < 1 ? '' : band(0, s, 30, -glow - 10));
      tip.toggleAttribute('hidden', s < 1);
      const [ax, ay] = at(s, -depth(s) * 0.7), [bx, by] = at(s, 6);
      tip.setAttribute('x1', ax.toFixed(1)); tip.setAttribute('y1', ay.toFixed(1)); tip.setAttribute('x2', bx.toFixed(1)); tip.setAttribute('y2', by.toFixed(1));
    }
  };
}
let sweeps = [];

const svgns = 'http://www.w3.org/2000/svg';
function buildSegbar(g) { // segmented bars: rev counter, fuel and coolant
  const [x, y, w, h, n, gap] = ['x', 'y', 'w', 'h', 'n', 'gap'].map(k => Number(g.dataset[k]));
  const vertical = g.dataset.dir === 'v', kind = g.dataset.kind;
  const size = ((vertical ? h : w) - gap * (n - 1)) / n;
  g.replaceChildren();
  for (let i = 0; i < n; i++) {
    const r = document.createElementNS(svgns, 'rect'), top = (i + 1) / n;
    if (vertical) r.setAttribute('x', x), r.setAttribute('y', (y + h - (i + 1) * size - i * gap).toFixed(1)), r.setAttribute('width', w), r.setAttribute('height', size.toFixed(1));
    else r.setAttribute('x', (x + i * (size + gap)).toFixed(1)), r.setAttribute('y', y), r.setAttribute('width', size.toFixed(1)), r.setAttribute('height', h);
    r.setAttribute('rx', 2);
    if (kind === 'rpm' ? top * REV_MAX > REV_WARN : kind === 'fuel' ? top <= FUEL_LOW + 1e-9 : COOL_MIN + top * (COOL_MAX - COOL_MIN) > COOL_HOT) r.setAttribute('class', 'warn');
    g.append(r);
  }
}
function buildScale(g) { // 0-12 rev numbers under a straight rev bar
  const [x, w, y] = ['x', 'w', 'y'].map(k => Number(g.dataset[k]));
  g.innerHTML = Array.from({ length: REV_MAX / 1000 + 1 }, (_, k) =>
    `<text x="${(x + w * k * 1000 / REV_MAX).toFixed(1)}" y="${y}" font-size="${g.dataset.font}"${k * 1000 >= REV_WARN ? ' class="hot"' : ''}>${k}</text>`).join('');
}
function buildGauges() {
  sweeps = [...document.querySelectorAll('.sweep')].map(buildSweep);
  document.querySelectorAll('.segbar').forEach(buildSegbar);
  document.querySelectorAll('.scale').forEach(buildScale);
}

// The landscape screens stretch to the stage, so no width is left empty on any phone: each drawing keeps its height
// and gains width. Groups marked data-anchor="right" or "center" move with that edge or the middle; data-stretch
// lengthens a rev bar (x1), a bar or scale (w), a rect (width), a rule (x2) or a red zone (zone <share>).
// A stage narrower than the drawing keeps the drawing whole and centres it.
// The drawn designs (Classic dial, Minimal, Race) are redrawn for the stage whenever its size changes. A fixed drawing
// that would leave empty bands above and below (a tall phone, a tablet) gives that height to the tiles instead.
const activeLayout = () => $('view-ride').querySelector(`.layout[data-design="${$('view-ride').dataset.design || 'street'}"]`);
let slotCount = 0, tileCapacity = 8, fitting = false;
function fitScreens() {
  if (fitting) return;
  fitting = true;
  try { fitStage(); fitWideScreens(); } finally { fitting = false; }
}
function fitStage() {
  const cluster = $('view-ride'), stage = cluster.querySelector('.stage'), layout = activeLayout();
  if (cluster.hidden || !layout) return;
  const genSvg = layout.querySelector('.gen-svg');
  slotCount = genSvg ? layout.querySelectorAll('[data-slot]').length || 4 : 0;
  // How many tiles fit at a readable size: about 125 px each lying down, two columns of two rows standing up.
  const portrait = matchMedia('(max-width: 760px)').matches && !matchMedia('(orientation: landscape)').matches;
  tileCapacity = portrait ? 4 : Math.max(2, Math.min(8, Math.floor((cluster.clientWidth - 70) / 125)));
  $('tiles-row').classList.toggle('bare', tiles.length <= slotCount);
  stage.style.height = '';
  cluster.classList.remove('roomy');
  if (genSvg) {
    const box = genSvg.getBoundingClientRect(), W = Math.round(box.width), H = Math.round(box.height);
    if (W < 40 || H < 40 || genSvg.dataset.size === `${W}x${H}`) return;
    genSvg.dataset.size = `${W}x${H}`;
    genSvg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    genSvg.innerHTML = drawDesign(layout.dataset.design, W, H, { revMax: REV_MAX, revWarn: REV_WARN });
    slotCount = layout.querySelectorAll('[data-slot]').length;
    rideEls = null;
    tileSignature = '';
    render();
    return;
  }
  const svg = [...layout.querySelectorAll('.screen-svg')].find(s => getComputedStyle(s).display !== 'none');
  if (!svg) return;
  const [, , w0, h0] = (svg.dataset.viewbox ??= svg.getAttribute('viewBox')).split(' ').map(Number);
  const box = stage.getBoundingClientRect(), natural = box.width * h0 / w0;
  if (box.height && natural < box.height * 0.9) {
    stage.style.height = `${Math.round(natural)}px`;
    cluster.classList.add('roomy');
    // Never at the cost of scrolling: if the tiles then need more height than is left, the drawing shrinks instead.
    const main = cluster.parentElement;
    if (main.scrollHeight > main.clientHeight + 1) { stage.style.height = ''; cluster.classList.remove('roomy'); }
  }
}
function fitWideScreens() {
  let changed = false;
  for (const svg of document.querySelectorAll('.wide-svg')) {
    const box = svg.getBoundingClientRect();
    if (!box.width || !box.height) continue;
    const [, , w0, h0] = (svg.dataset.viewbox ??= svg.getAttribute('viewBox')).split(' ').map(Number);
    const ratio = box.width / box.height, w = Math.max(w0, h0 * ratio), h = w / ratio, dx = Math.round(w - w0);
    svg.setAttribute('viewBox', `0 ${((h0 - h) / 2).toFixed(1)} ${w.toFixed(1)} ${h.toFixed(1)}`);
    if (svg.dataset.dx === String(dx)) continue;
    svg.dataset.dx = dx;
    changed = true;
    for (const el of svg.querySelectorAll('[data-anchor]')) el.setAttribute('transform', `translate(${el.dataset.anchor === 'center' ? dx / 2 : dx} 0)`);
    for (const el of svg.querySelectorAll('[data-stretch]')) {
      const [kind, share] = el.dataset.stretch.split(' '), keep = (key, read) => Number(el.dataset[key] ??= read());
      if (kind === 'x1' || kind === 'w') el.dataset[kind] = keep('base', () => el.dataset[kind]) + dx;
      else if (kind === 'zone') {
        el.setAttribute('x', keep('baseX', () => el.getAttribute('x')) + dx * share);
        el.setAttribute('width', keep('base', () => el.getAttribute('width')) + dx * (1 - share));
      } else el.setAttribute(kind, keep('base', () => el.getAttribute(kind)) + dx);
    }
  }
  if (changed) { buildGauges(); render(); }
}

const show = (id, value, digits = 0) => { $(id).textContent = value === undefined || value === null ? '--' : Number(value).toLocaleString(undefined, { maximumFractionDigits: digits }); };
const lamp = (id, on) => $(id).classList.toggle('on', !!on);

// Lamps sit in the top line on every page, so they update whatever the view.
function renderLamps(tel) {
  const live = link === 'connected' && tel.rpm !== undefined;
  lamp('lamp-neutral', live && tel.gear === 'N');
  lamp('lamp-stand', live && tel.standUp === false);
  lamp('lamp-kill', live && tel.killRun === false);
  lamp('lamp-temp', live && tel.coolant >= COOL_HOT);
  lamp('lamp-tc', live && tel.traction === 'Off');
  const qs = $('lamp-qs');
  lamp('lamp-qs', live && tel.quickshifter !== undefined);
  qs.classList.toggle('amber', tel.quickshifter === false); qs.classList.toggle('green', tel.quickshifter !== false);
  qs.lastElementChild.textContent = tel.quickshifter === false ? 'QS off' : 'QS on';
  qs.title = tel.quickshifter === false ? 'Quickshifter off' : 'Quickshifter on';
  lamp('lamp-abs', live && tel.absMode === 'Offroad');
  lamp('lamp-clutch', live && tel.clutch);
  lamp('lamp-brake', live && tel.brakeLight);
}

// All three ride-mode layouts read from the same values: elements name what they show with data-bind,
// bars with data-meter, segmented bars with .segbar and data-kind, status groups with data-alert.
let rideEls = null;
function rideElements() {
  const q = sel => [...$('view-ride').querySelectorAll(sel)];
  return rideEls ??= { bind: q('[data-bind]'), meter: q('[data-meter]'), segbars: q('.segbar'), alertGroups: q('[data-alert]'), leanRot: q('[data-lean-rot]'), engine: q('[data-engine]'), uncal: q('[data-show="uncal"]'), modeIcon: q('[data-mode-icon]'),
    needle: q('[data-needle]'), arc: q('[data-arc]'), leds: q('[data-leds]'), slots: activeLayout()?.querySelectorAll('[data-slot]') ?? [] };
}

function renderRide(tel) {
  if (tel.startButton) lastStartPressAt = performance.now();
  const rpm = tel.rpm ?? 0;
  const engine = link !== 'connected' || !lastPacketAt ? null
    : tel.rpm === undefined ? 'No data'
    : tel.startButton || (rpm < 500 && performance.now() - lastStartPressAt < 3000) ? 'Starting'
    : rpm >= 500 ? 'Running' : rpm > 0 ? 'Stopping' : 'Engine off';
  const fmt = (v, d = 0) => v === undefined || v === null ? '--' : Number(v).toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d });
  const upper = v => (v ?? '--').toUpperCase();
  const leanKnown = tel.lean !== undefined;
  const values = {
    speed: fmt(tel.speed), rpm: fmt(tel.rpm), gear: tel.gear ?? '--',
    engine: engine ?? (link === 'connected' ? 'Waiting for data' : 'Not connected'),
    throttle: fmt(tel.throttle), brake: fmt(tel.frontBrakePct), rearBrake: fmt(tel.rearBrakePct), coolant: fmt(tel.coolant),
    rideMode: tel.rideMode ?? '--', leanDeg: leanKnown ? `${Math.round(Math.abs(tel.lean))}°` : '--', leanSide: !leanKnown ? '' : tel.lean < -1 ? 'LEFT' : tel.lean > 1 ? 'RIGHT' : 'UPRIGHT',
    traction: tel.traction ?? '--', abs: tel.absMode ?? '--', qs: tel.quickshifter === undefined ? '--' : tel.quickshifter ? 'On' : 'Off',
    tcTag: `[ TC ${upper(tel.traction)} ]`, absTag: `[ ABS ${upper(tel.absMode)} ]`, fuel: fmt(fuelLeft(), 1), range: fmt(rangeKm()), odo: fmt(tel.odometer)
  };
  const pct = {
    throttle: tel.throttle, brake: tel.frontBrakePct, rearBrake: tel.rearBrakePct,
    rpm: tel.rpm === undefined ? null : rpm / REV_MAX * 100,
    coolant: tel.coolant === undefined ? null : (tel.coolant - COOL_MIN) / (COOL_MAX - COOL_MIN) * 100,
    fuel: fuelLeft() / tankL() * 100
  };
  const alert = { brake: tel.frontBrakePct > 0, rearBrake: !!tel.rearBrake, traction: tel.traction === 'Off', abs: tel.absMode === 'Offroad', qs: tel.quickshifter === false,
    tcTag: tel.traction === 'Off', absTag: tel.absMode === 'Offroad', coolant: tel.coolant >= COOL_HOT, rpm: rpm >= REV_WARN, fuel: fuelLeft() / tankL() < FUEL_LOW };

  const el = rideElements();
  for (const node of el.bind) {
    const key = node.dataset.bind;
    if (node.textContent !== values[key]) node.textContent = values[key];
    node.classList.toggle('alert', !!alert[key]);
    if (key === 'gear') node.classList.toggle('neutral', tel.gear === 'N');
  }
  for (const node of el.meter) {
    const p = pct[node.dataset.meter];
    node.style.setProperty('--v', p === undefined || p === null ? 0 : clamp01(p / 100));
    node.closest('.inbar, .hairline')?.classList.toggle('active', !!alert[node.dataset.meter]);
  }
  for (const bar of el.segbars) {
    const p = pct[bar.dataset.kind], lit = p === undefined || p === null ? 0 : Math.round(clamp01(p / 100) * bar.children.length);
    [...bar.children].forEach((seg, i) => seg.classList.toggle('on', i < lit));
    bar.classList.toggle('limit', bar.dataset.kind === 'rpm' && rpm >= REV_WARN);
    bar.classList.toggle('low', bar.dataset.kind === 'fuel' && !!alert.fuel);
  }
  for (const g of el.alertGroups) g.classList.toggle('alert', !!alert[g.dataset.alert]);
  const tilt = leanKnown ? Math.max(-60, Math.min(60, tel.lean)).toFixed(1) : 0;
  for (const g of el.leanRot) g.setAttribute('transform', `rotate(${tilt} ${g.dataset.px} ${g.dataset.py})`);
  for (const node of el.engine) {
    node.dataset.state = engine ?? '';
    node.title = engine === 'No data' ? 'No engine frames: ignition off, or the reader lost power (the bike\'s USB socket switches off while cranking)' : '';
  }
  const revs = clamp01(rpm / REV_MAX);
  for (const g of el.needle) g.style.transform = `rotate(${(Number(g.dataset.a0) + (g.dataset.a1 - g.dataset.a0) * revs).toFixed(1)}deg)`;
  for (const p of el.arc) { p.setAttribute('stroke-dasharray', `${revs.toFixed(4)} 1`); p.classList.toggle('limit', rpm >= REV_WARN); }
  for (const g of el.leds) {
    const lit = Math.round(clamp01((rpm - g.dataset.from) / (g.dataset.to - g.dataset.from)) * g.children.length);
    [...g.children].forEach((led, i) => led.classList.toggle('on', i < lit));
    g.classList.toggle('limit', shift.on && rpm >= shift.stage2);
  }
  renderSlots(tel, el.slots);
  for (const node of el.uncal) node.toggleAttribute('hidden', !!calibration.speedCalibrated); // works on SVG too
  for (const node of el.modeIcon) node.setAttribute('href', iconRef(RIDE_MODE_ICONS[tel.rideMode] ?? 'motorcycle'));

  const stage = shiftStage(rpm);
  document.body.classList.toggle('shift-1', stage === 1);
  document.body.classList.toggle('shift-2', stage === 2);
  for (const sweep of sweeps) {
    sweep.set((pct.rpm ?? 0) / 100);
    sweep.g.classList.toggle('limit', rpm >= REV_WARN);
  }

  engineRunning = engine === 'Running';
  renderMode(tel);
  renderStateScreen(tel, engine);
  renderAlert(tel);
}

// Each ride mode has its own look: the design (graphics) and palette (colours) chosen for it, see applyLook.
let splashTimer = 0;
function renderMode(tel) {
  const cluster = $('view-ride'), next = tel.rideMode;
  if (!next || cluster.dataset.mode === next) return;
  const first = !cluster.dataset.mode;
  cluster.dataset.mode = next;
  applyLook();
  if (first) return; // No splash for the mode the bike was already in.
  const splash = $('mode-splash');
  $('splash-icon').setAttribute('href', iconRef(RIDE_MODE_ICONS[next] ?? 'motorcycle'));
  $('splash-name').textContent = next;
  $('splash-detail').textContent = [tel.traction && `Traction ${tel.traction.toLowerCase()}`, tel.absMode && `ABS ${tel.absMode}`].filter(Boolean).join(', ');
  splash.hidden = true; void splash.offsetWidth; splash.hidden = false; // restart the animation
  clearTimeout(splashTimer);
  splashTimer = setTimeout(() => { splash.hidden = true; }, 1700);
}

// Warnings sit over the tiles, never over the speed. Several can show at once, side by side.
let alertSignature = '';
function renderAlert(tel) {
  const alerts = [
    tel.coolant >= COOL_HOT && { tone: 'red', icon: 't-temp', text: `Engine hot ${Math.round(tel.coolant)} °C` },
    tel.killRun === false && { tone: 'red', icon: 't-kill', text: 'Kill switch on', detail: "Engine can't start" },
    tel.standUp === false && { tone: 'amber', icon: 't-stand', text: 'Side stand down' }
  ].filter(Boolean);
  const box = $('cluster-alert'), signature = JSON.stringify(alerts);
  box.hidden = !alerts.length;
  if (signature === alertSignature) return;
  alertSignature = signature;
  box.innerHTML = alerts.map(a => `<div class="alert-item" data-tone="${a.tone}">${icon(a.icon)}<span>${a.text}${a.detail ? `<small>${a.detail}</small>` : ''}</span></div>`).join('');
}

// Full screens for the states where the cluster has nothing to show. They only report what the bike says.
const SCREENS = {
  idle: { icon: 'bluetooth', title: 'Not connected', text: 'Switch the ignition on, then connect to the reader.', action: true },
  connecting: { icon: 'bluetooth', title: 'Connecting…', text: 'Looking for the reader. Keep the phone within a few metres of the bike.' },
  reconnecting: { icon: 'bluetooth-slash', tone: 'amber', title: 'Signal lost, reconnecting…', text: 'The reader stopped answering. It reconnects by itself once it is in range and powered again.' },
  waiting: { icon: 'broadcast', title: 'Waiting for the bike', text: 'The reader is connected but sees no engine data. Switch the ignition on.', dismiss: true },
};
let shownScreen = null, dismissedScreen = null, screenSignature = '';

function screenFor(tel, engine) {
  if (link !== 'connected') return link;
  if (!lastPacketAt || tel.rpm === undefined) return 'waiting';
  return null; // The kill switch and side stand show as banners on the cluster, not as screens.
}

function renderStateScreen(tel, engine) {
  const key = screenFor(tel, engine);
  if (key !== shownScreen) { shownScreen = key; dismissedScreen = null; }
  const screen = $('state-screen'), def = SCREENS[key];
  screen.hidden = !def || key === dismissedScreen;
  if (screen.hidden) { screenSignature = ''; return; }
  const checks = [];
  const trip = i => trips[i].stats().distance;
  const facts = [['Odometer', tel.odometer, 0, 'km'], ['Coolant', tel.coolant, 0, '°C'], ['Trip 1', trip(0), 1, 'km'], ['Trip 2', trip(1), 1, 'km']];
  const signature = JSON.stringify([key, link, demo, checks, facts.map(([, v, d]) => v === undefined || v === null ? null : Number(v).toFixed(d))]);
  if (signature === screenSignature) return;
  screenSignature = signature;
  screen.dataset.tone = def.tone ?? '';
  $('state-icon').setAttribute('href', iconRef(def.icon));
  $('state-title').textContent = def.title;
  $('state-text').textContent = def.text;
  $('state-checks').hidden = !checks.length;
  $('state-checks').innerHTML = checks.map(c => `<li class="${c.ok ? 'ok' : 'warn'}">${icon(c.ok ? 'check-circle' : 'warning-circle')}<span>${c.label}</span><b>${c.value}</b></li>`).join('');
  const live = key !== 'idle' && key !== 'connecting';
  $('state-facts').hidden = !live;
  $('state-facts').innerHTML = facts.map(([label, v, d, unit]) => `<div><dt>${label}</dt><dd>${v === undefined || v === null ? '--' : Number(v).toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d })}<small>${unit}</small></dd></div>`).join('');
  $('state-action').hidden = !def.action;
  $('state-action').textContent = demo ? 'Start demo' : 'Connect';
  $('state-dismiss').hidden = !def.dismiss;
}

// Tiles: small widgets under the cluster. The rider picks which ones and in what order.
const iconRef = name => `#${name.startsWith('t-') ? name : `i-${name}`}`;
const icon = name => `<svg class="i" aria-hidden="true"><use href="${iconRef(name)}"/></svg>`;
const RIDE_MODE_ICONS = { Street: 'road-horizon', Rain: 'cloud-rain', Offroad: 'mountains' };
const tripStat = (i, key) => () => trips[i].stats()[key];
const WIDGETS = {
  economyNow: { icon: 'gas-pump', label: 'Economy now', unit: 'km/L', digits: 1, trips: true, get: t => t.instantEconomy },
  fuelNow: { icon: 'drop', label: 'Fuel use now', unit: 'L/h', digits: 2, trips: true, get: t => t.fuelRate },
  trip1: { icon: 'path', label: 'Trip 1', unit: 'km', digits: 1, trips: true, get: tripStat(0, 'distance') },
  trip1Economy: { icon: 'gas-pump', label: 'Trip 1 average', unit: 'km/L', digits: 1, trips: true, get: tripStat(0, 'economy') },
  trip1Fuel: { icon: 'drop', label: 'Trip 1 fuel used', unit: 'L', digits: 2, trips: true, get: tripStat(0, 'fuelL') },
  trip2: { icon: 'path', label: 'Trip 2', unit: 'km', digits: 1, trips: true, get: tripStat(1, 'distance') },
  trip2Economy: { icon: 'gas-pump', label: 'Trip 2 average', unit: 'km/L', digits: 1, trips: true, get: tripStat(1, 'economy') },
  trip2Fuel: { icon: 'drop', label: 'Trip 2 fuel used', unit: 'L', digits: 2, trips: true, get: tripStat(1, 'fuelL') },
  fuelLeft: { icon: 'gas-pump', label: 'Fuel left (est.)', unit: 'L', digits: 1, trips: true, get: () => fuelLeft(), bar: () => fuelLeft() / tankL() * 100, alert: () => fuelLeft() / tankL() < FUEL_LOW },
  odometer: { icon: 'road-horizon', label: 'Odometer', unit: 'km', get: t => t.odometer },
  coolant: { icon: 'thermometer-simple', label: 'Coolant', unit: '°C', get: t => t.coolant, alert: v => v >= COOL_HOT, bar: v => (v - COOL_MIN) / (COOL_MAX - COOL_MIN) * 100 },
  throttle: { icon: 'gauge', label: 'Throttle', unit: '%', get: t => t.throttle, bar: v => v },
  frontBrake: { icon: 'hand-grabbing', label: 'Front brake', unit: '%', get: t => t.frontBrakePct, bar: v => v, alert: v => v > 0 },
  rearBrake: { icon: 'sneaker-move', label: 'Rear brake', unit: '%', get: t => t.rearBrakePct, bar: v => v, alert: v => v > 0 },
  rideMode: { icon: v => RIDE_MODE_ICONS[v] ?? 'motorcycle', label: 'Ride mode', get: t => t.rideMode },
  traction: { icon: 't-tc', label: 'Traction control', get: t => t.traction, alert: v => v === 'Off' },
  quickshifter: { icon: 't-qs', label: 'Quickshifter', get: t => t.quickshifter === undefined ? undefined : t.quickshifter ? 'On' : 'Off', alert: v => v === 'Off' },
  abs: { icon: 't-abs', label: 'ABS', get: t => t.absMode, alert: v => v === 'Offroad' },
  topSpeed: { icon: 'flag-checkered', label: 'Top speed (this trip)', unit: 'km/h', trips: true, get: () => autoTrip?.maxSpeed },
  autoTrip: { icon: 'timer', label: 'Auto trip', unit: 'km', digits: 1, trips: true, get: () => autoTrip?.stats().distance },
  autoEconomy: { icon: 'gas-pump', label: 'Auto trip average', unit: 'km/L', digits: 1, trips: true, get: () => autoTrip?.stats().economy },
  range: { icon: 'road-horizon', label: 'Range (est.)', unit: 'km', trips: true, get: () => rangeKm() },
  lean: { icon: 'crosshair-simple', label: 'Lean', unit: '°', get: t => t.lean === undefined ? undefined : Math.abs(t.lean) }
};
const DEFAULT_TILES = ['economyNow', 'trip1Economy', 'trip1', 'coolant'], MAX_TILES = 8;
let tiles = load(keys.tiles, DEFAULT_TILES).filter(w => WIDGETS[w]).slice(0, MAX_TILES);
let tileSignature = '';

// Short labels for the value boxes drawn inside the cluster.
const SHORT = {
  economyNow: 'Economy now', fuelNow: 'Fuel use', trip1: 'Trip 1', trip1Economy: 'Trip 1 avg', trip1Fuel: 'Trip 1 fuel',
  trip2: 'Trip 2', trip2Economy: 'Trip 2 avg', trip2Fuel: 'Trip 2 fuel', fuelLeft: 'Fuel left', odometer: 'Odo',
  coolant: 'Coolant', throttle: 'Throttle', frontBrake: 'Front brake', rearBrake: 'Rear brake', rideMode: 'Mode',
  traction: 'TC', quickshifter: 'Shifter', abs: 'ABS', topSpeed: 'Top speed', autoTrip: 'Auto trip',
  autoEconomy: 'Auto avg', range: 'Range', lean: 'Lean'
};
const widgetText = (w, v) => (v === undefined || v === null ? '--' : typeof v === 'number'
  ? v.toLocaleString(undefined, { minimumFractionDigits: w.digits ?? 0, maximumFractionDigits: w.digits ?? 0 }) : String(v));
// The first values go into the cluster's own boxes (designs that have them); the rest become tiles under it, as many as
// fit at a readable size.
const rowTiles = () => tiles.slice(slotCount, slotCount + tileCapacity);

function buildTiles() {
  tileSignature = `${tiles.join()}|${slotCount}|${tileCapacity}`;
  const shown = rowTiles();
  $('tiles').dataset.count = shown.length;
  $('tiles').replaceChildren(...shown.map(key => {
    const w = WIDGETS[key];
    const tile = document.createElement(w.trips ? 'button' : 'div');
    tile.className = `tile${w.trips ? ' link' : ''}`;
    if (w.trips) { tile.type = 'button'; tile.title = 'Open trip details'; }
    const label = document.createElement('span'); label.className = 'tile-label';
    label.innerHTML = icon(typeof w.icon === 'string' ? w.icon : 'motorcycle');
    const name = document.createElement('span'); name.textContent = w.label;
    label.append(name);
    const value = document.createElement('span'); value.className = 'tile-value';
    const figure = document.createElement('b');
    value.append(figure);
    if (w.unit) { const unit = document.createElement('small'); unit.textContent = w.unit; value.append(unit); }
    tile.append(label, value);
    if (w.bar) { const bar = document.createElement('i'); bar.className = 'tile-bar'; tile.append(bar); }
    return tile;
  }));
}

function renderSlots(tel, slots) {
  slots.forEach((g, i) => {
    const key = tiles[i], w = WIDGETS[key];
    g.toggleAttribute('hidden', !w);
    if (!w) return;
    const v = w.get(tel), empty = v === undefined || v === null, txt = widgetText(w, v);
    if (g.dataset.key !== key) {
      g.dataset.key = key;
      const lbl = g.querySelector('.slot-lbl'), max = Number(g.dataset.w) * 0.94; // leave room for the trip arrow
      lbl.textContent = SHORT[key] ?? w.label;
      lbl.removeAttribute('textLength');
      if (max && lbl.getComputedTextLength() > max) { lbl.setAttribute('lengthAdjust', 'spacingAndGlyphs'); lbl.setAttribute('textLength', max); }
      g.querySelector('.u').textContent = w.unit ?? '';
      g.classList.toggle('link', !!w.trips);
      g.dataset.shown = '';
    }
    g.classList.toggle('alert', !empty && !!w.alert?.(v));
    if (g.dataset.shown === txt) return;
    g.dataset.shown = txt;
    const val = g.querySelector('.slot-val'), max = Number(g.dataset.w);
    g.querySelector('.v').textContent = txt;
    // A long figure squeezes to the box rather than spilling out of it. Measured only when the text changes.
    val.removeAttribute('textLength');
    if (max && val.getComputedTextLength() > max) { val.setAttribute('lengthAdjust', 'spacingAndGlyphs'); val.setAttribute('textLength', max); }
  });
}

function renderTiles(tel) {
  if (`${tiles.join()}|${slotCount}|${tileCapacity}` !== tileSignature) buildTiles();
  const shown = rowTiles();
  [...$('tiles').children].forEach((tile, i) => {
    const w = WIDGETS[shown[i]], v = w.get(tel);
    const empty = v === undefined || v === null;
    tile.querySelector('b').textContent = widgetText(w, v);
    tile.classList.toggle('alert', !empty && !!w.alert?.(v));
    if (typeof w.icon === 'function') tile.querySelector('use').setAttribute('href', iconRef(w.icon(v)));
    if (w.bar) tile.querySelector('.tile-bar').style.setProperty('--v', empty ? 0 : Math.max(0, Math.min(1, w.bar(v) / 100)));
  });
}

function fillTileSlots() {
  $('tile-slots').replaceChildren(...tiles.map((key, i) => {
    const li = document.createElement('li');
    const select = document.createElement('select');
    select.setAttribute('aria-label', `Tile ${i + 1}`);
    select.append(...Object.entries(WIDGETS).map(([k, w]) => new Option(w.label, k, false, k === key)));
    select.addEventListener('change', () => { tiles[i] = select.value; saveTiles(); });
    const remove = document.createElement('button');
    remove.type = 'button'; remove.className = 'quiet small'; remove.innerHTML = `${icon('trash')}Remove`;
    remove.disabled = tiles.length <= 1;
    remove.addEventListener('click', () => { tiles.splice(i, 1); saveTiles(); fillTileSlots(); });
    li.append(select, remove);
    return li;
  }));
  $('tiles-add').disabled = tiles.length >= MAX_TILES;
}
function saveTiles() { save(keys.tiles, tiles); }

// ===========================================================================
// Trips: Auto trip, Trip 1, Trip 2, the trip log, GPS routes and sync
// ===========================================================================
let tripStore = null, tripSync = null;
let lastAuto = null;            // the newest logged auto trip, shown on the Auto card while no trip runs
let logTrips = [], logDirty = true, logLoading = false, logSignature = '';
const syncSettings = { url: '', token: '', seq: 0, seqUrl: '', enabled: false, ...load(keys.sync, {}) };
let gpsOn = load(keys.gps, true);

const fmtNum = (v, digits = 0) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? '--'
  : Number(v).toLocaleString(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits }));
const fmtDuration = s => (!s ? '--' : s < 60 ? `${Math.round(s)} s` : `${Math.floor(s / 3600) ? `${Math.floor(s / 3600)} h ` : ''}${Math.floor(s / 60) % 60} min`);
const fmtTime = ms => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const fmtDay = ms => new Date(ms).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' });
const sameDay = (a, b) => new Date(a).toDateString() === new Date(b).toDateString();
const fmtSpan = (from, to) => (!from ? '' : `${fmtDay(from)}, ${fmtTime(from)}${to ? `–${sameDay(from, to) ? '' : `${fmtDay(to)}, `}${fmtTime(to)}` : ''}`);
const liveTrip = key => (key === 'auto' ? autoTrip : trips[Number(key)]);
const liveKind = key => (key === 'auto' ? 'auto' : key === '0' ? 'trip1' : 'trip2');
const saveTrips = () => { save(keys.trips, trips); save(keys.autoTrip, autoTrip); };

// Live trips and logged records in one shape (the log record's field names).
function figures(src) {
  if (!(src instanceof Trip)) return src;
  const s = src.stats();
  return { distanceKm: s.distance, fuelL: s.fuelL, economy: s.economy, per100: s.per100, rateLh: s.rate, runS: s.runS, movingS: s.movingS,
    avgSpeed: s.avgSpeed, maxSpeed: s.maxSpeed, maxRpm: s.maxRpm, maxLeanLeft: s.maxLeanLeft, maxLeanRight: s.maxLeanRight,
    maxCoolant: s.maxCoolant, odoStart: s.odoStart, odoEnd: s.odoEnd, startedAt: s.startedAt, endedAt: null };
}
const ridingTime = f => (f.movingS >= 1 ? f.movingS : f.runS);

// A few times a second from the packet handler, with decoded telemetry and the wall clock.
function sampleTrips(now) {
  const tel = telemetry();
  if (autoTripEnded(autoTrip, now)) finishAutoTrip();
  if (!autoTrip && ((tel.rpm ?? 0) > 0 || (tel.speed ?? 0) >= 3)) { autoTrip = new Trip(); saveTrips(); }
  for (const t of [autoTrip, ...trips]) t?.sample(tel, now, true);
}

// Files a finished trip (a frozen copy) in the log with its GPS route. Too-short trips are not logged.
async function fileTrip(trip, kind) {
  const s = trip.stats();
  if (!worthLogging(s)) return null;
  if (!tripStore) { notice('This browser does not allow the trip log (private mode?), so this trip was not saved.'); return null; }
  const now = Date.now();
  let route = [];
  try { if (s.startedAt) route = await tripStore.pointsBetween(s.startedAt - 60000, (s.lastActiveAt ?? now) + 60000); } catch {}
  const rec = tripRecord(trip, kind, { now, route });
  await tripStore.putTrip(rec);
  if (kind === 'auto') lastAuto = rec;
  logDirty = true;
  pruneTrack();
  syncSoon();
  return rec;
}
function finishAutoTrip() {
  if (!autoTrip) return Promise.resolve(null);
  const done = autoTrip;
  autoTrip = null;
  saveTrips();
  return fileTrip(done, 'auto');
}
function resetTrip(i) {
  const snapshot = new Trip(trips[i].toJSON());
  trips[i].reset();
  saveTrips();
  return fileTrip(snapshot, i ? 'trip2' : 'trip1');
}
// GPS points older than every running trip are already copied into the log.
function pruneTrack() {
  const starts = [autoTrip, ...trips].map(t => t?.startedAt).filter(Boolean);
  tripStore?.prunePoints(Math.min(Date.now(), ...starts) - 120000).catch(() => {});
}

// --- GPS: recorded while connected and riding, so the route matches the trip -------------------------------
let gpsWatch = null, lastFix = null, gpsText = '', demoGps = 0, demoPos = null;
function syncGps() {
  const want = gpsOn && link === 'connected';
  if (demo) {
    if (want && !demoGps) demoGps = setInterval(demoFix, 1000);
    if (!want && demoGps) { clearInterval(demoGps); demoGps = 0; }
    gpsText = want ? 'Demo: an invented route is recorded.' : '';
    return;
  }
  if (want && gpsWatch === null && navigator.geolocation) {
    gpsText = 'Waiting for a GPS fix…';
    gpsWatch = navigator.geolocation.watchPosition(pos => {
      const c = pos.coords;
      recordFix([c.latitude, c.longitude, pos.timestamp || Date.now(), Number.isFinite(c.speed) ? c.speed * 3.6 : null], c.accuracy);
    }, err => {
      gpsText = err.code === 1 ? 'Location permission was refused, so routes are not recorded. Allow location for this site to record them.' : `No GPS fix yet (${err.message}).`;
    }, { enableHighAccuracy: true, maximumAge: 5000, timeout: 30000 });
  } else if (!want && gpsWatch !== null) {
    navigator.geolocation.clearWatch(gpsWatch);
    gpsWatch = null;
  }
  if (!want) gpsText = !gpsOn ? 'GPS recording is off.' : navigator.geolocation ? 'GPS starts when the reader connects.' : 'This browser has no GPS access.';
}
function recordFix(point, accuracy) {
  if (!demo) gpsText = `GPS fix, accurate to ${Math.round(accuracy ?? 0)} m.`;
  const riding = autoTrip?.lastActiveAt && Date.now() - autoTrip.lastActiveAt < 60000;
  if (!riding || !acceptFix(lastFix, point, accuracy)) return;
  lastFix = point;
  tripStore?.addPoint(point).catch(() => {});
}
// Demo only: an invented route near Mattighofen, Austria, driven by the generated speed and lean.
function demoFix() {
  const s = transport.sim;
  demoPos ??= { lat: 48.1063, lon: 13.1493, heading: 40 };
  demoPos.heading += 1.5 + s.lean * 0.2;
  const m = s.speed / 3.6, h = demoPos.heading * Math.PI / 180;
  demoPos.lat += m * Math.cos(h) / 111320;
  demoPos.lon += m * Math.sin(h) / (111320 * Math.cos(demoPos.lat * Math.PI / 180));
  recordFix([demoPos.lat, demoPos.lon, Date.now(), s.speed], 4);
}

// --- Sync with the trip server -----------------------------------------------------------------------------
let syncTimer = 0, lastAutoSync = 0;
function syncSoon(delay = 1500) {
  if (demo || !tripSync || !(syncSettings.enabled || syncSettings.url)) return;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => runSync(), delay);
}
async function runSync(manual = false) {
  if (demo) { if (manual) notice('Demo trips stay on this device and are never sent to a server.'); return; }
  if (!tripSync) return;
  lastAutoSync = Date.now();
  renderSyncState('Syncing…');
  const r = await tripSync.sync();
  if (r.pushed || r.pulled) logDirty = true;
  renderSyncState();
  if (manual) notice(r.state === 'ok' ? `Trip log synced: ${r.pushed} sent, ${r.pulled} received.` : `Sync failed: ${r.detail}`);
  else if (r.state === 'error' && /token/.test(r.detail) && !tokenAsked) askToken();
}
// The dashboard and the trip server are one site: the only thing to set up is the server's token, once per phone.
let tokenAsked = false;
function askToken() {
  tokenAsked = true;
  $('sync-card').open = true;
  notice(syncSettings.token
    ? 'The trip server did not accept the saved token. Enter it again under Trip log, Sync and GPS.'
    : 'Trips are kept on this phone. To keep them on the server as well, enter its token once under Trip log, Sync and GPS.');
}
function renderSyncState(busy) {
  const el = $('sync-state');
  el.dataset.state = busy ? '' : demo ? '' : tripSync?.state ?? '';
  el.textContent = busy ?? (demo ? 'Demo: kept on this device only'
    : !(syncSettings.enabled || syncSettings.url) ? 'Not set up, kept on this device'
    : tripSync?.state === 'ok' ? `Synced ${fmtTime(tripSync.lastSync)} · ${tripSync.detail}`
    : tripSync?.state === 'error' ? tripSync.detail : 'Waiting to sync');
}

// --- Trips screen: the three live trips ------------------------------------------------------------------
function renderTrips(tel) {
  show('fuel-rate', tel.fuelRate, 2);
  show('fuel-inst', tel.instantEconomy, 1);
  show('fuel-left', fuelLeft(), 1);
  show('fuel-range', rangeKm(), 0);
  $('fuel-flag').hidden = !!calibration.fuelCalibrated;
  for (const card of document.querySelectorAll('.live-trips .trip-card')) {
    const key = card.dataset.trip, trip = liveTrip(key);
    const src = trip ?? (key === 'auto' ? lastAuto : null);
    const f = src ? figures(src) : {};
    card.toggleAttribute('data-idle', key === 'auto' && !trip);
    const put = (name, text) => { const el = card.querySelector(`[data-f="${name}"]`); if (el.textContent !== text) el.textContent = text; };
    put('distance', fmtNum(f.distanceKm, 1));
    put('economy', fmtNum(f.economy, 1));
    put('fuel', fmtNum(f.fuelL, 2));
    put('time', src ? fmtDuration(ridingTime(f)) : '--');
    put('speed', fmtNum(f.avgSpeed, 0));
    put('when', key === 'auto'
      ? (trip ? (f.startedAt ? `Riding since ${fmtTime(f.startedAt)}` : 'Starting…')
        : lastAuto ? `Last trip ${fmtSpan(lastAuto.startedAt, lastAuto.endedAt)}. A new one starts with the engine.` : 'Starts by itself when the engine runs.')
      : f.startedAt ? `Since ${fmtSpan(f.startedAt)}` : 'Counts from your next ride.');
  }
  $('end-auto').disabled = !autoTrip;
}

// --- One trip, live or from the log -------------------------------------------------------------------------
let tripRef = null;             // { live: 'auto' | '0' | '1' } or { id }
let tripShown = null;           // the logged record, when tripRef.id
let tripReturn = 'trips', tripRoute = [], tripRouteAt = 0, tripMapNote = '', tripSignature = '', fitRoute = true;
async function openTrip(ref, from = view) {
  tripRef = ref;
  tripReturn = from === 'log' ? 'log' : 'trips';
  tripShown = null;
  if (ref.id) {
    tripShown = await tripStore?.getTrip(ref.id);
    if (!tripShown || tripShown.deleted) { notice('That trip is no longer in the log.'); return; }
  }
  tripRoute = []; tripRouteAt = 0; tripMapNote = ''; tripSignature = ''; fitRoute = true;
  setView('trip');
  loadRoute();
}
async function loadRoute() {
  const ref = tripRef;
  let route = [];
  tripMapNote = '';
  if (ref.live) {
    const t = liveTrip(ref.live);
    if (t?.startedAt && tripStore) route = await tripStore.pointsBetween(t.startedAt - 60000, Date.now()).catch(() => []);
  } else if (tripShown.route === null || tripShown.route === undefined) {
    try { route = tripShown.route = await tripSync.fetchRoute(tripShown.id); } catch { tripMapNote = 'The route is on the trip server, which cannot be reached right now.'; }
  } else route = tripShown.route;
  if (ref !== tripRef) return;
  tripRoute = route;
  tripRouteAt = Date.now();
  drawRoute();
}

function renderTripDetail() {
  if (!tripRef) { setView('trips'); return; }
  let src = tripRef.live ? liveTrip(tripRef.live) : tripShown;
  if (!src && tripRef.live === 'auto') { // the auto trip ended while open: show what was filed
    if (lastAuto) { tripRef = { id: lastAuto.id }; tripShown = lastAuto; src = lastAuto; } else { setView('trips'); return; }
  }
  const f = figures(src), live = !!tripRef.live;
  const kind = live ? liveKind(tripRef.live) : src.kind;
  const lean = v => fmtNum(v, 0);
  const rows = [
    ['Average economy', fmtNum(f.economy, 1), 'km/L'], ['Consumption', fmtNum(f.per100, 2), 'L/100 km'],
    ['Fuel used', fmtNum(f.fuelL, 2), 'L'], ['Average fuel rate', fmtNum(f.rateLh, 2), 'L/h'],
    ['Riding time', fmtDuration(f.movingS)], ['Engine time', fmtDuration(f.runS)],
    ['Average speed', fmtNum(f.avgSpeed, 0), 'km/h'], ['Top speed', fmtNum(f.maxSpeed, 0), 'km/h'],
    ['Peak revs', f.maxRpm ? fmtNum(f.maxRpm, 0) : '--', 'rpm'], ['Hottest coolant', fmtNum(f.maxCoolant, 0), '°C'],
    ['Most lean left', lean(f.maxLeanLeft), '°'], ['Most lean right', lean(f.maxLeanRight), '°'],
    ['Odometer', f.odoStart !== null && f.odoStart !== undefined ? `${fmtNum(f.odoStart, 1)} → ${fmtNum(f.odoEnd, 1)}` : '--', 'km', true]
  ];
  const title = TRIP_KINDS[kind] ?? 'Trip';
  const when = live ? (f.startedAt ? `${fmtSpan(f.startedAt)}, still running` : 'Counts from your next ride') : fmtSpan(f.startedAt, f.endedAt);
  const signature = JSON.stringify([title, when, fmtNum(f.distanceKm, 1), rows, live]);
  if (signature !== tripSignature) {
    tripSignature = signature;
    $('trip-title').textContent = title;
    $('trip-live').hidden = !live;
    $('trip-when').textContent = when;
    $('trip-distance').textContent = fmtNum(f.distanceKm, 1);
    $('trip-stats').innerHTML = rows.map(([label, v, unit, wide]) => `<div${wide ? ' class="wide-stat"' : ''}><dt>${label}</dt><dd>${v}${unit && v !== '--' ? `<small>${unit}</small>` : ''}</dd></div>`).join('');
    $('trip-back-text').textContent = tripReturn === 'log' ? 'Trip log' : 'Trips';
    $('trip-delete').hidden = live;
    $('trip-reset').hidden = !live;
    const reset = $('trip-reset');
    if (!reset.dataset.armed) { reset.lastChild.textContent = tripRef.live === 'auto' ? 'End trip' : 'Reset'; delete reset.dataset.label; }
  }
  $('trip-gpx').disabled = tripRoute.length < 2;
  if (live && Date.now() - tripRouteAt > 15000) { tripRouteAt = Date.now(); loadRoute(); }
}

// The route: an outline drawn here at once (works offline), replaced by an OpenStreetMap map when it loads.
const LEAFLET = { js: 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js', jsSri: 'sha256-20nQCchB9co0qIjJZRGuk2/Z9VM+kNiyxNV1lvTlZBo=',
  css: 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css', cssSri: 'sha256-p4NxAoJBhIIN+hmNHrzRCf9tD/miZyoHS5obTRR9BMY=' };
let leafletLoad = null, leafletMap = null, leafletLayer = null;
function loadLeaflet() {
  if (window.L?.map) return Promise.resolve(window.L);
  leafletLoad ??= new Promise((ok, fail) => {
    const css = Object.assign(document.createElement('link'), { rel: 'stylesheet', href: LEAFLET.css, integrity: LEAFLET.cssSri, crossOrigin: 'anonymous' });
    const js = Object.assign(document.createElement('script'), { src: LEAFLET.js, integrity: LEAFLET.jsSri, crossOrigin: 'anonymous' });
    js.onload = () => (window.L?.map ? ok(window.L) : fail(Error('no map library')));
    js.onerror = () => { leafletLoad = null; js.remove(); fail(Error('map library unavailable')); };
    document.head.append(css, js);
  });
  return leafletLoad;
}
function drawRoute() {
  const route = tripRoute;
  if (route.length < 2) {
    $('trip-route').hidden = true;
    $('trip-map').hidden = true;
    $('trip-map-note').textContent = tripMapNote || (!gpsOn ? 'No route: GPS recording is off (Trip log, Sync and GPS).'
      : tripRef?.live ? 'No route yet. GPS points are saved while the reader is connected and the bike is moving.'
      : 'No route was recorded for this trip.');
    return;
  }
  const d = routePath(route, 600, 400, 18);
  $('trip-route-path').setAttribute('d', d);
  const pts = d.match(/-?[\d.]+,-?[\d.]+/g);
  const at = (el, p) => { const [x, y] = p.split(','); el.setAttribute('cx', x); el.setAttribute('cy', y); };
  at($('trip-route-start'), pts[0]); at($('trip-route-end'), pts.at(-1));
  if ($('trip-map').hidden) $('trip-route').hidden = false;
  const km = route.reduce((sum, p, i) => (i ? sum + Math.hypot((p[0] - route[i - 1][0]) * 111.32, (p[1] - route[i - 1][1]) * 111.32 * Math.cos(p[0] * Math.PI / 180)) : 0), 0);
  const note = `${route.length.toLocaleString()} GPS points, ${km.toFixed(1)} km by GPS. Green is the start, red the end.`;
  $('trip-map-note').textContent = note;
  loadLeaflet().then(L => showLeaflet(L, route)).catch(() => {
    $('trip-map-note').textContent = `${note} The map needs a connection; this is the outline.`;
  });
}
function showLeaflet(L, route) {
  if (route !== tripRoute || view !== 'trip') return;
  $('trip-map').hidden = false;
  $('trip-route').hidden = true;
  if (!leafletMap) {
    leafletMap = L.map('trip-map', { zoomControl: true, attributionControl: true });
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors' }).addTo(leafletMap);
    leafletLayer = L.layerGroup().addTo(leafletMap);
  }
  leafletLayer.clearLayers();
  const css = getComputedStyle(document.documentElement), ll = route.map(p => [p[0], p[1]]);
  L.polyline(ll, { color: css.getPropertyValue('--accent').trim() || '#ff6a00', weight: 5, opacity: 0.9 }).addTo(leafletLayer);
  L.circleMarker(ll[0], { radius: 7, color: '#fff', weight: 2, fillColor: '#2fd66f', fillOpacity: 1 }).bindTooltip('Start').addTo(leafletLayer);
  L.circleMarker(ll.at(-1), { radius: 7, color: '#fff', weight: 2, fillColor: '#ff3d30', fillOpacity: 1 }).bindTooltip('End').addTo(leafletLayer);
  leafletMap.invalidateSize();
  if (fitRoute) { leafletMap.fitBounds(L.latLngBounds(ll).pad(0.12)); fitRoute = false; }
}

function download(name, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// --- Trip log ---------------------------------------------------------------------------------------------
async function refreshLog() {
  if (!tripStore || logLoading) return;
  logLoading = true;
  try {
    logTrips = await tripStore.trips();
    lastAuto = logTrips.find(t => t.kind === 'auto') ?? null;
    logDirty = false;
  } finally { logLoading = false; }
}
function renderLog() {
  if (logDirty) refreshLog();
  renderSyncState(tripSync?.busy ? 'Syncing…' : undefined);
  if ($('gps-state').textContent !== gpsText) $('gps-state').textContent = gpsText;
  const filter = $('log-filter').value;
  const list = logTrips.filter(t => !filter || t.kind === filter);
  const signature = filter + list.map(t => `${t.id}${t.updatedAt}${t.syncedAt}${t.route?.length}`).join();
  if (signature === logSignature) return;
  logSignature = signature;
  const items = [];
  let month = '';
  for (const t of list) {
    const m = new Date(t.startedAt).toLocaleDateString([], { month: 'long', year: 'numeric' });
    if (m !== month) { month = m; items.push(`<li class="log-month">${m}</li>`); }
    const facts = [fmtDuration(ridingTime(t)) + ' riding', t.avgSpeed ? `avg ${fmtNum(t.avgSpeed, 0)} km/h` : '', t.maxSpeed ? `top ${fmtNum(t.maxSpeed, 0)} km/h` : '',
      t.odoStart !== null ? `odo ${fmtNum(t.odoStart, 0)}–${fmtNum(t.odoEnd, 0)} km` : ''].filter(Boolean).join(' · ');
    items.push(`<li><button type="button" class="log-item" data-id="${t.id}">
      <svg class="log-thumb" viewBox="0 0 76 52" aria-hidden="true"><path d="${t.route?.length > 1 ? routePath(t.route, 76, 52, 5) : ''}"/></svg>
      <span class="log-main"><b><span class="log-kind">${TRIP_KINDS[t.kind] ?? 'Trip'}</span>${fmtSpan(t.startedAt, t.endedAt)}<i class="log-sync"${t.syncedAt === t.updatedAt ? ' data-synced title="On the trip server"' : ' title="Only on this device so far"'}></i></b><span>${facts}</span></span>
      <span class="log-figs"><span>${fmtNum(t.distanceKm, 1)}<small>km</small></span><span>${fmtNum(t.economy, 1)}<small>km/L</small></span></span>
    </button></li>`);
  }
  $('log-list').innerHTML = items.join('');
  $('log-empty').hidden = list.length > 0;
  if (!list.length && logTrips.length) $('log-empty').hidden = false;
}
function fillSyncForm() {
  if (document.activeElement !== $('sync-url')) $('sync-url').value = syncSettings.url;
  if (document.activeElement !== $('sync-token')) $('sync-token').value = syncSettings.token;
  $('gps-on').checked = gpsOn;
}

function renderClock() {
  $('clock').textContent = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

// ===========================================================================
// Bus
// ===========================================================================
const knownAs = new Map();
for (const s of KTM_MAP) knownAs.set(`S:D:${s.id}`, [...(knownAs.get(`S:D:${s.id}`) || []), s.label]);
function labelsFor(key) {
  const own = signals.filter(s => frameKey({ ...s, remote: false }) === key).map(s => s.name);
  return [...new Set([...(knownAs.get(key) || []), ...own])].join(', ');
}

function cell(text, className) {
  const td = document.createElement('td');
  td.textContent = text;
  if (className) td.className = className;
  return td;
}

function renderBus() {
  const now = deviceNow();
  const filter = $('filter').value.trim().replace(/^0x/i, '').toUpperCase();
  const onlyUnknown = $('hide-known').checked;
  let hidden = 0;
  const list = [...rows().entries()].filter(([, r]) => hex(r.frame.id, r.frame.extended ? 8 : 3).includes(filter))
    .filter(([key]) => { const known = !!labelsFor(key); if (onlyUnknown && known) hidden++; return !(onlyUnknown && known); })
    .sort(([, a], [, b]) => a.frame.extended - b.frame.extended || a.frame.id - b.frame.id);
  const body = document.createDocumentFragment();
  for (const [key, r] of list) {
    const f = r.frame, age = Math.max(0, (now - f.us) / 1000);
    const tr = document.createElement('tr');
    if (age > 2000) tr.className = 'stale';
    const data = document.createElement('td');
    data.className = 'bytes';
    if (f.remote) data.textContent = 'remote request';
    f.data.forEach((byte, i) => {
      const b = document.createElement('span');
      if (now - r.changedAt[i] < 700000) b.className = 'changed';
      b.textContent = hex(byte, 2);
      data.append(b);
    });
    tr.append(cell(idLabel(f.id, f.extended), 'id'), data, cell(r.count.toLocaleString(), 'num'),
      cell(r.interval === null ? '--' : `${r.interval.toFixed(r.interval < 10 ? 1 : 0)} ms`, 'num'),
      cell(age > 1000 ? `${(age / 1000).toFixed(1)} s` : `${Math.round(age)} ms`, 'num'), cell(labelsFor(key), 'known'));
    body.append(tr);
  }
  $('frames').replaceChildren(body);
  $('hidden-count').textContent = onlyUnknown && hidden ? `(${hidden} known hidden)` : '';
  $('frames-empty').hidden = list.length > 0;
  $('frames-empty').textContent = store.rows.size ? (onlyUnknown && hidden ? 'Every ID seen so far is already known. Change something on the bike.' : 'No IDs match the filter.') : 'No frames yet. Connect the reader and switch the ignition on.';
  $('received').textContent = (status?.received ?? 0).toLocaleString();
  $('rate').textContent = rate.toLocaleString();
  $('unique').textContent = store.rows.size;
  const losses = (status?.driverMissed ?? 0) + (status?.driverOverruns ?? 0) + (status?.linkDropped ?? 0) + (status?.rawSkipped ?? 0);
  $('losses').textContent = losses.toLocaleString();
  $('losses').title = status ? `CAN driver missed ${status.driverMissed + status.driverOverruns}, Bluetooth dropped ${status.linkDropped} packets, raw frames skipped ${status.rawSkipped}, bus errors ${status.busErrors}` : '';
  $('export').disabled = store.size === 0;
  $('buffer-detail').textContent = `${store.size.toLocaleString()} records kept for export${store.evicted ? `, ${store.evicted.toLocaleString()} oldest dropped` : ''}. Marked bytes changed in the last 0.7 s.`;
}

function syncControls() {
  const live = link === 'connected';
  $('apply').disabled = !live;
  $('stop').disabled = !live || !status?.running;
  $('hunt-baseline').disabled = !live || hunting;
  $('hunt-action').disabled = !live || hunting || !baselineDone;
  const hasOtaFile = $('ota-file').files?.length > 0;
  $('ota-flash').disabled = !live || !transport.ota || !hasOtaFile || otaBusy;
  if (live && !transport.ota && !otaBusy) {
    $('ota-state').textContent = 'Connected reader does not have BLE OTA yet; flash once via USB.';
  } else if (live && transport.ota && !otaBusy && !hasOtaFile) {
    $('ota-state').textContent = 'BLE OTA ready. Choose firmware.bin to update wirelessly.';
  }
  $('device-detail').textContent = !live ? 'Connect to the reader to control capture.'
    : status?.error ? `Reader error: ${status.error}. Check wiring and bus speed.`
    : !status?.running ? 'Capture is stopped.'
    : status.lastFrameUs && status.uptimeUs - status.lastFrameUs > 2e6 ? `Listening at ${status.bitrate / 1000} kbit/s, but no frames. Is the ignition on?`
    : `Listening at ${status?.bitrate / 1000} kbit/s on GPIO5, listen-only.${status?.busErrors ? ` ${status.busErrors} bus errors: check the bus speed.` : ''}`;
}

// ===========================================================================
// Find an ID
// ===========================================================================
const TARGETS = [
  { key: 'indicator-left', name: 'Left indicator', action: 'Switch the left indicator on and off three times.' },
  { key: 'indicator-right', name: 'Right indicator', action: 'Switch the right indicator on and off three times.' },
  { key: 'high-beam', name: 'High beam', action: 'Switch high beam on before you press record and keep it on.', held: true },
  { key: 'horn', name: 'Horn', action: 'Tap the horn five or six times.' },
  { key: 'rear-brake', name: 'Rear brake', action: 'Press and release the rear brake pedal several times.' },
  { key: 'front-brake-switch', name: 'Front brake switch', action: 'Pull and release the front brake lever several times. Pressure is already on 0x290; this looks for the light switch.' },
  { key: 'abs-mode', name: 'ABS mode', action: 'Change the ABS mode in the dash menu and back, twice.' },
  { key: 'menu-buttons', name: 'Handlebar menu buttons', action: 'Press one menu button repeatedly. Repeat the search for each button.' },
  { key: 'qs-setting', name: 'Quickshifter on/off setting', action: 'Open the dash menu and switch the quickshifter off, then on, then off and on again. Leave the bike stationary.' },
  { key: 'hazards', name: 'Hazard lights', action: 'Switch the hazards on and off twice.' },
  { key: 'other', name: 'Something else', action: 'Operate the control repeatedly, or hold it for the whole recording if it stays on.' }
];
let hunting = false, baselineDone = false, liveCandidates = [];

function fillTargets() {
  $('hunt-target').replaceChildren(...TARGETS.map(t => new Option(t.name, t.key)));
  const sync = () => {
    const t = TARGETS.find(x => x.key === $('hunt-target').value);
    $('hunt-how').textContent = t.held ? 'A held control: keep it on for the whole second recording.' : 'A control you switch: work it several times during the second recording.';
    $('hunt-action-hint').textContent = `${t.action} 8 seconds.`;
    baselineDone = false; $('baseline-state').textContent = ''; $('action-state').textContent = '';
    $('hunt-results-wrap').hidden = true;
    syncControls();
  };
  $('hunt-target').addEventListener('change', sync);
  sync();
}

function record(phase, seconds, label) {
  hunting = true; syncControls();
  hunter.begin(phase);
  if (demo && phase === 'action') transport.held = $('hunt-target').value;
  let left = seconds;
  $(label).textContent = `${left} s`;
  const timer = setInterval(() => {
    left--;
    $(label).textContent = left > 0 ? `${left} s` : 'Done';
    if (left > 0) return;
    clearInterval(timer);
    hunter.end();
    if (demo) transport.held = null;
    hunting = false;
    if (phase === 'baseline') baselineDone = true;
    else showCandidates();
    syncControls();
  }, 1000);
}

function showCandidates() {
  const target = TARGETS.find(t => t.key === $('hunt-target').value);
  liveCandidates = hunter.results(12);
  const body = document.createDocumentFragment();
  liveCandidates.forEach((c, n) => {
    const tr = document.createElement('tr');
    const save = document.createElement('button');
    save.type = 'button'; save.className = 'quiet small'; save.textContent = 'Save';
    save.addEventListener('click', () => openSignalDialog({ name: target.key === 'other' ? '' : target.name, id: c.id, extended: c.extended,
      start: c.byte ?? 0, length: 1, mask: c.mask, unit: c.mask ? 'on/off' : '' }));
    if (c.byte === null) save.disabled = true;
    const live = cell('--', 'num live');
    live.dataset.n = n;
    tr.append(cell(idLabel(c.id, c.extended), 'id'), cell(c.byte === null ? 'all' : `D${c.byte}`),
      cell(c.mask ? maskLabel(c.mask) : c.byte === null ? '--' : 'whole byte'), cell(c.detail), live, document.createElement('td'));
    tr.lastChild.append(save);
    body.append(tr);
  });
  $('hunt-results').replaceChildren(body);
  $('hunt-none').hidden = liveCandidates.length > 0;
  $('hunt-results-wrap').hidden = false;
}

function renderFind() {
  document.querySelectorAll('#hunt-results .live').forEach(td => {
    const c = liveCandidates[td.dataset.n];
    const f = rows().get(c.key)?.frame;
    if (!f || c.byte === null) { td.textContent = f ? 'present' : '--'; return; }
    const byte = f.data[c.byte];
    td.textContent = c.mask ? ((byte & c.mask) ? 'on' : 'off') : hex(byte, 2);
  });
}

// ===========================================================================
// Signals and calibration
// ===========================================================================
const SOURCE = { confirmed: ['Confirmed on your bike', 'confirmed'], capture: ['From your capture, check vs dash', 'capture'],
  ktm: ['KTM family, check it', 'ktm'], calibrate: ['Needs calibration', 'calibrate'], absent: ['ID not sent on your bike', 'absent'] };
function buildMap() {
  $('ktm-map').replaceChildren(...KTM_MAP.map(s => {
    const tr = document.createElement('tr');
    const badge = document.createElement('span');
    const [text, cls] = SOURCE[s.source];
    badge.className = `badge ${cls}`; badge.textContent = text;
    const live = cell('--', 'num'); live.dataset.key = s.key;
    tr.append(cell(s.label), cell(idLabel(s.id, false), 'id'), cell(s.where), cell(s.rule), live, document.createElement('td'));
    tr.lastChild.append(badge);
    return tr;
  }));
}

const formatLive = v => v === undefined || v === null ? '--' : typeof v === 'boolean' ? (v ? '1' : '0') : typeof v === 'number' ? v.toLocaleString(undefined, { maximumFractionDigits: 1 }) : v;
let signalSignature = '';
const swatches = (name, current) => PALETTES.map(p => `<label class="swatch" data-palette="${p.id}"><input type="radio" name="${name}" value="${p.id}"${current === p.id ? ' checked' : ''}><span class="dot"></span>${p.name}</label>`).join('');
function renderPalettePicker() {
  $('palette-picker').innerHTML = Object.keys(PALETTE_DEFAULT).map(mode => `<fieldset class="palette-row">
    <legend>${icon(RIDE_MODE_ICONS[mode])}${mode}</legend>
    <label class="design-select">Design <select name="design-${mode}">${DESIGNS.map(d => `<option value="${d.id}"${designOf(mode) === d.id ? ' selected' : ''}>${d.name}</option>`).join('')}</select></label>
    ${swatches(`palette-${mode}`, palettes[mode])}
  </fieldset>`).join('');
}
// The Customise dialog on the Ride screen: the design and colours of the ride mode the bike is in, then the values.
// Settings on the unit work like a phone settings app: the sections on the left, one section on
// the right, nothing to scroll.
function unitSettingsTabs() {
  const cal = document.querySelector('#view-signals .calibration');
  const blocks = [...cal.querySelectorAll(':scope > .cal-block:not(.unit-hide)')];
  const tabs = document.createElement('div');
  tabs.className = 'set-tabs';
  tabs.setAttribute('role', 'tablist');
  const pick = i => blocks.forEach((block, j) => {
    block.classList.toggle('active', i === j);
    tabs.children[j].setAttribute('aria-selected', String(i === j));
  });
  blocks.forEach((block, i) => {
    const tab = document.createElement('button');
    tab.type = 'button';
    tab.setAttribute('role', 'tab');
    tab.textContent = block.querySelector('h2').textContent;
    tab.addEventListener('click', () => pick(i));
    tabs.append(tab);
  });
  const look = document.createElement('button'); // the ride-screen designs and colours, per ride mode
  look.type = 'button';
  look.textContent = 'Theme';
  look.addEventListener('click', () => $('edit-tiles').click());
  tabs.append(look);
  cal.prepend(tabs);
  pick(0);
}

function fillLookPicker() {
  const mode = lookMode();
  $('look-title').textContent = `Design for ${mode} mode`;
  $('design-picker').innerHTML = DESIGNS.map(d => `<label class="design-card" data-palette="${palettes[mode]}">
    <input type="radio" name="look-design" value="${d.id}"${designOf(mode) === d.id ? ' checked' : ''}>
    <svg viewBox="0 0 96 54" aria-hidden="true">${DESIGN_THUMBS[d.id] ?? ''}</svg>
    <b>${d.name}${DESIGN_DEFAULT[mode] === d.id ? ' <small>default</small>' : ''}</b><span>${d.note}</span></label>`).join('');
  $('palette-picker-mode').innerHTML = swatches('look-palette', palettes[mode]);
}
function setLook(mode, { design, palette }) {
  if (design) { designs[mode] = design; save(keys.design, designs); }
  if (palette) { palettes[mode] = palette; save(keys.palette, palettes); }
  applyLook();
  renderPalettePicker();
}

function fillShiftForm() {
  $('shift-on').checked = shift.on;
  $('shift-1').value = shift.stage1;
  $('shift-2').value = shift.stage2;
  $('shift-state').textContent = shift.on
    ? `On: orange frame from ${shift.stage1.toLocaleString()} rpm, full orange screen from ${shift.stage2.toLocaleString()} rpm.`
    : 'Off.';
}

// Rear-view bike that leans to the measured angle: left of the screen is the rider's left, so it matches looking at the bike from behind.
const leanMax = { left: 0, right: 0 };
function renderLean(tel) {
  const lean = tel.lean, shown = lean === undefined ? 0 : Math.max(-60, Math.min(60, lean));
  const rad = shown * Math.PI / 180;
  $('lean-bike').setAttribute('transform', `rotate(${shown.toFixed(1)} 180 214)`);
  $('lean-tip').setAttribute('cx', (180 + 168 * Math.sin(rad)).toFixed(1));
  $('lean-tip').setAttribute('cy', (214 - 168 * Math.cos(rad)).toFixed(1));
  $('lean-tip').style.visibility = lean === undefined ? 'hidden' : 'visible';
  if (lean !== undefined) { leanMax.left = Math.max(leanMax.left, -lean); leanMax.right = Math.max(leanMax.right, lean); }
  $('lean-readout').textContent = lean === undefined ? '--' : Math.abs(lean) < 1 ? 'Upright' : `${Math.abs(lean).toFixed(0)}° ${lean < 0 ? 'left' : 'right'}`;
  $('lean-extremes').textContent = `Most left ${Math.round(leanMax.left)}° · most right ${Math.round(leanMax.right)}°`;
}

function renderSignals() {
  const tel = telemetry();
  document.querySelectorAll('#ktm-map [data-key]').forEach(td => { td.textContent = formatLive(tel[td.dataset.key]); });
  $('cal-speed-state').textContent = calibration.speedCalibrated
    ? `${calibration.speedManual ? 'Manual calibration' : 'Set from the odometer'}: 1 raw step = ${calibration.speedScale.toPrecision(4)} km/h.`
    : `Auto-calibrating against 0x55A odometer (${autoSpeed.totalKm.toFixed(1)} / ${AUTO_SPEED_MIN_KM} km). Using ${DEFAULT_CALIBRATION.speedScale} km/h per step meanwhile.`;
  $('cal-fuel-state').textContent = `${calibration.fuelCalibrated ? 'Calibrated' : 'Not calibrated, using a guess'}: ${(calibration.fuelScale ?? DEFAULT_CALIBRATION.fuelScale).toPrecision(3)} L/h per step. Trip 2 has counted ${trips[1].fuelL.toFixed(2)} L, so about ${fuelLeft().toFixed(1)} of ${tankL()} L is left.`;
  if (document.activeElement !== $('cal-tank-value')) $('cal-tank-value').value = tankL();
  if (!$('cal-brake').disabled) $('cal-brake-state').textContent = `100 % = raw ${(calibration.brakeMax ?? DEFAULT_CALIBRATION.brakeMax).toLocaleString()}. Raw now: ${tel.frontBrake?.toLocaleString() ?? '--'}.`;
  $('cal-lean-state').textContent = `Upright is raw ${calibration.leanZero}, ${calibration.leanScale.toPrecision(3)}° per step${calibration.leanCalibrated ? ' (your angle)' : ''}. Raw now: ${tel.leanRaw ?? '--'}.`;

  renderLean(tel);

  const signature = JSON.stringify(signals);
  if (signature !== signalSignature) {
    signalSignature = signature;
    $('signals').replaceChildren(...signals.map((s, i) => {
      const card = document.createElement('article');
      card.className = 'signal';
      const head = document.createElement('header');
      const name = document.createElement('strong'); name.textContent = s.name;
      const remove = document.createElement('button');
      remove.type = 'button'; remove.className = 'quiet small'; remove.textContent = 'Delete'; remove.dataset.remove = i;
      head.append(name, remove);
      const value = document.createElement('div'); value.className = 'signal-value';
      const meta = document.createElement('p'); meta.className = 'hint';
      meta.textContent = `${idLabel(s.id, s.extended)} · D${s.start}${s.length > 1 ? `-D${s.start + s.length - 1}` : ''}${s.mask ? ` · bits ${maskLabel(s.mask)}` : ''} · ×${s.scale} ${s.offset ? `+ ${s.offset}` : ''}`;
      card.append(head, value, meta);
      return card;
    }));
    $('signals-empty').hidden = signals.length > 0;
  }
  const now = deviceNow();
  signals.forEach((s, i) => {
    const f = rows().get(frameKey({ ...s, remote: false }))?.frame;
    const v = f && now - f.us < 2e6 ? decodeSignal(f, s) : null;
    const el = $('signals').children[i]?.querySelector('.signal-value');
    if (el) el.textContent = v === null ? '--' : `${v.toLocaleString(undefined, { maximumFractionDigits: 2 })} ${s.unit}`;
  });
}

function openSignalDialog(prefill = {}) {
  const form = $('signal-form');
  form.reset();
  $('signal-error').textContent = '';
  if (prefill.name !== undefined) $('signal-name').value = prefill.name;
  if (prefill.id !== undefined) $('signal-id').value = hex(prefill.id, prefill.extended ? 8 : 3);
  if (prefill.extended !== undefined) $('signal-format').value = String(prefill.extended);
  if (prefill.start !== undefined) $('signal-start').value = prefill.start;
  if (prefill.length !== undefined) $('signal-length').value = prefill.length;
  $('signal-mask').value = prefill.mask ? maskLabel(prefill.mask) : '';
  if (prefill.unit !== undefined) $('signal-unit').value = prefill.unit;
  $('signal-dialog').showModal();
}

function wheelRaw() {
  return decodeKtm(store.rows, calibration, deviceNow()).speedFilteredRaw ?? null;
}

// ===========================================================================
// Wiring
// ===========================================================================
// A stray tap must not wipe a trip: the first tap arms the button, a second within 3 s confirms.
function confirmTap(button, action) {
  const text = button.lastChild;
  if (button.dataset.armed) {
    clearTimeout(button.armTimer);
    delete button.dataset.armed;
    text.textContent = button.dataset.label;
    action();
    return;
  }
  button.dataset.label ??= text.textContent;
  button.dataset.armed = 'true';
  text.textContent = 'Tap again';
  button.armTimer = setTimeout(() => { delete button.dataset.armed; text.textContent = button.dataset.label; }, 3000);
}

const VIEWS = ['ride', 'trips', 'trip', 'log', 'bus', 'find', 'signals'];
const BEHIND_RIDE = ['trips', 'trip', 'log']; // screens behind the ride display
function setView(next) {
  if (view === 'trip' && next !== 'trip') tripRef = null;
  view = next;
  history.replaceState(null, '', `#${next}`); // A reload, or a saved link, opens the same page.
  const key = BEHIND_RIDE.includes(next) ? 'trips' : next;
  if (next === 'log') { logSignature = ''; logDirty = true; fillSyncForm(); }
  document.querySelectorAll('.view-btn').forEach(b => b.dataset.view === key ? b.setAttribute('aria-current', 'page') : b.removeAttribute('aria-current'));
  for (const v of VIEWS) $(`view-${v}`).hidden = v !== next;
  render();
}

const KEYS_SHOW_MS = 4000;
function syncKeys() {
  const auto = view === 'ride' && engineRunning;
  if (auto === document.body.classList.contains('keys-auto')) return;
  document.body.classList.toggle('keys-auto', auto);
  document.body.classList.remove('keys-shown');
}
function showKeys() {
  if (!document.body.classList.contains('keys-auto')) return;
  document.body.classList.add('keys-shown');
  clearTimeout(keysTimer);
  keysTimer = setTimeout(() => document.body.classList.remove('keys-shown'), KEYS_SHOW_MS);
}

// 0x12D is the raw ABS tone-wheel pulse count, so each render tick (~45ms) can show a different raw
// step even at a steady road speed — that reads as "irregular" even though the signal itself is right.
// Smooth what's displayed, not what's calibrated: wheelRaw() above still reads the instantaneous raw
// value for the calibration form. Snap straight to 0 so a real stop still reads immediately, matching
// the sensor's own cutoff below ~3 km/h.
let speedSmoothed = null, fuelSmoothed = null;
function smoothSpeed(tel) {
  if (tel.speed === undefined) { speedSmoothed = null; return; }
  const raw = tel.speed;
  speedSmoothed = raw <= 0.05 || speedSmoothed === null ? raw : speedSmoothed + (raw - speedSmoothed) * 0.3;
  tel.speed = speedSmoothed;
}
function smoothEconomy(tel) {
  if (tel.fuelRate === undefined) { fuelSmoothed = null; return; }
  fuelSmoothed = tel.fuelRaw === 0 ? 0 : fuelSmoothed === null ? tel.fuelRate : fuelSmoothed + (tel.fuelRate - fuelSmoothed) * 0.3;
  tel.fuelRate = fuelSmoothed;
  if (tel.speed === undefined || tel.speed < 3) tel.instantEconomy = null;
  else if (tel.fuelRaw === 0 && tel.speed >= 5) tel.instantEconomy = 99.9;
  else tel.instantEconomy = fuelSmoothed > 0 ? Math.min(99.9, tel.speed / fuelSmoothed) : null;
}

function render() {
  const tel = telemetry();
  smoothSpeed(tel);
  smoothEconomy(tel);
  renderLamps(tel);
  syncKeys(); // uses the engine state from the previous frame
  if (view !== 'ride') document.body.classList.remove('shift-1', 'shift-2'); // the shift light only covers the Ride screen
  if (view === 'ride') { renderRide(tel); renderTiles(tel); }
  else if (view === 'trips') renderTrips(tel);
  else if (view === 'trip') renderTripDetail();
  else if (view === 'log') renderLog();
  else if (view === 'bus') renderBus();
  else if (view === 'find') renderFind();
  else renderSignals();
}

let lastFrameAt = 0, lastTripSave = 0;
function loop(t) {
  if (t - lastFrameAt > 45) { if (!paused || view !== 'bus') render(); lastFrameAt = t; }
  if (t - lastTripSave > 5000) {
    if (autoTripEnded(autoTrip, Date.now())) finishAutoTrip();
    saveTrips(); save(keys.autoSpeed, autoSpeed); lastTripSave = t; renderClock();
    if (Date.now() - lastAutoSync > 5 * 60000 && navigator.onLine !== false) syncSoon(0);
  }
  requestAnimationFrame(loop);
}

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  $('theme-text').textContent = theme === 'dark' ? 'Day' : 'Night';
  $('theme-icon').setAttribute('href', theme === 'dark' ? '#i-sun' : '#i-moon');
  document.querySelector('meta[name=theme-color]').content = theme === 'dark' ? '#000000' : '#f3f6f7';
}

document.querySelectorAll('.view-btn').forEach(b => b.addEventListener('click', () => setView(b.dataset.view)));
$('connect').addEventListener('click', toggleConnection);
$('theme').addEventListener('click', () => {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  applyTheme(next);
  save(keys.theme, next);
});
$('tiles').addEventListener('click', e => { if (e.target.closest('.tile.link')) setView('trips'); });
$('view-ride').querySelector('.stage').addEventListener('click', e => { if (e.target.closest('.slot.link')) setView('trips'); });
$('open-trips').addEventListener('click', () => setView('trips'));
$('state-action').addEventListener('click', toggleConnection);
document.addEventListener('pointerdown', showKeys);
document.querySelector('.keys').addEventListener('focusin', showKeys);
$('state-dismiss').addEventListener('click', () => { dismissedScreen = shownScreen; });
$('trips-back').addEventListener('click', () => setView('ride'));
$('edit-tiles').addEventListener('click', () => { fillLookPicker(); fillTileSlots(); $('tiles-dialog').showModal(); });
$('tiles-dialog').addEventListener('change', e => {
  if (e.target.name === 'look-design') setLook(lookMode(), { design: e.target.value });
  else if (e.target.name === 'look-palette') setLook(lookMode(), { palette: e.target.value });
  else return;
  fillLookPicker();
});
$('tiles-add').addEventListener('click', () => {
  tiles.push(Object.keys(WIDGETS).find(k => !tiles.includes(k)) ?? 'odometer');
  saveTiles(); fillTileSlots();
});
$('tiles-default').addEventListener('click', () => { tiles = [...DEFAULT_TILES]; saveTiles(); fillTileSlots(); });

// Trips, trip details, trip log
$('view-trips').addEventListener('click', e => {
  const open = e.target.closest('[data-open-trip]');
  if (!open) return;
  const key = open.dataset.openTrip;
  if (key === 'auto' && !autoTrip) {
    if (lastAuto) openTrip({ id: lastAuto.id }, 'trips');
    else notice('No auto trip yet. One starts by itself when the engine runs with the reader connected.');
    return;
  }
  openTrip({ live: key }, 'trips');
});
const filedText = (rec, what) => (rec ? `${what} saved to the trip log.` : `${what}: too short to keep in the log.`);
$('end-auto').addEventListener('click', e => confirmTap(e.currentTarget, () => {
  finishAutoTrip().then(rec => notice(filedText(rec, 'Auto trip ended and')));
}));
$('open-log').addEventListener('click', () => setView('log'));
$('log-back').addEventListener('click', () => setView('trips'));
$('trip-back').addEventListener('click', () => setView(tripReturn));
$('log-filter').addEventListener('change', () => { logSignature = ''; renderLog(); });
$('log-list').addEventListener('click', e => {
  const item = e.target.closest('.log-item');
  if (item) openTrip({ id: item.dataset.id }, 'log');
});
$('trip-gpx').addEventListener('click', () => {
  const rec = tripRef?.live ? tripRecord(liveTrip(tripRef.live), liveKind(tripRef.live), { route: tripRoute }) : { ...tripShown, route: tripRoute };
  download(`adv390-${rec.kind}-${new Date(rec.startedAt).toISOString().slice(0, 16).replace(/[:T]/g, '-')}.gpx`, toGpx(rec), 'application/gpx+xml');
});
$('trip-reset').addEventListener('click', e => confirmTap(e.currentTarget, () => {
  const key = tripRef?.live;
  if (key === 'auto') finishAutoTrip().then(rec => notice(filedText(rec, 'Auto trip ended and')));
  else if (key !== undefined) resetTrip(Number(key)).then(rec => notice(rec ? `Trip ${Number(key) + 1} saved to the trip log and reset.` : `Trip ${Number(key) + 1} reset.`));
  setView('trips');
}));
$('trip-delete').addEventListener('click', e => confirmTap(e.currentTarget, async () => {
  if (!tripShown) return;
  await tripStore.deleteTrip(tripShown.id);
  if (lastAuto?.id === tripShown.id) lastAuto = null;
  logDirty = true;
  syncSoon();
  notice('Trip deleted from the log.');
  setView(tripReturn);
}));
$('sync-form').addEventListener('submit', e => {
  e.preventDefault();
  const url = $('sync-url').value.trim();
  if (url && !/^https?:\/\//i.test(url)) { notice('The trip server address starts with https:// (or http:// on your own network).'); return; }
  Object.assign(syncSettings, { url, token: $('sync-token').value.trim(), enabled: true });
  save(keys.sync, syncSettings);
  runSync(true);
});
$('sync-now').addEventListener('click', () => runSync(true));
$('gps-on').addEventListener('change', () => { gpsOn = $('gps-on').checked; save(keys.gps, gpsOn); syncGps(); });
window.addEventListener('online', () => syncSoon(0));

$('bitrate').addEventListener('change', () => { $('bitrate').dataset.edited = 'true'; });
$('capture-form').addEventListener('submit', async e => {
  e.preventDefault();
  try {
    await transport.send(commands.start(Number($('bitrate').value)));
    delete $('bitrate').dataset.edited;
    notice('');
  } catch (err) { notice(`Could not start capture: ${err.message}`); }
});
$('stop').addEventListener('click', () => transport.send(commands.stop()).catch(err => notice(`Could not stop capture: ${err.message}`)));
$('stream-mode').addEventListener('change', () => {
  if (link !== 'connected') return;
  transport.send(commands.mode($('stream-mode').value === 'raw')).catch(err => notice(`Could not change mode: ${err.message}`));
});
$('pause').addEventListener('click', () => {
  paused = !paused;
  frozenRows = paused ? new Map(store.rows) : null;
  $('pause').textContent = paused ? 'Resume' : 'Pause';
});
$('hide-known').checked = load(keys.hideKnown, true);
$('hide-known').addEventListener('change', () => { save(keys.hideKnown, $('hide-known').checked); renderBus(); });
$('clear').addEventListener('click', () => { store.clear(); frozenRows = paused ? new Map() : null; });
$('export').addEventListener('click', () => {
  const url = URL.createObjectURL(new Blob([toCsv(store.frames())], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = `adv390-can-${new Date().toISOString().replace(/[:.]/g, '-')}${status?.mode === 'raw' ? '' : '-latest-per-id'}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

$('hunt-baseline').addEventListener('click', () => record('baseline', 5, 'baseline-state'));
$('hunt-action').addEventListener('click', () => record('action', 8, 'action-state'));

$('cal-speed').addEventListener('submit', e => {
  e.preventDefault();
  const raw = wheelRaw();
  if (!raw || raw < 10) { notice('Spin the rear wheel faster first (raw 0x12D is too low to calibrate accurately).'); return; }
  const nextScale = Number($('cal-speed-value').value) / raw;
  if (!Number.isFinite(nextScale) || nextScale <= 0 || nextScale > 1) { notice('Calculated speed scale is out of range. Check Dash speed and try again.'); return; }
  calibration = { ...calibration, speedScale: nextScale, speedCalibrated: true, speedManual: true, speedAuto: false };
  save(keys.calibration, calibration);
  notice('Speed calibrated manually against your speedometer.');
});
$('cal-speed-auto').addEventListener('click', () => {
  const s = autoSpeed.scale();
  calibration = {
    ...calibration,
    speedManual: false,
    speedAuto: s !== null,
    speedCalibrated: s !== null,
    speedScale: s ?? DEFAULT_CALIBRATION.speedScale
  };
  save(keys.calibration, calibration);
  notice(s !== null ? `Speed set to auto-calibration (${s.toPrecision(4)} from odometer).` : 'Auto-calibration enabled; ride 0.5 km for automatic lock.');
});
// A new fuel scale: the fuel already counted (trips, the auto trip, the fuel-left base) changes with it, so the
// averages and fuel left agree with the new scale at once. Economy uses measuredFuelL, so that one changes too.
function rescaleFuel(ratio) {
  calibration = { ...calibration, fuelScale: (calibration.fuelScale ?? DEFAULT_CALIBRATION.fuelScale) * ratio, fuelCalibrated: true };
  if (calibration.fuelBase?.used) calibration.fuelBase = { ...calibration.fuelBase, used: calibration.fuelBase.used * ratio };
  save(keys.calibration, calibration);
  [...trips, autoTrip].forEach(t => { if (t) { t.fuelL *= ratio; t.measuredFuelL *= ratio; t.stretchFuelL *= ratio; } });
  saveTrips();
}
$('cal-fuel-avg').addEventListener('submit', e => {
  e.preventDefault();
  const eco = trips[0].stats().economy ?? trips[1].stats().economy;
  if (!eco) { notice('Ride at least 0.1–0.2 km with Trip 1 connected first so there is an average to match.'); return; }
  // 99.9 is the display cap (mostly coasting), not a measurement: matching it would set a wrong scale.
  if (eco >= 99.9) { notice('Trip 1 is mostly coasting so far. Ride a few km under power, then match the dash AVG.'); return; }
  const dashAvg = Number($('cal-fuel-avg-value').value);
  rescaleFuel(eco / dashAvg);
  notice(`Fuel matched to ${dashAvg} km/L (scale ${calibration.fuelScale.toPrecision(3)} L/h per step).`);
});
// One-time repairs that need the trips loaded:
// - speed: fixed at the learned 0.1215 km/h per step;
// - fuel: the old scale (0.0278, matched on a ride full of link drops) read about 34 km/L against the bike's ~20.5;
//   0.0463 matches the bike, and what was already counted is rescaled with it.
if (calibration.speedFix !== 1) {
  calibration = { ...calibration, speedScale: DEFAULT_CALIBRATION.speedScale, speedCalibrated: true, speedAuto: false, speedFix: 1 };
  save(keys.calibration, calibration);
}
if (calibration.fuelFix !== 1) {
  rescaleFuel(DEFAULT_CALIBRATION.fuelScale / (calibration.fuelScale ?? DEFAULT_CALIBRATION.fuelScale));
  calibration = { ...calibration, fuelFix: 1 };
  save(keys.calibration, calibration);
}
$('state-trips').addEventListener('click', () => setView('trips'));
$('lean-max-reset').addEventListener('click', () => { leanMax.left = leanMax.right = 0; });
$('cal-lean-zero').addEventListener('click', () => {
  const tel = decodeKtm(store.rows, calibration, deviceNow());
  if (tel.leanRaw === undefined) { notice('No lean data yet (0x12F). Connect with the ignition on.'); return; }
  calibration = { ...calibration, leanZero: tel.leanRaw };
  save(keys.calibration, calibration);
  notice(`Upright set at raw ${tel.leanRaw}. Now lean the bike to a known angle and enter it.`);
});
$('cal-brake').addEventListener('click', () => {
  let max = 0, left = 5;
  $('cal-brake').disabled = true;
  const sample = setInterval(() => { max = Math.max(max, decodeKtm(store.rows, calibration, deviceNow()).frontBrake ?? 0); }, 30);
  const tick = setInterval(() => {
    $('cal-brake-state').textContent = `${--left} s`;
    if (left > 0) return;
    clearInterval(sample); clearInterval(tick);
    $('cal-brake').disabled = false;
    if (max < 2000) { notice('The brake reading barely rose. Squeeze the lever hard for the whole 5 seconds, then try again.'); return; }
    calibration = { ...calibration, brakeMax: max };
    save(keys.calibration, calibration);
    notice(`Full squeeze set at raw ${max.toLocaleString()}. The dashboard now shows front brake as a percentage of that.`);
  }, 1000);
  $('cal-brake-state').textContent = `${left} s`;
});
document.querySelectorAll('[data-reset-trip]').forEach(button => button.addEventListener('click', () => confirmTap(button, () => {
  const i = Number(button.dataset.resetTrip);
  resetTrip(i).then(rec => notice(rec ? `Trip ${i + 1} saved to the trip log and reset.` : `Trip ${i + 1} reset.`));
})));
$('shift-form').addEventListener('submit', e => {
  e.preventDefault();
  const stage1 = Number($('shift-1').value), stage2 = Number($('shift-2').value);
  if (stage2 <= stage1) { $('shift-state').textContent = 'Stage 2 must be higher than stage 1. Raise stage 2 or lower stage 1.'; return; }
  shift = { on: $('shift-on').checked, stage1, stage2 };
  save(keys.shift, shift);
  fillShiftForm();
  notice(shift.on ? `Shift light saved: orange frame from ${stage1.toLocaleString()} rpm, full orange screen from ${stage2.toLocaleString()} rpm.` : 'Shift light switched off.');
});
$('palette-picker').addEventListener('change', e => {
  const [kind, mode] = e.target.name.split('-');
  setLook(mode, kind === 'design' ? { design: e.target.value } : { palette: e.target.value });
});
$('palette-default').addEventListener('click', () => {
  palettes = { ...PALETTE_DEFAULT };
  designs = { ...DESIGN_DEFAULT };
  save(keys.palette, palettes);
  save(keys.design, designs);
  renderPalettePicker();
  applyLook();
  notice('Cluster designs and colours set back to the defaults: Street Sweep in orange, Rain Calm in blue, Offroad Rally in yellow.');
});
$('shift-test').addEventListener('click', () => {
  shiftTestUntil = performance.now() + SHIFT_TEST_MS;
  setView('ride');
});
$('cal-fuel-now').addEventListener('submit', e => {
  e.preventDefault();
  const left = Number($('cal-fuel-now-value').value);
  calibration = { ...calibration, fuelBase: { left: Math.min(left, tankL()), used: trips[1].fuelL } };
  save(keys.calibration, calibration);
  notice(`Fuel left set to ${calibration.fuelBase.left} L. It counts down from here from the fuel the bike burns, until you fill the tank to the brim and reset Trip 2.`);
});
$('cal-tank').addEventListener('submit', e => {
  e.preventDefault();
  calibration = { ...calibration, tankL: Number($('cal-tank-value').value) };
  save(keys.calibration, calibration);
  notice(`Tank size saved: ${calibration.tankL} L. Fuel left counts down from this after each brim fill-up and Trip 2 reset.`);
});
$('cal-fuel').addEventListener('submit', e => {
  e.preventDefault();
  const measured = trips[1].fuelL;
  if (measured < 0.5) { notice('Trip 2 has measured less than half a litre so far. Ride a full tank with the dashboard connected, then calibrate at the fill-up.'); return; }
  const litres = Number($('cal-fuel-value').value);
  calibration = { ...calibration, fuelScale: (calibration.fuelScale ?? DEFAULT_CALIBRATION.fuelScale) * litres / measured, fuelCalibrated: true };
  save(keys.calibration, calibration);
  trips[1].fuelL = litres; // the tank as the pump measured it goes into the log
  resetTrip(1);
  calibration = { ...calibration, fuelBase: undefined };
  save(keys.calibration, calibration);
  notice(`Fuel calibrated: the dashboard had counted ${measured.toFixed(2)} L, the pump says ${litres} L. Trip 2 has been reset for the next tank.`);
});
$('cal-lean').addEventListener('submit', e => {
  e.preventDefault();
  const tel = decodeKtm(store.rows, calibration, deviceNow());
  const steps = tel.leanRaw === undefined ? 0 : Math.abs(tel.leanRaw - calibration.leanZero);
  if (steps < 5) { notice('The lean reading has barely moved from zero. Lean the bike further, then try again.'); return; }
  calibration = { ...calibration, leanScale: Number($('cal-lean-value').value) / steps, leanCalibrated: true };
  save(keys.calibration, calibration);
  notice('Lean calibrated.');
});

let otaBusy = false;
$('ota-file').addEventListener('change', syncControls);
$('ota-flash').addEventListener('click', async () => {
  const file = $('ota-file').files?.[0];
  if (!file || link !== 'connected' || !transport.flashOta || otaBusy) return;
  otaBusy = true;
  $('ota-progress').hidden = false;
  $('ota-progress').value = 0;
  syncControls();
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (bytes.length < 4096 || bytes[0] !== 0xe9) throw Error('Not a valid ESP32 firmware.bin (must start with 0xE9).');
    $('ota-state').textContent = `Uploading ${file.name} (${Math.round(bytes.length / 1024)} KB) over BLE…`;
    await transport.flashOta(bytes, (done, total) => {
      const pct = Math.round((done / total) * 100);
      $('ota-progress').value = pct;
      $('ota-state').textContent = `Flashing over BLE: ${pct}% (${Math.round(done / 1024)} / ${Math.round(total / 1024)} KB)`;
    });
    $('ota-state').textContent = 'OTA verified! Reader is rebooting and will reconnect automatically.';
    notice('Firmware updated over BLE! Reader is rebooting…');
  } catch (err) {
    $('ota-state').textContent = `OTA failed: ${err.message}`;
    notice(`BLE OTA failed: ${err.message}`);
  } finally {
    otaBusy = false;
    syncControls();
  }
});

$('add-signal').addEventListener('click', () => openSignalDialog());
$('close-dialog').addEventListener('click', () => $('signal-dialog').close());
$('signals').addEventListener('click', e => {
  const b = e.target.closest('[data-remove]');
  if (!b) return;
  confirmTap(b, () => {
    signals.splice(Number(b.dataset.remove), 1);
    save(keys.signals, signals);
  });
});
$('signal-form').addEventListener('submit', e => {
  e.preventDefault();
  const d = Object.fromEntries(new FormData(e.target));
  try {
    const signal = validateSignal({
      name: d.name.trim(), id: parseInt(d.id.replace(/^0x/i, ''), 16), extended: d.extended === 'true', signed: d.signed === 'true',
      start: Number(d.start), length: Number(d.length), endian: d.endian, scale: Number(d.scale), offset: Number(d.offset), unit: d.unit.trim(),
      ...(d.mask.trim() ? { mask: parseInt(d.mask.trim().replace(/^0x/i, ''), 16) } : {})
    });
    if (signals.length >= 48) throw Error('You can keep up to 48 signals. Delete one first.');
    signals.push(signal);
    save(keys.signals, signals);
    $('signal-dialog').close();
    notice(`Saved "${signal.name}". It now shows on the Signals view and labels its ID on the Bus view.`);
  } catch (err) { $('signal-error').textContent = err.message; }
});

applyTheme(load(keys.theme, null) ?? 'dark');
buildGauges();
// Refit when the cluster changes size (rotation, window resize, the tiles row growing or shrinking).
const clusterResize = new ResizeObserver(() => requestAnimationFrame(fitScreens));
clusterResize.observe($('view-ride').querySelector('.stage'));
clusterResize.observe($('tiles-row'));
fillShiftForm();
renderPalettePicker();
applyLook();
renderClock();
buildMap();
fillTargets();
handlers.state('idle');
// Bike unit (the Bike Dash Android app on the bike): CarLink is one button away, a long press on the clock opens
// Android's settings, and the reader connects by itself.
// ?unit previews the bike-unit layout in a browser.
if (window.BikeUnit || new URLSearchParams(location.search).has("unit")) {
  window.BikeUnit ??= { openCarLink() {}, openSettings() {} };
  document.body.classList.add('unit'); // the bike unit: riding screens only, a short Settings page
  document.querySelector('[data-view=signals] span').textContent = 'Settings';
  unitSettingsTabs();
  $('carlink-btn').hidden = false;
  $('carlink-btn').addEventListener('click', () => window.BikeUnit.openCarLink());
  // A long press on a touch screen arrives as contextmenu (a pointer timer is cancelled by text selection).
  $('clock').addEventListener('contextmenu', e => { e.preventDefault(); window.BikeUnit.openSettings(); });
}
if (nativeApp && window.NativeBle.autoConnect) toggleConnection();
if (!window.NativeBle && 'serviceWorker' in navigator && window.isSecureContext) navigator.serviceWorker.register('sw.js').catch(() => {});

// ===========================================================================
// Install prompt: native beforeinstallprompt on Chrome/Edge/Android, a
// Share-sheet walkthrough on iOS (which never fires that event).
// ===========================================================================
const isStandalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
let deferredInstall = null;
if (!nativeApp && !isStandalone) {
  if (isIOS) $('install-btn').hidden = false;
  window.addEventListener('beforeinstallprompt', e => {
    e.preventDefault();
    deferredInstall = e;
    $('install-btn').hidden = false;
  });
  window.addEventListener('appinstalled', () => { $('install-btn').hidden = true; deferredInstall = null; });
  $('install-btn').addEventListener('click', async () => {
    if (deferredInstall) {
      $('install-btn').hidden = true;
      const prompted = deferredInstall;
      deferredInstall = null;
      await prompted.prompt();
    } else {
      $('install-dialog').showModal();
    }
  });
}

// The trip log lives in IndexedDB. Ask the browser to keep it even when the phone runs low on space.
navigator.storage?.persist?.().catch(() => {});
syncGps();
TripStore.open(`adv390-trips${scope}`).then(async store => {
  tripStore = store;
  tripSync = new TripSync(store, syncSettings, s => save(keys.sync, s));
  if (autoTripEnded(autoTrip, Date.now())) await finishAutoTrip(); // the bike was parked while the page was closed
  await refreshLog();
  if (demo) return;
  if (syncSettings.enabled || syncSettings.url) syncSoon(500);
  else tripSync.health().then(() => { syncSettings.enabled = true; save(keys.sync, syncSettings); syncSoon(0); }).catch(() => {}); // served by the trip server?
}).catch(() => notice('This browser does not allow the trip log (private mode?). Trips still count, but finished trips are not kept.'));

const startView = location.hash.slice(1) === 'trip' ? 'trips' : location.hash.slice(1);
if (VIEWS.includes(startView)) setView(startView);
requestAnimationFrame(loop);

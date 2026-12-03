// Trip log: the rules and formats shared by the dashboard, the trip server and the tests. No DOM, no storage.

export const TRIP_KINDS = { auto: 'Auto trip', trip1: 'Trip 1', trip2: 'Trip 2' };
// An auto trip ends once the bike has done nothing for this long: a fuel stop or a coffee keeps the same trip.
export const AUTO_TRIP_GAP_MS = 30 * 60 * 1000;
export const MAX_ROUTE_POINTS = 20000;

export const autoTripEnded = (trip, now, gapMs = AUTO_TRIP_GAP_MS) =>
  !!trip && trip.lastActiveAt !== null && trip.lastActiveAt !== undefined && now - trip.lastActiveAt >= gapMs;

// Starting the engine in the garage is not a trip.
export const worthLogging = s => (s.distance ?? 0) >= 0.1 || (s.movingS ?? 0) >= 30;

const round = (v, digits) => (Number.isFinite(v) ? Number(v.toFixed(digits)) : null);

// The log entry for a finished trip (or a Trip 1 / Trip 2 at reset). Ends when the riding ended, not when it was filed.
export function tripRecord(trip, kind, { now = Date.now(), route = [] } = {}) {
  const s = trip.stats();
  const endedAt = s.lastActiveAt ?? now;
  return {
    id: trip.id, kind, name: null,
    startedAt: s.startedAt ?? endedAt, endedAt,
    distanceKm: round(s.distance ?? 0, 2), fuelL: round(s.fuelL, 3), economy: round(s.economy, 2), per100: round(s.per100, 2),
    rateLh: round(s.rate, 3), runS: Math.round(s.runS), movingS: Math.round(s.movingS), avgSpeed: round(s.avgSpeed, 1),
    maxSpeed: round(s.maxSpeed, 1), maxRpm: Math.round(s.maxRpm), maxLeanLeft: round(s.maxLeanLeft, 1), maxLeanRight: round(s.maxLeanRight, 1),
    maxCoolant: round(s.maxCoolant, 1), odoStart: round(s.odoStart, 1), odoEnd: round(s.odoEnd, 1),
    route: simplifyRoute(route), updatedAt: now, deleted: false
  };
}

const NUMBER_FIELDS = ['startedAt', 'endedAt', 'distanceKm', 'fuelL', 'economy', 'per100', 'rateLh', 'runS', 'movingS', 'avgSpeed',
  'maxSpeed', 'maxRpm', 'maxLeanLeft', 'maxLeanRight', 'maxCoolant', 'odoStart', 'odoEnd', 'updatedAt'];
export const SUMMARY_FIELDS = ['id', 'kind', 'name', ...NUMBER_FIELDS, 'deleted'];

// What the server accepts: everything checked, nothing unexpected stored. Throws with a reason.
export function sanitizeTripRecord(body, id = body?.id) {
  if (!body || typeof body !== 'object') throw Error('Body must be a JSON object');
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{6,64}$/.test(id)) throw Error('Trip id must be 6-64 letters, digits, - or _');
  if (body.id !== undefined && body.id !== id) throw Error('Trip id in the body does not match the address');
  const out = { id, kind: TRIP_KINDS[body.kind] ? body.kind : 'auto', deleted: body.deleted === true };
  out.name = typeof body.name === 'string' && body.name.trim() ? body.name.trim().slice(0, 80) : null;
  for (const k of NUMBER_FIELDS) {
    const v = body[k];
    if (v !== null && v !== undefined && !Number.isFinite(v)) throw Error(`${k} must be a number`);
    out[k] = v ?? null;
  }
  if (!Number.isFinite(out.updatedAt)) throw Error('updatedAt is required');
  // No route (null) means "keep the one the server has": a device that never downloaded it must not wipe it.
  const route = body.route ?? null;
  if (route === null) { out.route = null; return out; }
  if (!Array.isArray(route) || route.length > MAX_ROUTE_POINTS) throw Error(`route must be an array of at most ${MAX_ROUTE_POINTS} points`);
  out.route = route.map(p => {
    if (!Array.isArray(p) || p.length < 3 || !p.slice(0, 3).every(Number.isFinite) || Math.abs(p[0]) > 90 || Math.abs(p[1]) > 180)
      throw Error('Each route point is [lat, lon, time ms, speed km/h or null]');
    return [p[0], p[1], p[2], Number.isFinite(p[3]) ? p[3] : null];
  });
  return out;
}
export const summaryOf = record => Object.fromEntries(SUMMARY_FIELDS.map(k => [k, record[k] ?? null]));

// ---------------------------------------------------------------------------
// GPS route: [lat, lon, time ms, speed km/h or null]
// ---------------------------------------------------------------------------
const R = 6371008.8;
const rad = d => d * Math.PI / 180;
export function distanceM(a, b) {
  const dLat = rad(b[0] - a[0]), dLon = rad(b[1] - a[1]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a[0])) * Math.cos(rad(b[0])) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}
export const routeLengthKm = route => route.reduce((sum, p, i) => (i ? sum + distanceM(route[i - 1], p) : 0), 0) / 1000;

// Keep a fix only when it is accurate and says something new: 20 m on, or 30 s later. A jump faster than
// 300 km/h is a bad fix, not the bike.
export function acceptFix(last, fix, accuracyM = null, maxAccuracyM = 50) {
  if (!fix || !Number.isFinite(fix[0]) || !Number.isFinite(fix[1])) return false;
  if (Number.isFinite(accuracyM) && accuracyM > maxAccuracyM) return false;
  if (!last) return true;
  const d = distanceM(last, fix), dt = (fix[2] - last[2]) / 1000;
  if (dt <= 0) return false;
  if (d / dt > 300 / 3.6) return false;
  return d >= 20 || (dt >= 30 && d >= 5);
}

// Douglas-Peucker on a flat projection: keeps the shape of the road with far fewer points. Tolerance grows
// until the route fits in maxPoints.
export function simplifyRoute(route, maxPoints = 2000, toleranceM = 4) {
  if (!Array.isArray(route) || route.length <= 2) return route ? route.map(p => [...p]) : [];
  const lat0 = rad(route[0][0]);
  const xy = route.map(p => [rad(p[1]) * Math.cos(lat0) * R, rad(p[0]) * R]);
  const segDist = (p, a, b) => {
    const dx = b[0] - a[0], dy = b[1] - a[1], len = dx * dx + dy * dy;
    const t = len ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len)) : 0;
    return Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy);
  };
  let tol = toleranceM, keep;
  for (;;) {
    keep = new Uint8Array(route.length);
    keep[0] = keep[route.length - 1] = 1;
    const stack = [[0, route.length - 1]];
    while (stack.length) {
      const [a, b] = stack.pop();
      let worst = -1, at = -1;
      for (let i = a + 1; i < b; i++) { const d = segDist(xy[i], xy[a], xy[b]); if (d > worst) { worst = d; at = i; } }
      if (worst > tol) { keep[at] = 1; stack.push([a, at], [at, b]); }
    }
    const count = keep.reduce((n, k) => n + k, 0);
    if (count <= maxPoints) break;
    tol *= 2;
  }
  return route.filter((_, i) => keep[i]).map(p => [Number(p[0].toFixed(6)), Number(p[1].toFixed(6)), Math.round(p[2]), Number.isFinite(p[3]) ? Number(p[3].toFixed(1)) : null]);
}

// An SVG path of the route in a w x h box: the offline map, and the thumbnails in the log.
export function routePath(route, w, h, pad = 6) {
  if (!route?.length) return '';
  const lat0 = rad(route.reduce((s, p) => s + p[0], 0) / route.length);
  const pts = route.map(p => [p[1] * Math.cos(lat0), -p[0]]);
  const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
  const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  const k = Math.min((w - 2 * pad) / (x1 - x0 || 1e-9), (h - 2 * pad) / (y1 - y0 || 1e-9));
  const ox = (w - (x1 - x0) * k) / 2, oy = (h - (y1 - y0) * k) / 2;
  return pts.map((p, i) => `${i ? 'L' : 'M'}${(ox + (p[0] - x0) * k).toFixed(1)},${(oy + (p[1] - y0) * k).toFixed(1)}`).join('');
}

const xml = s => String(s).replace(/[<>&'"]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]));
export function toGpx(record) {
  const title = `${record.name || TRIP_KINDS[record.kind] || 'Trip'} ${new Date(record.startedAt).toISOString().slice(0, 16).replace('T', ' ')}`;
  const pts = (record.route ?? []).map(p => `      <trkpt lat="${p[0]}" lon="${p[1]}"><time>${new Date(p[2]).toISOString()}</time></trkpt>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="ADV390 Dash" xmlns="http://www.topografix.com/GPX/1/1">
  <metadata><name>${xml(title)}</name><time>${new Date(record.startedAt).toISOString()}</time></metadata>
  <trk>
    <name>${xml(title)}</name>
    <desc>${xml(`${record.distanceKm ?? '--'} km, ${record.fuelL ?? '--'} L, ${record.economy ?? '--'} km/L`)}</desc>
    <trkseg>
${pts}
    </trkseg>
  </trk>
</gpx>
`;
}

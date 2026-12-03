import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { openTripDb, createTripServer } from '../server/index.mjs';

const T0 = Date.UTC(2026, 11, 3, 8, 0, 0);
const trip = (id, extra = {}) => ({ id, kind: 'auto', startedAt: T0, endedAt: T0 + 3600e3, distanceKm: 42.5, fuelL: 1.4, economy: 30.4,
  updatedAt: T0 + 3600e3, route: [[48.1, 13.15, T0, 40], [48.11, 13.16, T0 + 60e3, 55]], ...extra });

async function withServer(options, run) {
  const db = openTripDb(':memory:');
  const server = createTripServer({ db, webRoot: fileURLToPath(new URL('../web/', import.meta.url)), ...options });
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (path, { token = options.token, ...init } = {}) => fetch(base + path, {
    ...init, headers: { ...(init.body ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) } })
    .then(async r => ({ status: r.status, headers: r.headers, body: r.headers.get('content-type')?.includes('json') ? await r.json() : await r.text() }));
  try { await run(call); } finally { await new Promise(ok => server.close(ok)); db.close(); }
}

test('trip API: store, list after a sequence number, read, GPX, newest edit wins, delete', () => withServer({ token: 'secret-token' }, async call => {
  assert.deepEqual((await call('/api/health', { token: '' })).body, { ok: true, authRequired: true, authorized: false });
  assert.equal((await call('/api/trips', { token: 'wrong' })).status, 401);
  assert.equal((await call('/api/trips', { token: '' })).status, 401);

  const put = await call('/api/trips/trip-aaaa01', { method: 'PUT', body: JSON.stringify(trip('trip-aaaa01')) });
  assert.equal(put.status, 200);
  assert.equal(put.body.trip.seq, 1);
  await call('/api/trips/trip-bbbb02', { method: 'PUT', body: JSON.stringify(trip('trip-bbbb02', { kind: 'trip2' })) });

  const all = await call('/api/trips?after=0');
  assert.deepEqual(all.body.trips.map(t => [t.id, t.seq]), [['trip-aaaa01', 1], ['trip-bbbb02', 2]]);
  assert.equal(all.body.seq, 2);
  assert.equal(all.body.trips[0].route, undefined, 'lists carry summaries, not routes');
  assert.deepEqual((await call('/api/trips?after=1')).body.trips.map(t => t.id), ['trip-bbbb02']);

  const one = await call('/api/trips/trip-aaaa01');
  assert.equal(one.body.route.length, 2);
  assert.equal(one.body.distanceKm, 42.5);
  const gpx = await call('/api/trips/trip-aaaa01.gpx');
  assert.match(gpx.headers.get('content-type'), /gpx/);
  assert.equal(gpx.body.match(/<trkpt /g).length, 2);

  const stale = await call('/api/trips/trip-aaaa01', { method: 'PUT', body: JSON.stringify(trip('trip-aaaa01', { name: 'old', updatedAt: T0 })) });
  assert.equal(stale.status, 409, 'an older edit does not overwrite a newer one');
  assert.equal(stale.body.trip.name, null);
  const keepRoute = await call('/api/trips/trip-aaaa01', { method: 'PUT', body: JSON.stringify(trip('trip-aaaa01', { name: 'Hills', route: null, updatedAt: T0 + 4000e3 })) });
  assert.equal(keepRoute.body.trip.name, 'Hills');
  assert.equal((await call('/api/trips/trip-aaaa01')).body.route.length, 2, 'a summary-only update keeps the route');

  assert.equal((await call('/api/trips/trip-bbbb02', { method: 'DELETE' })).status, 200);
  assert.equal((await call('/api/trips/trip-bbbb02')).status, 404);
  const after = await call('/api/trips?after=3');
  assert.deepEqual(after.body.trips.map(t => [t.id, t.deleted]), [['trip-bbbb02', true]], 'the delete reaches other devices as a tombstone');
  assert.equal((await call('/api/health')).body.trips, 1);
}));

test('trip API rejects bad input and serves the dashboard', () => withServer({}, async call => {
  assert.equal((await call('/api/trips/trip-aaaa01', { method: 'PUT', body: '{nope' })).status, 400);
  assert.equal((await call('/api/trips/trip-aaaa01', { method: 'PUT', body: JSON.stringify({ ...trip('trip-aaaa01'), distanceKm: 'far' }) })).status, 400);
  assert.equal((await call('/api/trips/x', { method: 'PUT', body: '{}' })).status, 404);
  assert.equal((await call('/api/trips?after=-1')).status, 400);
  const pre = await call('/api/trips', { method: 'OPTIONS' });
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get('access-control-allow-origin'), '*');
  const page = await call('/');
  assert.match(page.body, /ADV390/);
  assert.equal((await call('/../package.json')).status, 404);
}));

test('body size is limited', () => withServer({ maxBodyBytes: 1000 }, async call => {
  const big = trip('trip-cccc03', { route: Array.from({ length: 200 }, (_, i) => [48, 13, T0 + i, 1]) });
  assert.equal((await call('/api/trips/trip-cccc03', { method: 'PUT', body: JSON.stringify(big) })).status, 413);
}));

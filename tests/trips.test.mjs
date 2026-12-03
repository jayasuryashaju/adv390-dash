import test from 'node:test';
import assert from 'node:assert/strict';
import { Trip } from '../web/core.mjs';
import { autoTripEnded, worthLogging, tripRecord, sanitizeTripRecord, summaryOf, acceptFix, simplifyRoute, routePath,
  routeLengthKm, distanceM, toGpx, AUTO_TRIP_GAP_MS } from '../web/triplog.mjs';

const T0 = Date.UTC(2026, 11, 3, 8, 0, 0);

test('trip samples: starts with the engine, peaks, moving time, survives a save', () => {
  const trip = new Trip();
  trip.sample({ rpm: 0, speed: 0, coolant: 30 }, T0);
  assert.equal(trip.startedAt, null, 'ignition on, engine off: not a trip yet');
  for (let i = 1; i <= 240; i++) // 60 s at 4 Hz: engine on, then 60 km/h
    trip.sample({ rpm: 5000 + i, speed: i > 40 ? 60 : 0, lean: i % 2 ? -20 : 30, coolant: 80 + i / 10 }, T0 + i * 250, true);
  assert.equal(trip.startedAt, T0 + 250);
  assert.equal(trip.lastActiveAt, T0 + 240 * 250);
  assert.ok(Math.abs(trip.movingS - 200 * 0.25) < 1e-9);
  assert.ok(trip.maxSpeed > 59 && trip.maxSpeed <= 60);
  assert.equal(trip.maxRpm, 5240);
  assert.deepEqual([trip.maxLeanLeft, trip.maxLeanRight], [20, 30]);
  assert.equal(trip.maxCoolant, 104);
  trip.sample({ rpm: 5000, speed: 60 }, T0 + 3600e3);           // an hour-long gap is a disconnection, not riding
  assert.ok(Math.abs(trip.movingS - 50) < 1e-9);
  const restored = new Trip(JSON.parse(JSON.stringify(trip)));
  assert.deepEqual([restored.id, restored.startedAt, restored.maxRpm, restored.movingS], [trip.id, trip.startedAt, trip.maxRpm, trip.movingS]);
  const id = restored.id;
  restored.reset();
  assert.notEqual(restored.id, id, 'a reset starts a new trip with a new id');
  assert.deepEqual([restored.startedAt, restored.maxSpeed, restored.movingS], [null, 0, 0]);
});

test('lean peaks only count once lean is calibrated, and wild values are ignored', () => {
  const trip = new Trip();
  trip.sample({ rpm: 3000, lean: 40 }, T0, false);
  trip.sample({ rpm: 3000, lean: 120 }, T0 + 250, true);
  assert.deepEqual([trip.maxLeanLeft, trip.maxLeanRight], [0, 0]);
});

test('auto trip ends after the gap; short trips are not logged', () => {
  const trip = new Trip();
  assert.equal(autoTripEnded(trip, T0), false, 'never active');
  trip.sample({ rpm: 3000, speed: 10 }, T0);
  assert.equal(autoTripEnded(trip, T0 + AUTO_TRIP_GAP_MS - 1), false);
  assert.equal(autoTripEnded(trip, T0 + AUTO_TRIP_GAP_MS), true);
  assert.equal(autoTripEnded(null, T0), false);
  assert.equal(worthLogging({ distance: 0.05, movingS: 10 }), false);
  assert.equal(worthLogging({ distance: 0.1, movingS: 0 }), true);
  assert.equal(worthLogging({ distance: null, movingS: 45 }), true);
});

test('trip record: figures, times, simplified route, and the server accepts it', () => {
  const trip = new Trip({ odoStart: 2143, odo: 2190.4, fuelL: 1.5, measuredKm: 47.4, runS: 4000 });
  trip.sample({ rpm: 4000, speed: 50 }, T0);
  trip.sample({ rpm: 4000, speed: 52 }, T0 + 1000);
  const route = Array.from({ length: 50 }, (_, i) => [48.1 + i * 0.001, 13.15, T0 + i * 1000, 50]); // a straight line
  const rec = tripRecord(trip, 'trip1', { now: T0 + 5000, route });
  assert.equal(rec.kind, 'trip1');
  assert.equal(rec.startedAt, T0);
  assert.equal(rec.endedAt, T0 + 1000, 'ends when the riding ended, not when filed');
  assert.equal(rec.distanceKm, 47.4);
  assert.equal(rec.economy, 31.6);
  assert.equal(rec.route.length, 2, 'a straight road needs two points');
  const clean = sanitizeTripRecord(JSON.parse(JSON.stringify(rec)));
  assert.deepEqual(summaryOf(clean), summaryOf(rec));
  assert.throws(() => sanitizeTripRecord({ ...rec, id: 'x' }), /id/);
  assert.throws(() => sanitizeTripRecord({ ...rec, distanceKm: 'far' }), /distanceKm/);
  assert.throws(() => sanitizeTripRecord({ ...rec, route: [[100, 0, 1]] }), /route point/);
  assert.throws(() => sanitizeTripRecord(rec, 'another-id'), /does not match/);
  assert.equal(sanitizeTripRecord({ ...rec, route: null }).route, null, 'no route means keep the server copy');
});

test('GPS fixes: accuracy, spacing, impossible jumps', () => {
  const a = [48.1, 13.15, T0, 50];
  assert.equal(acceptFix(null, a, 10), true);
  assert.equal(acceptFix(null, a, 200), false, 'inaccurate');
  assert.equal(acceptFix(a, [48.10005, 13.15, T0 + 2000, 50], 5), false, '5.6 m on, 2 s later');
  assert.equal(acceptFix(a, [48.1003, 13.15, T0 + 2000, 50], 5), true, '33 m on');
  assert.equal(acceptFix(a, [48.10005, 13.15, T0 + 31000, 0], 5), true, 'slow, but 30 s later');
  assert.equal(acceptFix(a, [48.2, 13.15, T0 + 1000, 0], 5), false, '11 km in a second');
  assert.ok(Math.abs(distanceM([48, 13], [49, 13]) - 111195) < 50);
});

test('route simplification keeps corners and fits the point budget; paths and GPX render', () => {
  const corner = [...Array.from({ length: 100 }, (_, i) => [48 + i * 1e-4, 13, T0 + i, null]),
    ...Array.from({ length: 100 }, (_, i) => [48.0099, 13 + (i + 1) * 1e-4, T0 + 100 + i, null])];
  const s = simplifyRoute(corner);
  assert.equal(s.length, 3);
  assert.ok(Math.abs(routeLengthKm(s) - routeLengthKm(corner)) < 0.01);
  const wiggle = Array.from({ length: 5000 }, (_, i) => [48 + i * 1e-5, 13 + Math.sin(i / 3) * 1e-4, T0 + i * 1000, 40]);
  assert.ok(simplifyRoute(wiggle, 500).length <= 500);
  assert.match(routePath(s, 100, 60), /^M[\d.]+,[\d.]+L/);
  const gpx = toGpx({ kind: 'auto', startedAt: T0, distanceKm: 1.2, fuelL: 0.1, economy: 12, route: s });
  assert.match(gpx, /<gpx version="1.1"/);
  assert.equal(gpx.match(/<trkpt /g).length, 3);
  assert.match(gpx, /Auto trip 2026-12-03 08:00/);
});

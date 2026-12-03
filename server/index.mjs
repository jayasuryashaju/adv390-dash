// Trip server: keeps the trip log (summaries and GPS routes) in SQLite and serves the dashboard.
// No npm packages: Node 22.13+ has SQLite built in (node:sqlite).
//
//   npm run server                                   local only, http://127.0.0.1:3901
//   API_TOKEN=long-random HOST=0.0.0.0 npm run server   reachable from the phone; every API call needs the token
//
// Environment: PORT (3901), HOST (127.0.0.1), DB_PATH (data/adv390-trips.db), API_TOKEN, CORS_ORIGIN (comma list, default *).
import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, extname, normalize, resolve } from 'node:path';
import { sanitizeTripRecord, summaryOf, toGpx } from '../web/triplog.mjs';

// ---------------------------------------------------------------------------
// Storage. Each write gets a server sequence number, so a phone that was offline for a week still picks up
// trips another device filed in the meantime ("everything after seq N"), whatever the phones' clocks say.
// Conflicts go to the newest edit (updatedAt); a delete is a tombstone so it reaches the other devices too.
// ---------------------------------------------------------------------------
export function openTripDb(path) {
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS trips (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      started_at INTEGER,
      updated_at INTEGER NOT NULL,
      seq INTEGER NOT NULL,
      deleted INTEGER NOT NULL DEFAULT 0,
      summary TEXT NOT NULL,
      route TEXT NOT NULL DEFAULT '[]'
    );
    CREATE INDEX IF NOT EXISTS trips_seq ON trips(seq);
    CREATE INDEX IF NOT EXISTS trips_started ON trips(started_at);
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
  // A random id per database. A host without a lasting disk (Render's free plan) starts a new, empty database on
  // every restart; the id changes with it, so phones know to send their whole log again and to restart their count.
  db.prepare('INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)').run('db', randomUUID());
  const dbId = db.prepare('SELECT value FROM meta WHERE key = ?').get('db').value;
  const q = {
    row: db.prepare('SELECT summary, route, seq, updated_at FROM trips WHERE id = ?'),
    nextSeq: db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM trips'),
    upsert: db.prepare(`INSERT INTO trips (id, kind, started_at, updated_at, seq, deleted, summary, route) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, started_at = excluded.started_at, updated_at = excluded.updated_at,
        seq = excluded.seq, deleted = excluded.deleted, summary = excluded.summary, route = excluded.route`),
    after: db.prepare('SELECT summary, seq FROM trips WHERE seq > ? ORDER BY seq'),
    maxSeq: db.prepare('SELECT COALESCE(MAX(seq), 0) AS n FROM trips'),
    count: db.prepare('SELECT COUNT(*) AS n FROM trips WHERE deleted = 0')
  };
  const withSeq = (summary, seq) => ({ ...JSON.parse(summary), seq });
  return {
    id: dbId,
    get(id) {
      const r = q.row.get(id);
      return r ? { ...withSeq(r.summary, r.seq), route: JSON.parse(r.route) } : null;
    },
    put(rec) {
      const current = q.row.get(rec.id);
      if (current && current.updated_at > rec.updatedAt) return { stored: false, trip: withSeq(current.summary, current.seq) };
      const seq = q.nextSeq.get().n;
      const summary = JSON.stringify(summaryOf(rec));
      const route = rec.deleted ? '[]' : rec.route === null ? current?.route ?? '[]' : JSON.stringify(rec.route);
      q.upsert.run(rec.id, rec.kind, rec.startedAt, rec.updatedAt, seq, rec.deleted ? 1 : 0, summary, route);
      return { stored: true, trip: withSeq(summary, seq) };
    },
    remove(id, now = Date.now()) {
      const current = this.get(id);
      if (!current) return null;
      return this.put({ ...current, deleted: true, route: [], updatedAt: Math.max(now, current.updatedAt + 1) });
    },
    after(seq) { return { trips: q.after.all(seq).map(r => withSeq(r.summary, r.seq)), seq: q.maxSeq.get().n }; },
    count() { return q.count.get().n; },
    close() { db.close(); }
  };
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------
const TYPES = { '.html': 'text/html', '.css': 'text/css', '.js': 'application/javascript', '.mjs': 'application/javascript',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webmanifest': 'application/manifest+json' };
const digest = s => createHash('sha256').update(String(s)).digest();

export function createTripServer({ db, token = '', webRoot = null, corsOrigins = ['*'], maxBodyBytes = 8 * 1024 * 1024 } = {}) {
  const authorized = req => {
    if (!token) return true;
    const m = /^Bearer (.+)$/.exec(req.headers.authorization ?? '');
    return !!m && timingSafeEqual(digest(m[1]), digest(token));
  };
  const cors = req => {
    const origin = req.headers.origin;
    const allow = corsOrigins.includes('*') ? '*' : origin && corsOrigins.includes(origin) ? origin : null;
    return allow ? { 'Access-Control-Allow-Origin': allow, 'Access-Control-Allow-Headers': 'Authorization, Content-Type',
      'Access-Control-Allow-Methods': 'GET, PUT, DELETE, OPTIONS', 'Access-Control-Max-Age': '600', Vary: 'Origin' } : {};
  };
  const send = (req, res, code, body, type = 'application/json') => {
    res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', ...cors(req) });
    res.end(type === 'application/json' ? JSON.stringify(body) : body);
  };
  const readJson = req => new Promise((ok, fail) => {
    let size = 0;
    const chunks = [];
    req.on('data', c => { size += c.length; if (size <= maxBodyBytes) chunks.push(c); }); // past the limit: drain, keep nothing
    req.on('end', () => {
      if (size > maxBodyBytes) { fail(Object.assign(Error(`Body larger than ${maxBodyBytes} bytes`), { status: 413 })); return; }
      try { ok(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { fail(Object.assign(Error('Body is not valid JSON'), { status: 400 })); }
    });
    req.on('error', fail);
  });

  async function api(req, res, path, url) {
    if (req.method === 'OPTIONS') { res.writeHead(204, cors(req)); res.end(); return; }
    const ok = authorized(req);
    if (path === '/api/health' && req.method === 'GET')
      return send(req, res, 200, { ok: true, authRequired: !!token, authorized: ok, ...(ok ? { trips: db.count(), db: db.id } : {}) });
    if (!ok) return send(req, res, 401, { error: 'Missing or wrong API token' });

    if (path === '/api/trips' && req.method === 'GET') {
      const after = Number(url.searchParams.get('after') ?? 0);
      if (!Number.isInteger(after) || after < 0) return send(req, res, 400, { error: 'after must be a whole number' });
      return send(req, res, 200, db.after(after));
    }
    const m = /^\/api\/trips\/([A-Za-z0-9_-]{6,64})(\.gpx)?$/.exec(path);
    if (!m) return send(req, res, 404, { error: 'No such endpoint' });
    const [, id, gpx] = m;
    if (req.method === 'GET') {
      const trip = db.get(id);
      if (!trip || trip.deleted) return send(req, res, 404, { error: 'No such trip' });
      if (gpx) {
        res.setHeader('Content-Disposition', `attachment; filename="trip-${id}.gpx"`);
        return send(req, res, 200, toGpx(trip), 'application/gpx+xml');
      }
      return send(req, res, 200, trip);
    }
    if (gpx) return send(req, res, 405, { error: 'GPX is read-only' });
    if (req.method === 'PUT') {
      let record;
      try { record = sanitizeTripRecord(await readJson(req), id); } catch (err) { return send(req, res, err.status ?? 400, { error: err.message }); }
      const result = db.put(record);
      return send(req, res, result.stored ? 200 : 409, result);
    }
    if (req.method === 'DELETE') {
      const result = db.remove(id);
      return result ? send(req, res, 200, result) : send(req, res, 404, { error: 'No such trip' });
    }
    return send(req, res, 405, { error: 'Method not allowed' });
  }

  async function staticFile(req, res, path) {
    if (!webRoot || (req.method !== 'GET' && req.method !== 'HEAD')) { res.writeHead(404); res.end('Not found'); return; }
    if (path === '/') path = '/index.html';
    const file = normalize(webRoot + path);
    if (!file.startsWith(normalize(webRoot)) || !TYPES[extname(file)]) { res.writeHead(404); res.end('Not found'); return; }
    try {
      const body = await readFile(file);
      res.writeHead(200, { 'Content-Type': TYPES[extname(file)], 'Cache-Control': 'no-store' });
      res.end(req.method === 'HEAD' ? undefined : body);
    } catch { res.writeHead(404); res.end('Not found'); }
  }

  return createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const path = decodeURIComponent(url.pathname);
    try {
      if (path === '/api' || path.startsWith('/api/')) await api(req, res, path, url);
      else await staticFile(req, res, path);
    } catch (err) {
      console.error(err);
      if (!res.headersSent) send(req, res, 500, { error: 'Server error' });
    }
  });
}

// ---------------------------------------------------------------------------
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const host = process.env.HOST || '127.0.0.1';
  const port = Number(process.env.PORT || 3901);
  const token = process.env.API_TOKEN || '';
  const loopback = ['127.0.0.1', 'localhost', '::1'].includes(host);
  if (!loopback && !token) {
    console.error('Refusing to listen on a network address without API_TOKEN: anyone on the network could read your routes.\n'
      + 'Set API_TOKEN to a long random string (the dashboard asks for it under Trip log, Sync).');
    process.exit(1);
  }
  const dbPath = resolve(process.env.DB_PATH || fileURLToPath(new URL('../data/adv390-trips.db', import.meta.url)));
  await mkdir(dirname(dbPath), { recursive: true });
  const db = openTripDb(dbPath);
  const server = createTripServer({ db, token, webRoot: fileURLToPath(new URL('../web/', import.meta.url)),
    corsOrigins: (process.env.CORS_ORIGIN || '*').split(',').map(s => s.trim()).filter(Boolean) });
  server.listen(port, host, () => {
    const base = `http://${host.includes(':') ? `[${host}]` : host}:${server.address().port}/`;
    console.log(`Trip server: ${base}  (API ${base}api/trips, database ${dbPath}${token ? ', token required' : ', no token: local only'})`);
  });
  const stop = () => server.close(() => { db.close(); process.exit(0); });
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

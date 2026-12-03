// The trip log in the browser: IndexedDB keeps every logged trip and the GPS track, so nothing is lost on a
// reload or offline on the bike. TripSync copies it to the trip server (server/index.mjs) when one is set up.
const ask = r => new Promise((ok, fail) => { r.onsuccess = () => ok(r.result); r.onerror = () => fail(r.error); });
const finished = tx => new Promise((ok, fail) => { tx.oncomplete = () => ok(); tx.onerror = tx.onabort = () => fail(tx.error); });

export class TripStore {
  static async open(name) {
    const req = indexedDB.open(name, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      db.createObjectStore('trips', { keyPath: 'id' });
      db.createObjectStore('track'); // [lat, lon, time ms, speed], keyed by the time
    };
    return new TripStore(await ask(req));
  }
  constructor(db) { this.db = db; }
  store(name, mode = 'readonly') { return this.db.transaction(name, mode).objectStore(name); }

  putTrip(rec) { const s = this.store('trips', 'readwrite'); s.put(rec); return finished(s.transaction); }
  getTrip(id) { return ask(this.store('trips').get(id)); }
  async allTrips() { return (await ask(this.store('trips').getAll())).sort((a, b) => b.startedAt - a.startedAt); }
  async trips() { return (await this.allTrips()).filter(t => !t.deleted); }
  // A delete stays as a tombstone until the server has it, so other devices drop the trip too.
  async deleteTrip(id) {
    const t = await this.getTrip(id);
    if (t) await this.putTrip({ ...t, deleted: true, route: [], updatedAt: Math.max(Date.now(), t.updatedAt + 1) });
  }

  addPoint(p) { const s = this.store('track', 'readwrite'); s.put(p, p[2]); return finished(s.transaction); }
  pointsBetween(from, to) { return ask(this.store('track').getAll(IDBKeyRange.bound(from, to))); }
  prunePoints(before) { const s = this.store('track', 'readwrite'); s.delete(IDBKeyRange.upperBound(before, true)); return finished(s.transaction); }
}

export class TripSync {
  // settings: { url, token, seq, seqUrl, db } where url '' means the site that serves this page and db is the
  // server database's id (a new one means the server lost its data: send everything again, count from 0).
  constructor(store, settings, saveSettings) {
    Object.assign(this, { store, settings, saveSettings, busy: null, state: 'off', detail: '', lastSync: null });
  }
  base() { return new URL('api/', this.settings.url ? this.settings.url.replace(/\/*$/, '/') : location.href); }
  async call(path, options = {}) {
    const headers = { ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...(this.settings.token ? { Authorization: `Bearer ${this.settings.token}` } : {}) };
    const res = await fetch(new URL(path, this.base()), { ...options, headers, cache: 'no-store' });
    const body = await res.json().catch(() => ({}));
    if (!res.ok && res.status !== 409) throw Object.assign(Error(body.error || `Server answered ${res.status}`), { status: res.status });
    return { status: res.status, body };
  }
  async health() {
    const { body } = await this.call('health');
    if (!body.ok) throw Error('Not a trip server');
    return body;
  }
  // Push what changed here, then pull what changed elsewhere. One run at a time.
  sync() { return (this.busy ??= this.run().finally(() => { this.busy = null; })); }
  async run() {
    let pushed = 0, pulled = 0;
    try {
      const h = await this.health();
      if (!h.authorized) throw Error(this.settings.token ? 'The server rejected the token' : 'The server needs a token');
      const url = this.base().href;
      const fresh = this.settings.seqUrl !== url || (h.db && this.settings.db !== h.db);
      if (fresh) Object.assign(this.settings, { seq: 0, seqUrl: url });
      for (const t of (await this.store.allTrips()).filter(t => fresh || t.syncedAt !== t.updatedAt)) {
        const { status, body } = await this.call(`trips/${t.id}`, { method: 'PUT', body: JSON.stringify(t) });
        if (status === 409) await this.take(body.trip, t);          // the server has a newer edit
        else await this.store.putTrip({ ...t, syncedAt: t.updatedAt });
        pushed++;
      }
      this.settings.db = h.db ?? null; // only once everything has been sent: an interrupted resend runs again in full
      const { body } = await this.call(`trips?after=${this.settings.seq || 0}`);
      for (const remote of body.trips) {
        const local = await this.store.getTrip(remote.id);
        if (!local || remote.updatedAt > local.updatedAt) { await this.take(remote, local); pulled++; }
      }
      this.settings.seq = body.seq;
      this.saveSettings(this.settings);
      this.lastSync = Date.now();
      const n = pushed ? (await this.health()).trips ?? 0 : h.trips ?? 0;
      Object.assign(this, { state: 'ok', detail: `${n} trip${n === 1 ? '' : 's'} on the server` });
    } catch (err) {
      Object.assign(this, { state: 'error', detail: err.message === 'Failed to fetch' ? 'Server not reachable (offline?)' : err.message });
    }
    return { pushed, pulled, state: this.state, detail: this.detail };
  }
  // Keep the route this device already has; otherwise it is fetched the first time the trip is opened.
  take(remote, local) {
    const { seq, ...summary } = remote;
    const route = remote.deleted ? [] : local?.route?.length ? local.route : null;
    return this.store.putTrip({ ...summary, route, syncedAt: remote.updatedAt });
  }
  async fetchRoute(id) {
    const { body } = await this.call(`trips/${id}`);
    const local = await this.store.getTrip(id);
    if (local) await this.store.putTrip({ ...local, route: body.route ?? [] });
    return body.route ?? [];
  }
}

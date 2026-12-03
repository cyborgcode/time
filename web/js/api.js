// Talks to the time server, offline-first.
//
// * The last timer state, settings and lists are cached on the device, so the
//   app opens and works without a connection.
// * The timer engine runs locally (Rust → WebAssembly, see engine.js): button
//   presses show instantly and, offline, blocks end and breaks start exactly as
//   they would on the server.
// * Every change goes into an outbox stamped with the time it happened and is
//   replayed in order when the server is reachable again. Items created offline
//   get temporary ids that are swapped for the real ones during the replay.
// * Online, live updates come over a WebSocket (self-hosted) or by polling
//   /api/sync (serverless hosts such as Vercel): every 2 s while the timer is
//   on screen, and at once whenever the app is opened or comes back to the
//   front, so a device always shows what the others did.

import { Engine } from './engine.js';

const TOKEN_KEY = 'time.token';
const OUTBOX_KEY = 'time.queue';
const CACHE_KEY = 'time.cache';
const GET_PREFIX = 'time.get:';

const CACHEABLE_GET = /^\/api\/(config|me|settings|subjects|tasks|exams|distractions|stats|stats\/summary|blocks|devices|webhooks)(\?|$)/;
const COLLECTIONS = /^\/api\/(tasks|subjects|exams|distractions)(?:\/([^/?]+))?$/;

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export class OfflineError extends Error {
  constructor() {
    super('You are offline — this needs a connection');
    this.offline = true;
  }
}

function read(key, fallback) {
  try {
    const v = localStorage.getItem(key);
    return v ? JSON.parse(v) : fallback;
  } catch {
    return fallback;
  }
}

function write(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Storage full: drop cached GET responses and retry once.
    Object.keys(localStorage).filter((k) => k.startsWith(GET_PREFIX)).forEach((k) => localStorage.removeItem(k));
    try { localStorage.setItem(key, JSON.stringify(value)); } catch {}
  }
}

function tmpId() {
  return `tmp_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

export class Client extends EventTarget {
  constructor() {
    super();
    this.token = localStorage.getItem(TOKEN_KEY);
    // Notification buttons read the token from IndexedDB: keep it there.
    if (this.token) saveTokenForServiceWorker(this.token);
    const cache = read(CACHE_KEY, {});
    this.offset = cache.offset || 0; // server_time - local time
    this.clock = []; // recent clock readings, see clockSample()
    this.lastNow = 0;
    this.cmdSeq = 0; // timer taps so far
    this.inflight = 0; // timer taps still on their way to the server
    this.snapshot = cache.snapshot || null;
    this.settings = cache.settings || null;
    this.serverVersion = cache.serverVersion || 0;
    this.queue = read(OUTBOX_KEY, []);
    this.online = false;
    this.resync = true; // next server state replaces ours silently
    this.flushing = false;
    this.oneTapAtATime = false; // the server doesn't take lists of taps
    this.ws = null;
    this.retry = 0;
    this.realtime = cache.realtime || 'websocket';
    this.dataVersion = null;
    this.settingsKey = null;
    this.pollTimer = null;
    this.pollGen = 0; // polls started so far; only the latest one counts
    this.pollCtrl = null;
    this.pollStarted = 0;
    this.pollFails = 0;
    this.hiddenAt = document.visibilityState === 'hidden' ? Date.now() : 0;
    this.tickTimer = null;
    this.engine = null;
    this.ids = {}; // temporary id → real id, once synced
    this.ready = Engine.load().then((e) => {
      this.engine = e;
      this.catchUp();
    }).catch(() => {});

    // Back online: a socket from before the outage may look open but be dead,
    // so start a fresh one (it flushes the outbox when it opens).
    window.addEventListener('online', () => this.reconnect());
    window.addEventListener('offline', () => this.setOnline(false));
    // Opened again (from the home screen, the app switcher, another tab):
    // catch up with the other devices right away.
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') this.hiddenAt = Date.now();
      else this.wake();
    });
    window.addEventListener('pageshow', (e) => { if (e.persisted) this.wake(); });
    window.addEventListener('focus', () => this.wake());
  }

  /** The app is in front again: fetch the latest state now. */
  wake() {
    if (!this.token || document.visibilityState === 'hidden') return;
    // Away for a while: what happened meanwhile (a block that ended on the
    // computer…) is caught up quietly, without chimes or prompts.
    if (this.hiddenAt && Date.now() - this.hiddenAt > 10000) this.resync = true;
    this.hiddenAt = 0;
    this.catchUp(true);
    if (this.realtime === 'poll') this.pollNow();
    else if (!this.ws || this.ws.readyState > 1) this.connect();
    else this.ping();
  }

  setRealtime(mode) {
    this.realtime = mode === 'poll' ? 'poll' : 'websocket';
    this.persist();
  }

  setSettings(settings) {
    if (settings) {
      this.settings = settings;
      this.persist();
    }
  }

  now() {
    // Whole milliseconds: the engine and the server use integer timestamps.
    const t = Math.round(Date.now() + this.offset);
    // Never step back: a small correction holds the clock for a moment
    // instead of making the counters run backwards.
    if (t < this.lastNow && this.lastNow - t < 2000) return this.lastNow;
    this.lastNow = t;
    return t;
  }

  /**
   * One clock reading from a timed round trip (NTP-style): sent/got are local
   * times, received/replied the server's. Readings from the last two minutes
   * are kept and the one with the least network delay wins, so a slow reply
   * (a Vercel cold start) can't drag the clock around.
   */
  clockSample(sent, got, received, replied) {
    if (replied == null || got - sent > 10000) return;
    const t1 = received ?? replied;
    const offset = (t1 - sent + (replied - got)) / 2;
    const delay = got - sent - (replied - t1);
    this.clock = [...this.clock.filter((c) => got - c.at < 120000).slice(-7), { offset, delay, at: got }];
    this.offset = this.clock.reduce((a, b) => (b.delay < a.delay ? b : a)).offset;
    this.offsetFromPing = true;
  }

  emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  setToken(token) {
    this.token = token;
    if (token) {
      localStorage.setItem(TOKEN_KEY, token);
    } else {
      localStorage.removeItem(TOKEN_KEY);
      // Signing out forgets everything cached for this account.
      [CACHE_KEY, OUTBOX_KEY].forEach((k) => localStorage.removeItem(k));
      Object.keys(localStorage).filter((k) => k.startsWith(GET_PREFIX)).forEach((k) => localStorage.removeItem(k));
      this.queue = [];
      this.snapshot = null;
    }
    saveTokenForServiceWorker(token);
  }

  persist() {
    write(CACHE_KEY, {
      snapshot: this.snapshot,
      settings: this.settings,
      serverVersion: this.serverVersion,
      offset: this.offset,
      realtime: this.realtime,
    });
  }

  saveQueue() {
    write(OUTBOX_KEY, this.queue);
    this.emit('queued', this.queue.length);
  }

  // --- HTTP ----------------------------------------------------------------

  async fetchJson(method, path, body, signal) {
    const opts = { method, headers: {}, signal };
    if (this.token) opts.headers.Authorization = `Bearer ${this.token}`;
    if (body !== undefined) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    let res;
    try {
      res = await fetch(path, opts);
    } catch (e) {
      // Replaced by a newer request: says nothing about the connection.
      if (signal?.aborted && signal.reason === 'superseded') throw e;
      this.setOnline(false);
      throw new OfflineError();
    }
    if (res.status === 401 && this.token && !path.startsWith('/api/auth/')) {
      this.setToken(null);
      this.emit('logout');
    }
    if (!res.ok) {
      let msg = res.statusText;
      try {
        msg = (await res.json()).error || msg;
      } catch {}
      throw new ApiError(res.status, msg);
    }
    if (!this.online) this.setOnline(true);
    if (res.status === 204) return null;
    const type = res.headers.get('content-type') || '';
    return type.includes('json') ? res.json() : res.text();
  }

  /** The last good answer for a GET, instantly (undefined if never fetched). */
  cached(path) {
    return read(GET_PREFIX + path, undefined);
  }

  /** Does the outbox still hold changes to the list behind `path`? */
  pendingFor(path) {
    const p = path.split('?')[0];
    return this.queue.some((q) => q.kind === 'http'
      && (q.path === p || q.path.startsWith(`${p}/`) || (p === '/api/me' && q.path === '/api/settings')));
  }

  swapIds(value) {
    if (!Object.keys(this.ids).length) return value;
    let s = JSON.stringify(value);
    for (const [tmp, real] of Object.entries(this.ids)) s = s.split(tmp).join(real);
    return JSON.parse(s);
  }

  /**
   * GETs: network, falling back to the last good answer (and skipping the
   * network while our own changes to that list are still syncing).
   * Changes to lists and settings are applied locally at once and synced in
   * the background, online or not.
   */
  async request(method, path, body) {
    if (method === 'GET') {
      const cached = read(GET_PREFIX + path, undefined);
      if (cached !== undefined && this.pendingFor(path)) return cached;
      try {
        const data = await this.fetchJson('GET', path);
        if (CACHEABLE_GET.test(path)) write(GET_PREFIX + path, data);
        return data;
      } catch (e) {
        const cached = read(GET_PREFIX + path, undefined);
        if (e instanceof OfflineError && cached !== undefined) return cached;
        throw e;
      }
    }
    const queueable = COLLECTIONS.test(path.split('?')[0]) || path === '/api/settings' || /^\/api\/blocks\/[^/]+$/.test(path);
    if (queueable) return this.enqueueRequest(method, this.swapIds(path), this.swapIds(body));
    return this.fetchJson(method, path, body);
  }

  get(path) { return this.request('GET', path); }
  post(path, body) { return this.request('POST', path, body ?? {}); }
  put(path, body) { return this.request('PUT', path, body); }
  patch(path, body) { return this.request('PATCH', path, body); }
  del(path) { return this.request('DELETE', path); }

  /** Queue a change and apply it to the cached lists so the UI reflects it now. */
  enqueueRequest(method, path, body) {
    const item = { kind: 'http', method, path, body, at: this.now() };
    let result = null;
    const m = path.split('?')[0].match(COLLECTIONS);
    if (m) {
      const [, collection, id] = m;
      const listKey = GET_PREFIX + `/api/${collection}`;
      const list = read(listKey, []);
      if (method === 'POST' && !id) {
        item.tmpId = tmpId();
        result = { estimate: 1, done: false, archived: false, resolved: false, pomodoros: 0, focus_ms: 0, notes: '', ...body, id: item.tmpId, created_at: item.at, pending: true };
        list.push(result);
      } else if (method === 'PATCH' && id) {
        const i = list.findIndex((x) => x.id === id);
        if (i >= 0) {
          list[i] = { ...list[i], ...body, pending: true };
          if (collection === 'tasks' && 'done' in body) list[i].done_at = body.done ? item.at : null;
          result = list[i];
        }
      } else if (method === 'DELETE' && id) {
        const i = list.findIndex((x) => x.id === id);
        if (i >= 0) list.splice(i, 1);
      }
      write(listKey, list);
    } else if (path === '/api/settings') {
      result = { ...(this.settings || {}), ...body };
      this.settings = result;
      write(GET_PREFIX + '/api/settings', result);
      const me = read(GET_PREFIX + '/api/me', null);
      if (me) write(GET_PREFIX + '/api/me', { ...me, settings: result });
      if (this.engine && this.snapshot) {
        try {
          const r = this.engine.applySettings(this.snapshot.state, result, this.now());
          this.setLocal(r, []);
        } catch {}
      }
      this.persist();
    }
    this.queue.push(item);
    this.saveQueue();
    if (this.online) this.flushQueue();
    return result;
  }

  // --- timer -----------------------------------------------------------------

  /** Wrap an engine reply as a snapshot like the server sends. */
  makeSnapshot(state, now = this.now()) {
    let elapsed = 0;
    if (state.started_at != null) {
      if (state.status === 'running') elapsed = now - state.started_at - state.paused_ms;
      else if (state.status === 'paused') elapsed = state.paused_at - state.started_at - state.paused_ms;
    }
    return {
      state,
      server_time: now,
      elapsed_ms: Math.max(0, elapsed),
      remaining_ms: Math.max(0, state.duration_ms - Math.max(0, elapsed)),
      end_at: state.status === 'running' && state.started_at != null ? state.started_at + state.paused_ms + state.duration_ms : null,
      cycles: this.settings?.cycles ?? this.snapshot?.cycles ?? 4,
      needs_long_break: this.snapshot?.needs_long_break ?? false,
      local: true,
    };
  }

  setLocal(reply, events, quiet = false) {
    const prev = this.snapshot;
    this.snapshot = this.makeSnapshot(reply.state);
    this.deadline = reply.deadline;
    this.persist();
    this.emit('state', { snapshot: this.snapshot, prev, events: quiet ? [] : events, quiet });
    this.scheduleLocalTick();
  }

  /** State from the server: authoritative. */
  applyServer(snapshot, events = [], serverTime) {
    if (this.flushing) return; // our replay will produce the final state
    if (serverTime && !this.offsetFromPing) this.offset = serverTime - Date.now();
    const version = snapshot.state.version;
    if (!this.resync && version < this.serverVersion) return;
    const prev = this.snapshot;
    const silent = this.resync;
    this.resync = false;
    this.serverVersion = version;
    this.snapshot = snapshot;
    this.deadline = null;
    this.persist();
    // A quiet update catches up on what happened elsewhere: no chimes or prompts.
    this.emit('state', { snapshot, prev, events: silent ? [] : events, quiet: silent });
    this.scheduleLocalTick();
  }

  /** Resolves once the server's latest state is in (or after `ms` without it). */
  synced(ms = 4000) {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.removeEventListener('state', onState);
        resolve();
      };
      const onState = (e) => { if (!e.detail.snapshot.local) done(); };
      const timer = setTimeout(done, ms);
      this.addEventListener('state', onState);
    });
  }

  /** Kept for callers that already hold a server snapshot. */
  applySnapshot(snapshot, events = [], serverTime) {
    this.applyServer(snapshot, events, serverTime);
  }

  /** Send a timer command: shown immediately, synced now or later. */
  async command(cmd) {
    const at = this.now();
    this.cmdSeq++;
    if (this.engine && this.snapshot && this.settings) {
      try {
        this.setLocal(this.engine.apply(this.snapshot.state, this.settings, cmd, at), []);
      } catch {}
    }
    cmd = this.swapIds(cmd);
    if (this.queue.length || !this.online) {
      this.queue.push({ kind: 'timer', cmd: { ...cmd, at } });
      this.saveQueue();
      if (this.online) this.flushQueue();
      return this.snapshot;
    }
    // Sent with the moment it was pressed, so the server switches at exactly
    // the time shown here instead of when the request happens to arrive.
    this.inflight++;
    try {
      let snap;
      try {
        snap = await this.fetchJson('POST', '/api/timer', { ...cmd, at });
      } finally {
        this.inflight--;
      }
      this.applyServer(snap, [], snap.server_time);
      return snap;
    } catch (e) {
      if (e instanceof OfflineError) {
        this.queue.push({ kind: 'timer', cmd: { ...cmd, at } });
        this.saveQueue();
        return this.snapshot;
      }
      this.refresh();
      throw e;
    }
  }

  /**
   * Replay the outbox, mapping temporary ids to the real ones. Changes to
   * lists and settings go first, in order (a tap may name a task created
   * offline). Then every timer tap goes in one request: the server takes
   * each where it was made and only then runs the clock on to now, so a
   * pause isn't lost because the block it paused would have ended by the
   * time it arrives. A server from before lists takes one tap at a time.
   */
  async flushQueue() {
    if (this.flushing || !this.queue.length || !this.token) return;
    this.flushing = true;
    let timerSynced = false;
    const kinds = new Set();
    while (this.queue.length) {
      const http = this.queue.findIndex((q) => q.kind === 'http');
      const first = Math.max(http, 0);
      const n = http >= 0 || this.oneTapAtATime ? 1 : this.queue.length;
      const item = this.swapIds(this.queue[first]);
      try {
        if (item.kind === 'timer') {
          const cmds = this.queue.slice(0, n).map((q) => this.swapIds(q).cmd);
          await this.fetchJson('POST', '/api/timer', this.oneTapAtATime ? cmds[0] : cmds);
          timerSynced = true;
        } else {
          const res = await this.fetchJson(item.method, item.path, item.body);
          if (item.tmpId && res?.id) this.ids[item.tmpId] = res.id;
          const m = item.path.match(/^\/api\/([a-z]+)/);
          if (m) kinds.add(m[1]);
        }
      } catch (e) {
        if (e instanceof OfflineError) break; // still offline: try again later
        if (item.kind === 'timer') {
          if (e.status === 409 || e.status >= 500) break; // busy: try again later
          if (e.status === 422 && !this.oneTapAtATime) {
            this.oneTapAtATime = true;
            continue;
          }
        }
        // The server refused it (deleted meanwhile, invalid…): drop it, say so.
        this.emit('syncerror', e.message);
        if (item.kind === 'http') kinds.add('*');
      }
      this.queue.splice(first, n);
      this.queue = this.queue.map((q) => this.swapIds(q));
      this.saveQueue();
    }
    this.flushing = false;
    if (this.queue.length) return;
    if (timerSynced) {
      this.resync = true;
      await this.refresh();
    }
    // Pull the server's version of what we changed (real ids, counters).
    for (const kind of kinds) this.emit('data', kind === 'settings' ? '*' : kind);
  }

  async refresh() {
    try {
      const snap = await this.fetchJson('GET', '/api/timer');
      this.applyServer(snap, [], snap.server_time);
    } catch {}
  }

  /** Advance the local copy to now (after sleep, on open, offline at deadlines). */
  catchUp(silent = true) {
    if (!this.engine || !this.snapshot || !this.settings || this.online) return;
    try {
      const r = this.engine.tick(this.snapshot.state, this.settings, this.now());
      if (r.state.version !== this.snapshot.state.version || r.deadline !== this.deadline) this.setLocal(r, r.events, silent);
      else this.scheduleLocalTick(r.deadline);
    } catch {}
  }

  /** Offline, the device itself ends blocks at the right moment. */
  scheduleLocalTick(deadline = this.deadline) {
    clearTimeout(this.tickTimer);
    if (this.online || !this.engine || !this.snapshot) return;
    if (deadline == null && this.settings) {
      try { deadline = this.engine.tick(this.snapshot.state, this.settings, this.now()).deadline; } catch {}
    }
    if (deadline == null) return;
    const wait = Math.max(0, Math.min(deadline - this.now(), 2 ** 31 - 1)) + 20;
    this.tickTimer = setTimeout(() => this.catchUp(false), wait);
  }

  // --- live connection ---------------------------------------------------------

  reconnect() {
    clearTimeout(this.reconnectTimer);
    this.retry = 0;
    if (this.ws) {
      const old = this.ws;
      this.ws = null; // its onclose no longer matches: no retry from it
      try { old.close(); } catch {}
    }
    this.connect();
  }

  connect() {
    if (!this.token) return;
    if (this.realtime === 'poll') return this.pollNow();
    if (this.ws && this.ws.readyState <= 1) return;
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}/api/ws?token=${encodeURIComponent(this.token)}`);
    this.ws = ws;
    ws.onopen = async () => {
      this.retry = 0;
      this.setOnline(true);
      this.ping();
      await this.flushQueue();
    };
    ws.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      switch (msg.type) {
        case 'hello':
          this.setSettings(msg.settings);
          this.emit('settings', msg.settings);
          this.resync = true;
          this.applyServer(msg.snapshot, [], msg.server_time);
          break;
        case 'state':
          this.applyServer(msg.snapshot, msg.events || [], msg.server_time);
          break;
        case 'settings':
          this.setSettings(msg.settings);
          this.emit('settings', msg.settings);
          break;
        case 'data':
          this.emit('data', msg.kind);
          break;
        case 'goal_reached':
          this.emit('goal', msg.streak);
          break;
        case 'pong': {
          const rtt = Date.now() - msg.t;
          if (rtt >= 0 && rtt < 5000) this.clockSample(msg.t, Date.now(), msg.server_time, msg.server_time);
          break;
        }
      }
    };
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.setOnline(false);
      if (!this.token || ev.code === 1008 || ev.code === 4001) return;
      const delay = Math.min(30000, 1000 * 2 ** this.retry++) * (0.7 + Math.random() * 0.6);
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = setTimeout(() => this.connect(), delay);
    };
    ws.onerror = () => ws.close();
  }

  // --- polling (serverless) ------------------------------------------------------

  pollNow() {
    clearTimeout(this.pollTimer);
    this.pollTimer = null;
    if (this.polling) {
      // A request from before the phone put the app to sleep can hang for a
      // long time (or fail on wake): don't wait for it, ask again.
      if (Date.now() - this.pollStarted < 1500) return;
      this.pollCtrl?.abort('superseded');
    }
    this.pollOnce();
  }

  async pollOnce() {
    if (!this.token) return;
    const gen = ++this.pollGen;
    const ctrl = new AbortController();
    this.pollCtrl = ctrl;
    this.polling = true;
    this.pollStarted = Date.now();
    const timeout = setTimeout(() => ctrl.abort('timeout'), 8000);
    let ok = false;
    try {
      if (this.queue.length) await this.flushQueue();
      const seq = this.cmdSeq;
      const sent = Date.now();
      const r = await this.fetchJson('GET', '/api/sync', undefined, ctrl.signal);
      if (gen !== this.pollGen) return;
      ok = true;
      this.clockSample(sent, Date.now(), r.received_at, r.server_time);
      if (this.queue.length) await this.flushQueue();
      const key = JSON.stringify(r.settings);
      if (key !== this.settingsKey) {
        const first = this.settingsKey === null;
        this.settingsKey = key;
        this.setSettings(r.settings);
        if (!first) this.emit('settings', r.settings);
      }
      if (this.dataVersion !== null && r.data_version !== this.dataVersion) this.emit('data', '*');
      this.dataVersion = r.data_version;
      // A tap since this poll left (or still on its way) is newer than the
      // poll's answer: showing it would briefly undo the tap.
      if (seq === this.cmdSeq && !this.inflight) {
        const prev = this.snapshot && !this.snapshot.local ? this.snapshot : null;
        this.applyServer(r.snapshot, deriveEvents(prev, r.snapshot), r.server_time);
      }
    } catch {} finally {
      clearTimeout(timeout);
    }
    if (gen !== this.pollGen) return; // a newer poll took over
    this.polling = false;
    this.pollFails = ok ? 0 : this.pollFails + 1;
    this.schedulePoll();
  }

  /**
   * On screen: every 2 s while a block is active (4 s when stopped), and
   * exactly when the running block ends. In the background: every 30 s
   * (phones freeze the app anyway; it catches up when opened). Failures are
   * retried quickly at first: a phone's first request after waking often fails.
   */
  schedulePoll() {
    clearTimeout(this.pollTimer);
    if (!this.token) return;
    const s = this.snapshot?.state;
    const active = s && s.status !== 'stopped';
    let delay = active ? 2000 : 4000;
    if (this.pollFails) delay = Math.min(10000, 500 * 2 ** this.pollFails);
    if (document.visibilityState === 'hidden') delay = Math.max(delay, 30000);
    if (this.online && s && s.status === 'running' && s.started_at != null) {
      const untilEnd = s.started_at + s.paused_ms + s.duration_ms - this.now() + 300;
      if (untilEnd > 0 && untilEnd < delay) delay = untilEnd;
    }
    this.pollTimer = setTimeout(() => this.pollOnce(), delay);
  }

  disconnect() {
    clearTimeout(this.pollTimer);
    clearTimeout(this.tickTimer);
    this.pollGen++;
    this.pollCtrl?.abort('superseded');
    this.polling = false;
    const ws = this.ws;
    this.ws = null;
    ws?.close();
    this.setOnline(false);
  }

  ping() {
    if (this.ws?.readyState === 1) this.ws.send(JSON.stringify({ type: 'ping', t: Date.now() }));
  }

  setOnline(v) {
    if (this.online === v) return;
    this.online = v;
    if (!v) {
      // From now on the device keeps time itself; the next server state wins.
      this.resync = true;
      this.catchUp();
    } else {
      clearTimeout(this.tickTimer);
      if (this.queue.length) this.flushQueue();
    }
    this.emit('online', v);
  }
}

/**
 * Turn two consecutive server snapshots into the events a WebSocket would
 * have delivered (used when polling): finished / started / waiting / paused …
 */
export function deriveEvents(prev, next) {
  if (!prev || !next) return [];
  const p = prev.state;
  const n = next.state;
  const events = [];
  const end = p.started_at + p.paused_ms + p.duration_ms;
  // Only an end from the last few seconds rings: one from long ago happened
  // while this device was asleep and is caught up quietly.
  const endedNaturally = p.status === 'running' && p.started_at != null && !p.open_ended
    && end <= next.server_time + 1500 && end >= next.server_time - 15000;
  if (p.block_id !== n.block_id) {
    if (endedNaturally) events.push({ type: 'finished', phase: p.phase, next: n.phase });
    if (endedNaturally && p.phase === 'long_break' && p.session.id !== n.session.id) events.push({ type: 'session_completed', pomodoros: p.session.pomodoros });
    if (n.status === 'running') events.push({ type: 'started', phase: n.phase, auto: !!n.auto_started });
    else if (n.status === 'waiting') events.push({ type: 'waiting', next: n.phase });
  } else if (p.status !== n.status) {
    if (n.status === 'paused') events.push({ type: 'paused', phase: n.phase });
    else if (n.status === 'running') events.push(p.status === 'paused' ? { type: 'resumed', phase: n.phase } : { type: 'started', phase: n.phase, auto: !!n.auto_started });
    else if (n.status === 'stopped') events.push({ type: 'stopped', phase: p.phase });
  }
  return events;
}

// The service worker can't read localStorage; give it the token through IndexedDB
// so notification buttons ("Start break", "Skip") work while the app is closed.
function idb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('time', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('kv');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function saveTokenForServiceWorker(token) {
  try {
    const db = await idb();
    const tx = db.transaction('kv', 'readwrite');
    if (token) tx.objectStore('kv').put(token, 'token');
    else tx.objectStore('kv').delete('token');
  } catch {}
}

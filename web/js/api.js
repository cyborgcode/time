// Talks to the Kairos server: REST for actions, a WebSocket for live state,
// a clock offset so every device shows the same second, and an offline queue
// that replays button presses (with the time they happened) once back online.

const TOKEN_KEY = 'kairos.token';
const QUEUE_KEY = 'kairos.queue';

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export class Client extends EventTarget {
  constructor() {
    super();
    this.token = localStorage.getItem(TOKEN_KEY);
    this.offset = 0; // server_time - local time
    this.snapshot = null;
    this.settings = null;
    this.online = false;
    this.ws = null;
    this.retry = 0;
    this.queue = JSON.parse(localStorage.getItem(QUEUE_KEY) || '[]');
    // 'websocket' (self-hosted) or 'poll' (serverless hosts such as Vercel).
    this.realtime = 'websocket';
    this.dataVersion = null;
    this.settingsKey = null;
    this.pollTimer = null;
    window.addEventListener('online', () => this.connect());
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible' || !this.token) return;
      if (this.realtime === 'poll') this.pollNow();
      else if (!this.ws || this.ws.readyState > 1) this.connect();
      else this.ping();
    });
  }

  setRealtime(mode) {
    this.realtime = mode === 'poll' ? 'poll' : 'websocket';
  }

  now() {
    return Date.now() + this.offset;
  }

  emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  setToken(token) {
    this.token = token;
    if (token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);
    saveTokenForServiceWorker(token);
  }

  async request(method, path, body) {
    const opts = { method, headers: {} };
    if (this.token) opts.headers.Authorization = `Bearer ${this.token}`;
    if (body !== undefined) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    const res = await fetch(path, opts);
    if (res.status === 401 && this.token) {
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
    if (res.status === 204) return null;
    const type = res.headers.get('content-type') || '';
    return type.includes('json') ? res.json() : res.text();
  }

  get(path) { return this.request('GET', path); }
  post(path, body) { return this.request('POST', path, body ?? {}); }
  put(path, body) { return this.request('PUT', path, body); }
  patch(path, body) { return this.request('PATCH', path, body); }
  del(path) { return this.request('DELETE', path); }

  // --- timer ------------------------------------------------------------

  applySnapshot(snapshot, events = [], serverTime, force = false) {
    if (serverTime && !this.offsetFromPing) this.offset = serverTime - Date.now();
    const prev = this.snapshot;
    if (!force && prev && snapshot.state.version < prev.state.version) return;
    this.snapshot = snapshot;
    this.emit('state', { snapshot, prev, events });
  }

  /** Send a timer command. Pause/resume/start are applied optimistically. */
  async command(cmd) {
    const at = this.now();
    this.optimistic(cmd, at);
    try {
      const snap = await this.post('/api/timer', cmd);
      this.applySnapshot(snap, [], snap.server_time, true);
      return snap;
    } catch (e) {
      if (e instanceof ApiError) {
        this.refresh();
        throw e;
      }
      // Network failure: keep it for later.
      this.queue.push({ ...cmd, at });
      localStorage.setItem(QUEUE_KEY, JSON.stringify(this.queue));
      this.emit('queued', this.queue.length);
    }
  }

  optimistic(cmd, at) {
    const snap = this.snapshot && structuredClone(this.snapshot);
    if (!snap) return;
    const s = snap.state;
    const action = cmd.action === 'toggle' ? (s.status === 'running' ? 'pause' : s.status === 'paused' ? 'resume' : 'start') : cmd.action;
    if (action === 'pause' && s.status === 'running') {
      s.status = 'paused';
      s.paused_at = at;
    } else if (action === 'resume' && s.status === 'paused') {
      s.paused_ms += at - s.paused_at;
      s.paused_at = null;
      s.status = 'running';
    } else if (action === 'start' && (s.status === 'stopped' || s.status === 'waiting') && !cmd.phase) {
      s.status = 'running';
      s.started_at = at;
      s.paused_ms = 0;
    } else {
      return;
    }
    s.version += 0.5; // newer than the current state, older than the server's reply
    const prev = this.snapshot;
    this.snapshot = snap;
    this.emit('state', { snapshot: snap, prev, events: [], optimistic: true });
  }

  async flushQueue() {
    while (this.queue.length) {
      const cmd = this.queue[0];
      try {
        const snap = await this.post('/api/timer', cmd);
        this.applySnapshot(snap, [], snap.server_time);
      } catch (e) {
        if (!(e instanceof ApiError)) return; // still offline
      }
      this.queue.shift();
      localStorage.setItem(QUEUE_KEY, JSON.stringify(this.queue));
    }
    this.emit('queued', 0);
  }

  async refresh() {
    try {
      const snap = await this.get('/api/timer');
      this.applySnapshot(snap, [], snap.server_time, true);
    } catch {}
  }

  // --- live connection --------------------------------------------------

  connect() {
    if (!this.token) return;
    if (this.realtime === 'poll') return this.pollNow();
    if (this.ws && this.ws.readyState <= 1) return;
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}/api/ws?token=${encodeURIComponent(this.token)}`);
    this.ws = ws;
    ws.onopen = () => {
      this.retry = 0;
      this.setOnline(true);
      this.ping();
      this.flushQueue();
    };
    ws.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      switch (msg.type) {
        case 'hello':
          this.settings = msg.settings;
          this.emit('settings', msg.settings);
          this.applySnapshot(msg.snapshot, [], msg.server_time);
          break;
        case 'state':
          this.applySnapshot(msg.snapshot, msg.events || [], msg.server_time);
          break;
        case 'settings':
          this.settings = msg.settings;
          this.emit('settings', msg.settings);
          break;
        case 'data':
          this.emit('data', msg.kind);
          break;
        case 'goal_reached':
          this.emit('goal', msg.streak);
          break;
        case 'pong': {
          const now = Date.now();
          const rtt = now - msg.t;
          if (rtt >= 0 && rtt < 5000) {
            this.offset = msg.server_time - (msg.t + rtt / 2);
            this.offsetFromPing = true;
          }
          break;
        }
      }
    };
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.setOnline(false);
      if (!this.token) return;
      if (ev.code === 1008 || ev.code === 4001) return;
      const delay = Math.min(30000, 1000 * 2 ** this.retry++) * (0.7 + Math.random() * 0.6);
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = setTimeout(() => this.connect(), delay);
    };
    ws.onerror = () => ws.close();
  }

  // --- polling (serverless) -------------------------------------------

  pollNow() {
    clearTimeout(this.pollTimer);
    this.pollTimer = null;
    if (this.polling) return;
    this.pollOnce();
  }

  async pollOnce() {
    if (!this.token) return;
    this.polling = true;
    const sent = Date.now();
    try {
      const r = await this.get('/api/sync');
      const rtt = Date.now() - sent;
      if (rtt < 5000) {
        this.offset = r.server_time - (sent + rtt / 2);
        this.offsetFromPing = true;
      }
      this.setOnline(true);
      if (this.queue.length) this.flushQueue();
      const key = JSON.stringify(r.settings);
      if (key !== this.settingsKey) {
        const first = this.settingsKey === null;
        this.settingsKey = key;
        this.settings = r.settings;
        if (!first) this.emit('settings', r.settings);
      }
      if (this.dataVersion !== null && r.data_version !== this.dataVersion) this.emit('data', '*');
      this.dataVersion = r.data_version;
      const prev = this.snapshot;
      this.applySnapshot(r.snapshot, deriveEvents(prev, r.snapshot), r.server_time, true);
    } catch (e) {
      if (!(e instanceof ApiError)) this.setOnline(false);
    }
    this.polling = false;
    this.schedulePoll();
  }

  /** Poll often while a block is active, and exactly when it ends. */
  schedulePoll() {
    clearTimeout(this.pollTimer);
    if (!this.token || document.visibilityState === 'hidden') return;
    const s = this.snapshot?.state;
    const active = s && s.status !== 'stopped';
    let delay = this.online ? (active ? 3000 : 6000) : 10000;
    if (s && s.status === 'running' && s.started_at != null) {
      const untilEnd = s.started_at + s.paused_ms + s.duration_ms - this.now() + 300;
      if (untilEnd > 0 && untilEnd < delay) delay = untilEnd;
    }
    this.pollTimer = setTimeout(() => this.pollOnce(), delay);
  }

  disconnect() {
    clearTimeout(this.pollTimer);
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
    this.emit('online', v);
  }
}

/**
 * Turn two consecutive snapshots into the events a WebSocket would have
 * delivered (used when polling): finished / started / waiting / paused …
 */
export function deriveEvents(prev, next) {
  if (!prev || !next) return [];
  const p = prev.state;
  const n = next.state;
  const events = [];
  const endedNaturally = p.status === 'running' && p.started_at != null && !p.open_ended
    && p.started_at + p.paused_ms + p.duration_ms <= next.server_time + 1500;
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
    const req = indexedDB.open('kairos', 1);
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

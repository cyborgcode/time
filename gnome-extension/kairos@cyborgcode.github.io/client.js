// Kairos server client for GJS: REST via libsoup 3 and a WebSocket for live
// state. Kept free of GNOME Shell imports so it can be tested with plain gjs.

import GLib from 'gi://GLib';
import Soup from 'gi://Soup?version=3.0';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export class KairosClient {
    constructor({ userAgent = 'kairos-gnome/0.1', live = true } = {}) {
        this._live = live;
        this._session = new Soup.Session({ timeout: 20, user_agent: userAgent });
        this._handlers = new Map();
        this._ws = null;
        this._retry = 0;
        this._reconnectId = 0;
        this._watchdogId = 0;
        this._awaitingPong = false;
        this._serverUrl = '';
        this._token = '';
        this.offset = 0;
        this.snapshot = null;
        this.settings = null;
        this.online = false;
        this.destroyed = false;
        // 'websocket' (self-hosted) or 'poll' (serverless hosts such as Vercel)
        this._mode = null;
        this._pollId = 0;
        this._polling = false;
        this._background = false;
        this._dataVersion = null;
        this._settingsKey = null;
    }

    // --- tiny event emitter ------------------------------------------------

    on(name, fn) {
        if (!this._handlers.has(name))
            this._handlers.set(name, new Set());
        this._handlers.get(name).add(fn);
        return () => this._handlers.get(name)?.delete(fn);
    }

    _emit(name, ...args) {
        for (const fn of this._handlers.get(name) ?? []) {
            try {
                fn(...args);
            } catch (e) {
                logError(e, `kairos: ${name} handler`);
            }
        }
    }

    // --- configuration ------------------------------------------------------

    configure(serverUrl, token) {
        const url = (serverUrl || '').trim().replace(/\/+$/, '');
        const changed = url !== this._serverUrl || token !== this._token;
        this._serverUrl = url;
        this._token = (token || '').trim();
        if (changed) {
            this.disconnect();
            this._mode = null;
            this._dataVersion = null;
            this._settingsKey = null;
            this.snapshot = null;
            if (this.configured)
                this.connect();
        }
    }

    get configured() {
        return /^https?:\/\/.+/.test(this._serverUrl) && this._token.length > 0;
    }

    get serverUrl() {
        return this._serverUrl;
    }

    now() {
        return Date.now() + this.offset;
    }

    // --- REST ---------------------------------------------------------------

    request(method, path, body = undefined, { auth = true, server = this._serverUrl } = {}) {
        return new Promise((resolve, reject) => {
            let msg;
            try {
                msg = Soup.Message.new(method, `${server}${path}`);
            } catch (e) {
                reject(new Error(`Invalid server URL: ${server}`));
                return;
            }
            if (!msg) {
                reject(new Error(`Invalid server URL: ${server}`));
                return;
            }
            if (auth && this._token)
                msg.request_headers.append('Authorization', `Bearer ${this._token}`);
            if (body !== undefined)
                msg.set_request_body_from_bytes('application/json', new GLib.Bytes(encoder.encode(JSON.stringify(body))));
            this._session.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, null, (session, res) => {
                let text = '';
                try {
                    const bytes = session.send_and_read_finish(res);
                    text = bytes ? decoder.decode(bytes.get_data() ?? new Uint8Array()) : '';
                } catch (e) {
                    reject(new Error(e.message));
                    return;
                }
                const status = msg.get_status();
                let data = null;
                try {
                    data = text ? JSON.parse(text) : null;
                } catch {
                    data = text;
                }
                if (status >= 200 && status < 300) {
                    resolve(data);
                } else {
                    const err = new Error(data?.error ?? `HTTP ${status}`);
                    err.status = status;
                    if (status === 401)
                        this._emit('unauthorized');
                    reject(err);
                }
            });
        });
    }

    /** Send a timer command; `at` lets a pause start in the past (idle detection). */
    async command(cmd) {
        const snap = await this.request('POST', '/api/timer', cmd);
        this._applySnapshot(snap, [], true);
        if (this._mode === 'poll')
            this._schedulePoll();
        return snap;
    }

    async login(serverUrl, username, password, deviceName) {
        const url = serverUrl.trim().replace(/\/+$/, '');
        return this.request('POST', '/api/auth/login', {
            username, password, device_name: deviceName, device_kind: 'gnome',
        }, { auth: false, server: url });
    }

    // --- live state ---------------------------------------------------------

    _applySnapshot(snapshot, events = [], force = false) {
        if (!snapshot?.state)
            return;
        const prev = this.snapshot;
        if (!force && prev && snapshot.state.version < prev.state.version)
            return;
        this.snapshot = snapshot;
        this._emit('state', snapshot, prev, events);
    }

    connect() {
        if (!this._live || !this.configured || this.destroyed || this._ws)
            return;
        if (this._mode === null) {
            // Ask the server how it delivers live updates.
            this.request('GET', '/api/config', undefined, {auth: false})
                .then(config => {
                    this._mode = config?.realtime === 'poll' ? 'poll' : 'websocket';
                    this.connect();
                })
                .catch(() => this._scheduleReconnect());
            return;
        }
        if (this._mode === 'poll') {
            this._pollNow();
            return;
        }
        const url = `${this._serverUrl}/api/ws?token=${encodeURIComponent(this._token)}`;
        let msg;
        try {
            msg = Soup.Message.new('GET', url);
        } catch {
            return;
        }
        this._connecting = true;
        this._session.websocket_connect_async(msg, null, null, GLib.PRIORITY_DEFAULT, null, (session, res) => {
            this._connecting = false;
            let conn;
            try {
                conn = session.websocket_connect_finish(res);
            } catch (e) {
                if (msg.get_status() === 401)
                    this._emit('unauthorized');
                this._scheduleReconnect();
                return;
            }
            if (this.destroyed) {
                conn.close(Soup.WebsocketCloseCode.NORMAL, null);
                return;
            }
            this._ws = conn;
            try {
                conn.keepalive_interval = 30;
            } catch {}
            conn.connect('message', (_c, type, bytes) => {
                if (type !== Soup.WebsocketDataType.TEXT)
                    return;
                this._onMessage(decoder.decode(bytes.get_data()));
            });
            conn.connect('closed', () => this._onClosed(conn));
            conn.connect('error', () => {});
            this._retry = 0;
            this._setOnline(true);
            this.ping();
            this._startWatchdog();
        });
    }

    _onMessage(text) {
        let msg;
        try {
            msg = JSON.parse(text);
        } catch {
            return;
        }
        switch (msg.type) {
        case 'hello':
            this.settings = msg.settings;
            this._emit('settings', msg.settings);
            this._applySnapshot(msg.snapshot, [], true);
            break;
        case 'state':
            this._applySnapshot(msg.snapshot, msg.events ?? []);
            break;
        case 'settings':
            this.settings = msg.settings;
            this._emit('settings', msg.settings);
            break;
        case 'data':
            this._emit('data', msg.kind);
            break;
        case 'goal_reached':
            this._emit('goal', msg.streak);
            break;
        case 'pong': {
            this._awaitingPong = false;
            const rtt = Date.now() - msg.t;
            if (rtt >= 0 && rtt < 5000)
                this.offset = msg.server_time - (msg.t + rtt / 2);
            break;
        }
        }
    }

    ping() {
        if (!this._ws || this._ws.get_state() !== Soup.WebsocketState.OPEN)
            return;
        this._awaitingPong = true;
        this._ws.send_text(JSON.stringify({ type: 'ping', t: Date.now() }));
    }

    // Detect half-open connections (e.g. after suspend): no pong → reconnect.
    _startWatchdog() {
        this._stopWatchdog();
        this._watchdogId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 45, () => {
            if (!this._ws)
                return GLib.SOURCE_REMOVE;
            if (this._awaitingPong) {
                this.reconnect();
                return GLib.SOURCE_REMOVE;
            }
            this.ping();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _stopWatchdog() {
        if (this._watchdogId) {
            GLib.source_remove(this._watchdogId);
            this._watchdogId = 0;
        }
    }

    _onClosed(conn) {
        if (this._ws !== conn)
            return;
        this._ws = null;
        this._stopWatchdog();
        this._setOnline(false);
        this._scheduleReconnect();
    }

    _scheduleReconnect() {
        if (this.destroyed || !this.configured || this._reconnectId)
            return;
        const delay = Math.min(60, 2 ** this._retry++) * (0.7 + Math.random() * 0.6);
        this._reconnectId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, Math.round(delay * 1000), () => {
            this._reconnectId = 0;
            this.connect();
            return GLib.SOURCE_REMOVE;
        });
    }

    /** Drop the connection and reconnect right away (network change, resume). */
    reconnect() {
        this._retry = 0;
        if (this._mode === 'poll') {
            this._pollNow();
            return;
        }
        const ws = this._ws;
        this._ws = null;
        this._stopWatchdog();
        if (ws && ws.get_state() === Soup.WebsocketState.OPEN)
            ws.close(Soup.WebsocketCloseCode.NORMAL, null);
        if (this._reconnectId) {
            GLib.source_remove(this._reconnectId);
            this._reconnectId = 0;
        }
        this._setOnline(false);
        this.connect();
    }

    // --- polling (serverless servers) ---------------------------------------

    /** Slow polling down while the screen is locked. */
    setBackground(background) {
        this._background = background;
        if (!background && this._mode === 'poll')
            this._pollNow();
    }

    _pollNow() {
        if (this._pollId) {
            GLib.source_remove(this._pollId);
            this._pollId = 0;
        }
        if (!this._polling)
            this._pollOnce();
    }

    async _pollOnce() {
        if (!this.configured || this.destroyed)
            return;
        this._polling = true;
        const sent = Date.now();
        try {
            const r = await this.request('GET', '/api/sync');
            const rtt = Date.now() - sent;
            if (rtt < 5000)
                this.offset = r.server_time - (sent + rtt / 2);
            this._retry = 0;
            this._setOnline(true);
            const key = JSON.stringify(r.settings);
            if (key !== this._settingsKey) {
                this._settingsKey = key;
                this.settings = r.settings;
                this._emit('settings', r.settings);
            }
            if (this._dataVersion !== null && r.data_version !== this._dataVersion)
                this._emit('data', '*');
            this._dataVersion = r.data_version;
            const prev = this.snapshot;
            this._applySnapshot(r.snapshot, deriveEvents(prev, r.snapshot), true);
        } catch (e) {
            if (e.status === undefined) {
                this._setOnline(false);
                this._retry++;
            }
        }
        this._polling = false;
        this._schedulePoll();
    }

    _schedulePoll() {
        if (this.destroyed || !this.configured)
            return;
        if (this._pollId)
            GLib.source_remove(this._pollId);
        const s = this.snapshot?.state;
        const active = s && s.status !== 'stopped';
        let delay = this.online ? (active ? 5000 : 15000) : Math.min(60000, 2000 * 2 ** this._retry);
        if (this._background)
            delay *= 4;
        // Wake up right when the running block ends.
        if (s && s.status === 'running' && s.started_at !== null && s.started_at !== undefined) {
            const untilEnd = s.started_at + s.paused_ms + s.duration_ms - this.now() + 300;
            if (untilEnd > 0 && untilEnd < delay)
                delay = untilEnd;
        }
        this._pollId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, Math.round(delay), () => {
            this._pollId = 0;
            this._pollOnce();
            return GLib.SOURCE_REMOVE;
        });
    }

    disconnect() {
        if (this._pollId) {
            GLib.source_remove(this._pollId);
            this._pollId = 0;
        }
        if (this._reconnectId) {
            GLib.source_remove(this._reconnectId);
            this._reconnectId = 0;
        }
        this._stopWatchdog();
        const ws = this._ws;
        this._ws = null;
        if (ws && ws.get_state() === Soup.WebsocketState.OPEN)
            ws.close(Soup.WebsocketCloseCode.NORMAL, null);
        this._setOnline(false);
    }

    _setOnline(v) {
        if (this.online === v)
            return;
        this.online = v;
        this._emit('online', v);
    }

    destroy() {
        this.destroyed = true;
        this.disconnect();
        this._handlers.clear();
        this._session.abort();
    }
}

/**
 * Turn two consecutive snapshots into the events a WebSocket would have
 * delivered (used when polling): finished / started / waiting / paused …
 */
export function deriveEvents(prev, next) {
    if (!prev || !next)
        return [];
    const p = prev.state;
    const n = next.state;
    const events = [];
    const endedNaturally = p.status === 'running' && p.started_at !== null && !p.open_ended &&
        p.started_at + p.paused_ms + p.duration_ms <= next.server_time + 1500;
    if (p.block_id !== n.block_id) {
        if (endedNaturally)
            events.push({type: 'finished', phase: p.phase, next: n.phase});
        if (endedNaturally && p.phase === 'long_break' && p.session.id !== n.session.id)
            events.push({type: 'session_completed', pomodoros: p.session.pomodoros});
        if (n.status === 'running')
            events.push({type: 'started', phase: n.phase, auto: !!n.auto_started});
        else if (n.status === 'waiting')
            events.push({type: 'waiting', next: n.phase});
    } else if (p.status !== n.status) {
        if (n.status === 'paused')
            events.push({type: 'paused', phase: n.phase});
        else if (n.status === 'running')
            events.push(p.status === 'paused' ? {type: 'resumed', phase: n.phase} : {type: 'started', phase: n.phase, auto: !!n.auto_started});
        else if (n.status === 'stopped')
            events.push({type: 'stopped', phase: p.phase});
    }
    return events;
}

/** Elapsed / remaining computed from the authoritative timestamps. */
export function timing(snapshot, now) {
    const s = snapshot.state;
    let elapsed = 0;
    if (s.started_at !== null && s.started_at !== undefined) {
        if (s.status === 'running')
            elapsed = now - s.started_at - s.paused_ms;
        else if (s.status === 'paused')
            elapsed = s.paused_at - s.started_at - s.paused_ms;
    }
    elapsed = Math.max(0, elapsed);
    const remaining = Math.max(0, s.duration_ms - elapsed);
    const countUp = s.open_ended && s.phase === 'pomodoro';
    const idle = s.status === 'stopped' || s.status === 'waiting';
    return {
        elapsed,
        remaining,
        countUp,
        display: countUp ? elapsed : idle ? s.duration_ms : remaining,
        progress: countUp ? 0 : s.duration_ms ? Math.min(1, elapsed / s.duration_ms) : 0,
    };
}

export function formatClock(ms, { seconds = true } = {}) {
    const total = Math.max(0, Math.round(ms / 1000));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    if (!seconds) {
        const mins = Math.ceil(ms / 60000);
        return mins >= 60 ? `${Math.floor(mins / 60)}h${String(mins % 60).padStart(2, '0')}` : `${mins}m`;
    }
    return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

export function formatDuration(ms) {
    const mins = Math.round(ms / 60000);
    if (mins < 60)
        return `${mins} min`;
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return m ? `${h} h ${m} min` : `${h} h`;
}

export const PHASE_LABELS = {
    pomodoro: 'Focus',
    short_break: 'Short break',
    long_break: 'Long break',
};

// time server client for GJS: REST via libsoup 3, live state over a
// WebSocket (self-hosted) or polling (Vercel), and offline-first: the Rust
// timer engine runs locally (WebAssembly), the last state is cached on disk
// and every change is queued and replayed when the server is reachable.
// Kept free of GNOME Shell imports so it can be tested with plain gjs.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Soup from 'gi://Soup?version=3.0';

/** The time engine compiled to WebAssembly (same code as the server). */
export class Engine {
    constructor(path) {
        const [, bytes] = Gio.File.new_for_path(path).load_contents(null);
        // GJS only offers the synchronous WebAssembly API.
        this._x = new WebAssembly.Instance(new WebAssembly.Module(bytes), {}).exports;
        this._seed = GLib.random_int_range(1, 2 ** 31 - 1) * 4096 + GLib.random_int_range(0, 4095);
    }

    call(request) {
        if (this._seed) {
            request = {...request, seed: this._seed};
            this._seed = 0;
        }
        const x = this._x;
        const input = encoder.encode(JSON.stringify(request));
        const ptr = x.alloc(input.length);
        new Uint8Array(x.memory.buffer, ptr, input.length).set(input);
        const packed = BigInt.asUintN(64, BigInt(x.run(ptr, input.length)));
        const outPtr = Number(packed >> 32n);
        const outLen = Number(packed & 0xffffffffn);
        const reply = JSON.parse(decoder.decode(new Uint8Array(x.memory.buffer, outPtr, outLen).slice()));
        x.dealloc(outPtr, outLen);
        if (reply.error)
            throw new Error(reply.error);
        return reply;
    }

    tick(state, settings, now) {
        return this.call({op: 'tick', state, settings, now});
    }

    apply(state, settings, command, now) {
        const {at: _at, ...cmd} = command;
        return this.call({op: 'apply', state, settings, command: cmd, now});
    }
}

function defaultCacheFile() {
    return GLib.build_filenamev([GLib.get_user_cache_dir(), 'time-gnome', 'state.json']);
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export class TimeClient {
    constructor({ userAgent = 'time-gnome/0.1', live = true, enginePath = null, cacheFile = defaultCacheFile() } = {}) {
        this._live = live;
        this._cacheFile = live ? cacheFile : null;
        this.engine = null;
        if (enginePath) {
            try {
                this.engine = new Engine(enginePath);
            } catch (e) {
                logError(e, 'time: offline engine unavailable');
            }
        }
        this.queue = [];
        this._flushing = false;
        this._resync = true;
        this._serverVersion = 0;
        this._tickId = 0;
        this._deadline = null;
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
        this._clock = []; // recent clock readings, see _clockSample()
        this._lastNow = 0;
        this._cmdSeq = 0; // timer commands so far
        this._inflight = 0; // timer commands still on their way to the server
        this.snapshot = null;
        this.settings = null;
        this.online = false;
        this.destroyed = false;
        // 'websocket' (self-hosted) or 'poll' (serverless hosts such as Vercel)
        this._mode = null;
        this._pollId = 0;
        this._polling = false;
        this._pollGen = 0; // polls started so far; only the latest one counts
        this._pollCancel = null;
        this._pollStarted = 0;
        this._lastPollOk = 0;
        this._background = false; // screen locked
        this._away = false; // no keyboard or mouse for a while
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
                logError(e, `time: ${name} handler`);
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
            this.queue = [];
            this._restore();
            if (this.snapshot)
                this._emit('state', this.snapshot, null, []);
            if (this.configured)
                this.connect();
            this._catchUp();
        }
    }

    // --- offline cache ---------------------------------------------------------

    _restore() {
        if (!this._cacheFile || !this.configured)
            return;
        try {
            const [ok, bytes] = GLib.file_get_contents(this._cacheFile);
            if (!ok)
                return;
            const c = JSON.parse(decoder.decode(bytes));
            // Only reuse what belongs to this server and account.
            if (c.server !== this._serverUrl || c.account !== this._account())
                return;
            this.snapshot = c.snapshot ?? null;
            this.settings = c.settings ?? null;
            this.queue = c.queue ?? [];
            this._mode = c.mode ?? null;
            this.offset = c.offset ?? 0;
            this._serverVersion = c.serverVersion ?? 0;
        } catch {
            // No cache yet.
        }
    }

    _persist() {
        if (!this._cacheFile || !this.configured)
            return;
        try {
            GLib.mkdir_with_parents(GLib.path_get_dirname(this._cacheFile), 0o700);
            GLib.file_set_contents(this._cacheFile, JSON.stringify({
                server: this._serverUrl,
                account: this._account(),
                snapshot: this.snapshot,
                settings: this.settings,
                queue: this.queue,
                mode: this._mode,
                offset: this.offset,
                serverVersion: this._serverVersion,
            }));
        } catch (e) {
            logError(e, 'time: saving cache');
        }
    }

    /** A short fingerprint of the token (the token itself isn't stored here). */
    _account() {
        return GLib.compute_checksum_for_string(GLib.ChecksumType.SHA256, this._token, -1).slice(0, 16);
    }

    get pending() {
        return this.queue.length;
    }

    get configured() {
        return /^https?:\/\/.+/.test(this._serverUrl) && this._token.length > 0;
    }

    get serverUrl() {
        return this._serverUrl;
    }

    now() {
        // Whole milliseconds: the engine and the server use integer timestamps.
        const t = Math.round(Date.now() + this.offset);
        // Never step back: a small correction holds the clock for a moment
        // instead of making the countdown jump backwards.
        if (t < this._lastNow && this._lastNow - t < 2000)
            return this._lastNow;
        this._lastNow = t;
        return t;
    }

    // One clock reading from a timed round trip (NTP-style). The reading with
    // the least network delay from the last two minutes wins, so one slow
    // reply (a serverless cold start) can't drag the clock around.
    _clockSample(sent, got, received, replied) {
        if (replied === undefined || replied === null || got - sent > 10000)
            return;
        const t1 = received ?? replied;
        const offset = (t1 - sent + (replied - got)) / 2;
        const delay = got - sent - (replied - t1);
        this._clock = [...this._clock.filter(c => got - c.at < 120000).slice(-7), {offset, delay, at: got}];
        this.offset = this._clock.reduce((a, b) => b.delay < a.delay ? b : a).offset;
    }

    // --- REST ---------------------------------------------------------------

    request(method, path, body = undefined, { auth = true, server = this._serverUrl, cancellable = null } = {}) {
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
            this._session.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, cancellable, (session, res) => {
                let text = '';
                try {
                    const bytes = session.send_and_read_finish(res);
                    text = bytes ? decoder.decode(bytes.get_data() ?? new Uint8Array()) : '';
                } catch (e) {
                    const err = new Error(e.message);
                    err.network = true;
                    // Replaced by a newer request: says nothing about the connection.
                    err.superseded = cancellable?.reason === 'superseded';
                    if (server === this._serverUrl && !err.superseded)
                        this._setOnline(false);
                    reject(err);
                    return;
                }
                if (server === this._serverUrl && !this.online && msg.get_status() > 0 && msg.get_status() < 500)
                    this._setOnline(true);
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

    /**
     * Send a timer command. It shows immediately (local engine) and is synced
     * now or, offline, later. `at` lets a pause start in the past (idle).
     */
    async command(cmd) {
        const now = this.now();
        const at = cmd.at ?? now;
        this._cmdSeq++;
        const state = this.snapshot?.state;
        // A pause dated back (idle) to before the timer's latest change (made
        // on another device meanwhile) is dropped by the server: don't show it.
        const stale = state && at < state.changed_at && cmd.action !== 'set_focus';
        if (this.engine && state && this.settings && !stale) {
            try {
                let reply = this.engine.apply(state, this.settings, cmd, Math.min(now, at));
                reply = this.engine.tick(reply.state, this.settings, now);
                this._setLocal(reply, []);
            } catch (e) {
                logError(e, 'time: local engine');
            }
        }
        if (this.queue.length || !this.online) {
            this._enqueue({...cmd, at});
            return this.snapshot;
        }
        // Sent with the moment it happened, so the server switches at exactly
        // the time shown here instead of when the request arrives.
        this._inflight++;
        try {
            let snap;
            try {
                snap = await this.request('POST', '/api/timer', {...cmd, at});
            } finally {
                this._inflight--;
            }
            this._applySnapshot(snap, []);
            if (this._mode === 'poll')
                this._schedulePoll();
            return snap;
        } catch (e) {
            if (e.network) {
                this._enqueue({...cmd, at});
                return this.snapshot;
            }
            throw e;
        }
    }

    _enqueue(cmd) {
        this.queue.push(cmd);
        this._persist();
        this._emit('queued', this.queue.length);
        if (this.online)
            this._flushQueue();
    }

    /** Replay queued commands in order, at the time they were pressed. */
    async _flushQueue() {
        if (this._flushing || !this.queue.length || !this.configured)
            return;
        this._flushing = true;
        let synced = false;
        while (this.queue.length) {
            try {
                await this.request('POST', '/api/timer', this.queue[0]);
                synced = true;
            } catch (e) {
                if (e.network)
                    break; // still offline
                // Refused by the server: drop it.
            }
            this.queue.shift();
            this._persist();
        }
        this._flushing = false;
        this._emit('queued', this.queue.length);
        if (synced && !this.queue.length) {
            this._resync = true;
            try {
                const snap = await this.request('GET', '/api/timer');
                this._applySnapshot(snap, []);
            } catch {}
        }
    }

    /** Wrap an engine reply as a snapshot like the server sends. */
    _setLocal(reply, events) {
        const s = reply.state;
        const now = this.now();
        let elapsed = 0;
        if (s.started_at !== null && s.started_at !== undefined) {
            if (s.status === 'running')
                elapsed = now - s.started_at - s.paused_ms;
            else if (s.status === 'paused')
                elapsed = s.paused_at - s.started_at - s.paused_ms;
        }
        const prev = this.snapshot;
        this.snapshot = {
            state: s,
            server_time: now,
            elapsed_ms: Math.max(0, elapsed),
            remaining_ms: Math.max(0, s.duration_ms - Math.max(0, elapsed)),
            end_at: s.status === 'running' && s.started_at !== null ? s.started_at + s.paused_ms + s.duration_ms : null,
            cycles: this.settings?.cycles ?? prev?.cycles ?? 4,
            needs_long_break: prev?.needs_long_break ?? false,
            local: true,
        };
        this._deadline = reply.deadline;
        this._persist();
        this._emit('state', this.snapshot, prev, events);
        this._scheduleLocalTick();
    }

    /** Offline, advance the local copy to now (and at each deadline). */
    _catchUp(silent = true) {
        if (!this.engine || !this.snapshot || !this.settings || this.online)
            return;
        try {
            const reply = this.engine.tick(this.snapshot.state, this.settings, this.now());
            if (reply.state.version !== this.snapshot.state.version)
                this._setLocal(reply, silent ? [] : reply.events);
            else {
                this._deadline = reply.deadline;
                this._scheduleLocalTick();
            }
        } catch (e) {
            logError(e, 'time: local tick');
        }
    }

    _scheduleLocalTick() {
        if (this._tickId) {
            GLib.source_remove(this._tickId);
            this._tickId = 0;
        }
        if (this.online || !this.engine || this._deadline === null || this._deadline === undefined || this.destroyed)
            return;
        const wait = Math.max(0, Math.min(this._deadline - this.now(), 2 ** 31 - 1)) + 20;
        this._tickId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, wait, () => {
            this._tickId = 0;
            this._catchUp(false);
            return GLib.SOURCE_REMOVE;
        });
    }

    async login(serverUrl, username, password, deviceName) {
        const url = serverUrl.trim().replace(/\/+$/, '');
        return this.request('POST', '/api/auth/login', {
            username, password, device_name: deviceName, device_kind: 'gnome',
        }, { auth: false, server: url });
    }

    // --- live state ---------------------------------------------------------

    /**
     * Resolves true once every timer command made so far has reached the
     * server; false when offline (they wait in the queue) or after `ms`.
     */
    delivered(ms = 3000) {
        return new Promise(resolve => {
            const deadline = Date.now() + ms;
            const check = () => {
                if (!this.queue.length && !this._inflight)
                    resolve(true);
                else if (!this.online || Date.now() >= deadline)
                    resolve(false);
                else
                    return GLib.SOURCE_CONTINUE;
                return GLib.SOURCE_REMOVE;
            };
            if (check() === GLib.SOURCE_CONTINUE)
                GLib.timeout_add(GLib.PRIORITY_DEFAULT, 50, check);
        });
    }

    /** Resolves once the server's latest state is in (or after `ms` without it). */
    synced(ms = 4000) {
        return new Promise(resolve => {
            let timeoutId = 0;
            const off = this.on('state', snapshot => {
                if (!snapshot.local)
                    done();
            });
            const done = () => {
                off();
                if (timeoutId)
                    GLib.source_remove(timeoutId);
                timeoutId = 0;
                resolve();
            };
            timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
                timeoutId = 0;
                done();
                return GLib.SOURCE_REMOVE;
            });
        });
    }

    /** State from the server: authoritative. */
    _applySnapshot(snapshot, events = []) {
        if (!snapshot?.state || this._flushing)
            return;
        if (!this._resync && snapshot.state.version < this._serverVersion)
            return;
        const silent = this._resync;
        this._resync = false;
        this._serverVersion = snapshot.state.version;
        const prev = this.snapshot;
        this.snapshot = snapshot;
        this._deadline = null;
        this._persist();
        this._emit('state', snapshot, prev, silent ? [] : events);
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
            this._resync = true;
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
            this._resync = true;
            this._applySnapshot(msg.snapshot, []);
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
                this._clockSample(msg.t, Date.now(), msg.server_time, msg.server_time);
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

    /** Slow polling down while the screen is locked; catch up when unlocked. */
    setBackground(background) {
        this._background = background;
        if (!background)
            this.wake();
    }

    /** Slow polling down while nobody is at the computer; catch up on return. */
    setAway(away) {
        this._away = away;
        if (!away)
            this.wake();
    }

    /**
     * Someone is looking (back at the computer, unlocked, opened the menu):
     * fetch the latest state from the other devices now.
     */
    wake() {
        if (!this.configured || this.destroyed)
            return;
        this._catchUp();
        if (this._mode === 'poll')
            this._pollNow();
        else if (this._ws)
            this.ping();
        else
            this.connect();
    }

    _pollNow() {
        if (this._pollId) {
            GLib.source_remove(this._pollId);
            this._pollId = 0;
        }
        if (this._polling) {
            // A request from before a suspend can hang for a long time: don't
            // wait for it, ask again.
            if (Date.now() - this._pollStarted < 1500)
                return;
            this._cancelPoll();
        }
        this._pollOnce();
    }

    _cancelPoll() {
        if (this._pollCancel) {
            this._pollCancel.reason = 'superseded';
            this._pollCancel.cancel();
            this._pollCancel = null;
        }
    }

    async _pollOnce() {
        if (!this.configured || this.destroyed)
            return;
        const gen = ++this._pollGen;
        const cancellable = new Gio.Cancellable();
        this._pollCancel = cancellable;
        this._polling = true;
        this._pollStarted = Date.now();
        // Give up on a request after 8 s (and retry soon) instead of Soup's 20 s.
        let timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 8000, () => {
            timeoutId = 0;
            cancellable.reason = 'timeout';
            cancellable.cancel();
            return GLib.SOURCE_REMOVE;
        });
        try {
            if (this.queue.length)
                await this._flushQueue();
            const seq = this._cmdSeq;
            const sent = Date.now();
            const r = await this.request('GET', '/api/sync', undefined, {cancellable});
            if (gen !== this._pollGen)
                return;
            this._clockSample(sent, Date.now(), r.received_at, r.server_time);
            // Nothing heard for a while (suspended, offline): what happened
            // meanwhile is caught up quietly, without sounds or notifications.
            if (this._lastPollOk && Date.now() - this._lastPollOk > 75000)
                this._resync = true;
            this._lastPollOk = Date.now();
            r.stale = seq !== this._cmdSeq || this._inflight > 0;
            this._retry = 0;
            this._setOnline(true);
            const key = JSON.stringify(r.settings);
            if (key !== this._settingsKey) {
                this._settingsKey = key;
                this.settings = r.settings;
                this._persist();
                this._emit('settings', r.settings);
            }
            if (this._dataVersion !== null && r.data_version !== this._dataVersion)
                this._emit('data', '*');
            this._dataVersion = r.data_version;
            if (this.queue.length)
                await this._flushQueue();
            // A command sent since this poll left is newer than its answer:
            // showing the answer would briefly undo the command.
            if (!r.stale) {
                const prev = this.snapshot && !this.snapshot.local ? this.snapshot : null;
                this._applySnapshot(r.snapshot, deriveEvents(prev, r.snapshot));
            }
        } catch (e) {
            if (gen !== this._pollGen || e.superseded)
                return;
            if (e.status === undefined) {
                this._setOnline(false);
                this._retry++;
            }
        } finally {
            if (timeoutId)
                GLib.source_remove(timeoutId);
            if (this._pollCancel === cancellable)
                this._pollCancel = null;
        }
        if (gen !== this._pollGen)
            return; // a newer poll took over
        this._polling = false;
        this._schedulePoll();
    }

    /**
     * At the computer: every 3 s while a block is active (5 s when stopped),
     * and exactly when the running block ends. Locked or away: every 30 s,
     * with a catch-up the moment you're back. Failures are retried quickly at
     * first (1, 2, 4 … s).
     */
    _schedulePoll() {
        if (this.destroyed || !this.configured)
            return;
        if (this._pollId)
            GLib.source_remove(this._pollId);
        const s = this.snapshot?.state;
        const active = s && s.status !== 'stopped';
        let delay = this.online ? (active ? 3000 : 5000) : Math.min(15000, 1000 * 2 ** Math.max(0, this._retry - 1));
        if (this._background || this._away)
            delay = Math.max(delay, 30000);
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
        this._pollGen++;
        this._cancelPoll();
        this._polling = false;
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
        if (!v) {
            // The device keeps time itself now; the next server state wins.
            this._resync = true;
            this._catchUp();
        } else {
            if (this._tickId) {
                GLib.source_remove(this._tickId);
                this._tickId = 0;
            }
            if (this.queue.length)
                this._flushQueue();
        }
        this._emit('online', v);
    }

    destroy() {
        this.destroyed = true;
        // Nobody listens any more (the panel is already gone): say nothing.
        this._handlers.clear();
        this.disconnect();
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
    const end = p.started_at + p.paused_ms + p.duration_ms;
    // Only an end from the last few seconds rings: one from long ago happened
    // while this computer was asleep and is caught up quietly.
    const endedNaturally = p.status === 'running' && p.started_at !== null && !p.open_ended &&
        end <= next.server_time + 1500 && end >= next.server_time - 15000;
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
    // Flowtime focus counts up.
    const countUp = !!s.open_ended;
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

// Kairos Focus Timer — GNOME Shell extension.
//
// The timer itself runs on your Kairos server; this extension mirrors it in
// the top bar and adds the desktop integrations: notifications and sounds,
// the break overlay, Do Not Disturb while focusing, pausing on screen lock or
// when you walk away, starting on activity and global shortcuts.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

import {KairosClient, timing, formatDuration, sessionTotals} from './client.js';
import {KairosIndicator} from './indicator.js';
import {BreakOverlay} from './overlay.js';

const TITLES = {pomodoro: 'Pomodoro', short_break: 'Short break', long_break: 'Long break'};
const SHORTCUTS = {
    'shortcut-toggle': ext => ext.toggle(),
    'shortcut-skip': ext => ext.command({action: 'skip'}),
    'shortcut-stop': ext => ext.command({action: 'stop'}),
};

export default class KairosExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._signals = [];
        this.client = new KairosClient({
            userAgent: `kairos-gnome/${this.metadata['version-name'] ?? '0'}`,
            enginePath: `${this.path}/kairos.wasm`,
        });
        this._idleMonitor = global.backend.get_core_idle_monitor();
        this._idleWatch = 0;
        this._activeWatch = 0;
        this._activeWatchPurpose = null;
        this._pausedByLock = null;
        this._pausedByIdle = null;
        this._lastOverlayBlock = null;
        this._source = null;
        this._notification = null;

        this._indicator = new KairosIndicator(this);
        Main.panel.addToStatusArea(this.uuid, this._indicator);
        this._overlay = new BreakOverlay(this);

        this.client.on('state', (snap, prev, events) => this._onState(snap, prev, events));
        this.client.on('online', () => this._indicator.update());
        this.client.on('queued', () => this._indicator.update());
        this.client.on('unauthorized', () => this._notify('Kairos needs to sign in again', 'Your device token was rejected. Open the preferences to reconnect.', [['Preferences', () => this.openPreferences()]]));
        this.client.on('goal', streak => this._notify('Daily goal reached', streak > 1 ? `${streak} days in a row — keep going!` : 'Great work today!'));

        const connect = (obj, signal, fn) => this._signals.push([obj, obj.connect(signal, fn)]);
        connect(this._settings, 'changed::server-url', () => this._configure());
        connect(this._settings, 'changed::token', () => this._configure());
        connect(this._settings, 'changed::indicator-type', () => this._indicator.update());
        connect(this._settings, 'changed::hide-when-stopped', () => this._indicator.update());
        connect(this._settings, 'changed::dnd-during-focus', () => this._syncDnd());
        connect(this._settings, 'changed::idle-pause-minutes', () => this._syncIdle());
        connect(this._settings, 'changed::start-on-activity', () => this._syncIdle());
        connect(Main.sessionMode, 'updated', () => this._onSessionModeChanged());
        connect(Gio.NetworkMonitor.get_default(), 'network-changed', (_m, available) => {
            if (available)
                this.client.reconnect();
        });

        for (const [key, fn] of Object.entries(SHORTCUTS)) {
            Main.wm.addKeybinding(key, this._settings, Meta.KeyBindingFlags.IGNORE_AUTOREPEAT,
                Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW | Shell.ActionMode.POPUP, () => fn(this));
        }

        // Recover from a crash while banners were turned off by us.
        if (this._settings.get_boolean('dnd-restore'))
            this._setBanners(true);

        this._locked = Main.sessionMode.isLocked;
        this._configure();
        this._onSessionModeChanged();
    }

    disable() {
        for (const key of Object.keys(SHORTCUTS))
            Main.wm.removeKeybinding(key);
        for (const [obj, id] of this._signals)
            obj.disconnect(id);
        this._signals = [];
        this._removeIdleWatches();
        if (this._settings.get_boolean('dnd-restore'))
            this._setBanners(true);
        this._overlay.destroy();
        this._overlay = null;
        this._indicator.destroy();
        this._indicator = null;
        this.client.destroy();
        this.client = null;
        this._source?.destroy();
        this._source = null;
        this._settings = null;
    }

    _configure() {
        this.client.configure(this._settings.get_string('server-url'), this._settings.get_string('token'));
        this._indicator.update();
    }

    icon(name) {
        return Gio.icon_new_for_string(`${this.path}/icons/${name}.svg`);
    }

    // --- actions -----------------------------------------------------------

    async command(cmd) {
        if (!this.client.configured) {
            this.openPreferences();
            return null;
        }
        try {
            // Works offline too: shown now, synced when the server is reachable.
            return await this.client.command(cmd);
        } catch (e) {
            this._notify('Kairos refused that', e.message);
            return null;
        }
    }

    toggle() {
        // The engine knows what Toggle means in each mode (Infinite: work ⇄ break).
        this.command({action: 'toggle'});
    }

    _isInfinite() {
        return this.client.settings?.mode === 'infinite';
    }

    openWebApp(hash = '#/timer') {
        const url = this._settings.get_string('server-url');
        if (!url) {
            this.openPreferences();
            return;
        }
        try {
            Gio.AppInfo.launch_default_for_uri(`${url.replace(/\/+$/, '')}/${hash}`, global.create_app_launch_context(0, -1));
        } catch (e) {
            logError(e, 'kairos: open web app');
        }
    }

    // --- reacting to the timer ---------------------------------------------

    _onState(snap, prev, events) {
        const s = snap.state;
        this._indicator.update();
        this._syncDnd();
        this._syncIdle();

        // Break overlay: open when a break starts; close when it ends.
        // (Infinite-mode breaks are yours to end: no overlay.)
        const breakRunning = s.phase !== 'pomodoro' && s.status === 'running' && !s.open_ended;
        const breakStarted = events.some(e => e.type === 'started' && e.phase !== 'pomodoro');
        if (!breakRunning || this._locked) {
            this._overlay.close();
        } else if (breakStarted && this._settings.get_boolean('screen-overlay') && this._overlay.dismissedBlockId !== s.block_id) {
            this._overlay.open(s.block_id);
        } else if (this._overlay.isOpen) {
            this._overlay.refresh();
        }

        for (const ev of events) {
            if (ev.type === 'finished')
                this._playSound(ev.phase === 'pomodoro' ? 'focus-end-sound' : 'break-end-sound');
        }
        this._notifyEvents(snap, events);

        // Infinite mode: Stop sums up the session.
        const p = prev?.state;
        if (p && p.open_ended && p.status === 'running' && s.status === 'stopped' && this._isInfinite()) {
            const totals = sessionTotals(snap, timing(snap, this.client.now()));
            if (totals.total > 0 && this._settings.get_boolean('notifications')) {
                this._notify('Session finished', `Active ${formatDuration(totals.active)} · Break ${formatDuration(totals.rest)}`,
                    [['Start Again', () => this.command({action: 'start'})]]);
            }
        }
        // Back at work by hand: forget that we started the break for you.
        if (s.phase === 'pomodoro' || s.status !== 'running')
            this._awayBreak = null;

        // A pause we didn't make cancels our auto-resume plans.
        if (s.status !== 'paused' || (this._pausedByIdle && this._pausedByIdle !== s.block_id))
            this._pausedByIdle = null;
        if (s.status !== 'paused' || (this._pausedByLock && this._pausedByLock !== s.block_id))
            this._pausedByLock = null;
    }

    _notifyEvents(snap, events) {
        if (!this._settings.get_boolean('notifications'))
            return;
        const s = snap.state;
        const minutes = formatDuration(s.duration_ms);
        const completed = events.find(e => e.type === 'session_completed');
        const waiting = events.find(e => e.type === 'waiting');
        const autoStarted = events.find(e => e.type === 'started' && e.auto);
        const aboutToEnd = events.find(e => e.type === 'about_to_end');
        if (completed) {
            this._notify('Session complete', `${completed.pomodoros} pomodoros done. Start a new session whenever you're ready.`,
                [['Start Pomodoro', () => this.command({action: 'start'})]]);
        } else if (waiting) {
            if (waiting.next === 'pomodoro') {
                this._notify('Break is over', 'Ready for the next pomodoro?',
                    [['Start Pomodoro', () => this.command({action: 'start'})], ['+5 Minutes of Break', () => this.command({action: 'start', phase: 'short_break'})]], {urgent: true});
            } else {
                this._notify('Pomodoro finished', `Time for a ${minutes} ${TITLES[waiting.next].toLowerCase()}.`,
                    [['Start Break', () => this.command({action: 'start'})], ['Skip Break', () => this.command({action: 'skip'})]], {urgent: true});
            }
        } else if (autoStarted) {
            if (autoStarted.phase === 'pomodoro') {
                this._notify('Back to focus', `${minutes} pomodoro started.`, [['Pause', () => this.command({action: 'pause'})]]);
            } else if (!this._overlay.isOpen) {
                this._notify('Pomodoro finished', `${TITLES[autoStarted.phase]} for ${minutes}. Step away from the screen.`,
                    [['Skip Break', () => this.command({action: 'skip'})], ['Lock Screen', () => Main.screenShield?.lock(true)]]);
            }
        } else if (aboutToEnd) {
            const secs = Math.round(aboutToEnd.remaining_ms / 1000);
            this._notify(`${secs >= 60 ? `${Math.round(secs / 60)} min` : `${secs} s`} left`,
                aboutToEnd.phase === 'pomodoro' ? 'Pomodoro is about to end.' : 'Break is about to end.',
                [['+5 Minutes', () => this.command({action: 'extend', ms: 300000})]], {transient: true});
        }
    }

    _getSource() {
        if (!this._source) {
            this._source = new MessageTray.Source({title: 'Kairos', icon: this.icon('kairos-symbolic')});
            this._source.connect('destroy', () => {
                this._source = null;
            });
            Main.messageTray.add(this._source);
        }
        return this._source;
    }

    _notify(title, body, actions = [], {urgent = false, transient = false} = {}) {
        // Let a Do-Not-Disturb change land before the banner is queued.
        GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            try {
                const source = this._getSource();
                this._notification?.destroy(MessageTray.NotificationDestroyedReason.REPLACED);
                const n = new MessageTray.Notification({
                    source,
                    title,
                    body,
                    urgency: urgent ? MessageTray.Urgency.CRITICAL : MessageTray.Urgency.HIGH,
                    isTransient: transient,
                });
                for (const [label, fn] of actions)
                    n.addAction(label, fn);
                n.connect('destroy', () => {
                    if (this._notification === n)
                        this._notification = null;
                });
                this._notification = n;
                source.addNotification(n);
            } catch (e) {
                logError(e, 'kairos: notification');
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _playSound(key) {
        if (!this._settings.get_boolean('sounds'))
            return;
        const name = this._settings.get_string(key);
        if (!name || name === 'none')
            return;
        const file = Gio.File.new_for_path(`${this.path}/sounds/${name}.wav`);
        if (!file.query_exists(null))
            return;
        try {
            global.display.get_sound_player().play_from_file(file, 'Kairos', null);
        } catch (e) {
            logError(e, 'kairos: sound');
        }
    }

    // --- Do Not Disturb while focusing ---------------------------------------

    _syncDnd() {
        const s = this.client?.snapshot?.state;
        const want = this._settings.get_boolean('dnd-during-focus') && s && s.phase === 'pomodoro' && s.status === 'running';
        const ours = this._settings.get_boolean('dnd-restore');
        if (want && !ours) {
            const notifications = new Gio.Settings({schema_id: 'org.gnome.desktop.notifications'});
            if (notifications.get_boolean('show-banners')) {
                this._settings.set_boolean('dnd-restore', true);
                notifications.set_boolean('show-banners', false);
            }
        } else if (!want && ours) {
            this._setBanners(true);
        }
    }

    _setBanners(on) {
        new Gio.Settings({schema_id: 'org.gnome.desktop.notifications'}).set_boolean('show-banners', on);
        this._settings.set_boolean('dnd-restore', false);
    }

    // --- lock screen ---------------------------------------------------------

    _onSessionModeChanged() {
        const locked = Main.sessionMode.isLocked;
        this._indicator.container.visible = !locked;
        if (locked === this._locked)
            return;
        this._locked = locked;
        this.client.setBackground(locked);
        const s = this.client.snapshot?.state;
        if (locked) {
            this._overlay.close();
            if (s && s.phase === 'pomodoro' && s.status === 'running' && this._settings.get_boolean('pause-on-lock')) {
                // Infinite mode: a locked screen is break time.
                if (this._isInfinite() && s.open_ended)
                    this._awayBreak = 'lock';
                else
                    this._pausedByLock = s.block_id;
                this.command({action: 'pause'});
            }
        } else if (s && this._awayBreak === 'lock' && isInfiniteBreak(s)) {
            this._awayBreak = null;
            this.command({action: 'resume'});
        } else if (s && this._pausedByLock === s.block_id && s.status === 'paused') {
            this._pausedByLock = null;
            this.command({action: 'resume'});
        }
    }

    // --- idle: pause when you walk away, start when you come back ------------

    _syncIdle() {
        const s = this.client?.snapshot?.state;
        const idleMinutes = this._settings.get_uint('idle-pause-minutes');
        const focusing = s && s.phase === 'pomodoro' && s.status === 'running' && !this._locked;
        if (focusing && idleMinutes > 0) {
            if (!this._idleWatch) {
                const ms = idleMinutes * 60000;
                this._idleWatch = this._idleMonitor.add_idle_watch(ms, () => this._onIdle(ms));
            }
        } else if (this._idleWatch) {
            this._idleMonitor.remove_watch(this._idleWatch);
            this._idleWatch = 0;
        }

        const waitingForFocus = s && s.status === 'waiting' && s.phase === 'pomodoro' && this._settings.get_boolean('start-on-activity');
        const comingBack = s && ((s.status === 'paused' && this._pausedByIdle === s.block_id) || (this._awayBreak === 'idle' && isInfiniteBreak(s)));
        const purpose = comingBack ? 'resume' : waitingForFocus ? 'start' : null;
        if (purpose !== this._activeWatchPurpose) {
            if (this._activeWatch) {
                this._idleMonitor.remove_watch(this._activeWatch);
                this._activeWatch = 0;
            }
            this._activeWatchPurpose = purpose;
            if (purpose) {
                this._activeWatch = this._idleMonitor.add_user_active_watch(() => {
                    this._activeWatch = 0;
                    this._activeWatchPurpose = null;
                    this._onActive(purpose);
                });
            }
        }
    }

    _onIdle(ms) {
        this._idleMonitor.remove_watch(this._idleWatch);
        this._idleWatch = 0;
        const s = this.client.snapshot?.state;
        if (!s || s.phase !== 'pomodoro' || s.status !== 'running')
            return;
        if (this._isInfinite() && s.open_ended)
            this._awayBreak = 'idle'; // the break starts when you left
        else
            this._pausedByIdle = s.block_id;
        // Pause as of when you left: the idle minutes don't count as focus.
        this.command({action: 'pause', at: this.client.now() - ms});
    }

    _onActive(purpose) {
        const s = this.client.snapshot?.state;
        if (!s)
            return;
        if (purpose === 'resume' && this._awayBreak === 'idle' && isInfiniteBreak(s)) {
            this._awayBreak = null;
            const away = s.started_at ? this.client.now() - s.started_at : 0;
            this.command({action: 'resume'});
            this._notify('Welcome back', `Back to work. ${formatDuration(away)} away counted as break.`, [], {transient: true});
        } else if (purpose === 'resume' && s.status === 'paused' && this._pausedByIdle === s.block_id) {
            const away = s.paused_at ? this.client.now() - s.paused_at : 0;
            this._pausedByIdle = null;
            this.command({action: 'resume'});
            this._notify('Welcome back', `Pomodoro resumed. ${formatDuration(away)} away was not counted.`, [], {transient: true});
        } else if (purpose === 'start' && s.status === 'waiting' && s.phase === 'pomodoro') {
            this.command({action: 'start'});
        }
    }

    _removeIdleWatches() {
        if (this._idleWatch)
            this._idleMonitor.remove_watch(this._idleWatch);
        if (this._activeWatch)
            this._idleMonitor.remove_watch(this._activeWatch);
        this._idleWatch = 0;
        this._activeWatch = 0;
        this._activeWatchPurpose = null;
    }
}

// Re-exported for the preferences window and tests.
export {timing};

function isInfiniteBreak(s) {
    return !!s.open_ended && s.phase !== 'pomodoro' && s.status === 'running';
}

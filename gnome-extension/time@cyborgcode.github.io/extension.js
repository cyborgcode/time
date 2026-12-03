// time Focus Timer — GNOME Shell extension.
//
// The timer itself runs on your time server; this extension mirrors it in
// the top bar and adds the desktop integrations: notifications and sounds,
// the break overlay, Do Not Disturb while focusing, pausing on screen lock,
// when the laptop sleeps or when you walk away, starting on activity and
// global shortcuts.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import * as LoginManager from 'resource:///org/gnome/shell/misc/loginManager.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

import {TimeClient, timing, formatDuration} from './client.js';
import {Lid, LID_MAX_MS} from './lid.js';
import {TimeIndicator} from './indicator.js';
import {BreakOverlay} from './overlay.js';

// No keyboard or mouse for this long: nobody is at the computer.
const AWAY_MS = 2 * 60 * 1000;
const TITLES = {pomodoro: 'Pomodoro', short_break: 'Short break', long_break: 'Long break'};
const SHORTCUTS = {
    'shortcut-toggle': ext => ext.toggle(),
    'shortcut-skip': ext => ext.command({action: 'skip'}),
    'shortcut-stop': ext => ext.command({action: 'stop'}),
};

export default class TimeExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._adoptOldSettings();
        this._signals = [];
        this.client = new TimeClient({
            userAgent: `time-gnome/${this.metadata['version-name'] ?? '0'}`,
            enginePath: `${this.path}/time.wasm`,
        });
        this._idleMonitor = global.backend.get_core_idle_monitor();
        this._idleWatch = 0;
        this._activeWatch = 0;
        this._activeWatchPurpose = null;
        this._awayWatch = 0;
        this._backWatch = 0;
        this._pausedByLock = null;
        this._pausedBySleep = null;
        this._pausedByIdle = null;
        this._pendingPause = null; // a lock / sleep pause on its way to the server
        this._ourPauseAt = 0; // when that pause was made
        this._loginManager = LoginManager.getLoginManager();
        this._sleepInhibitor = null;
        this._sleepInhibitWanted = false;
        this._sleepInhibitCancel = null;
        this._sleeping = false;
        this._lidPause = false; // paused for the lid; not asleep yet
        this._lidCheck = 0;
        this._lid = new Lid(closed => (closed ? this._onLidClosed() : this._onLidOpened()));
        this._lastOverlayBlock = null;
        this._source = null;
        this._notification = null;

        this._indicator = new TimeIndicator(this);
        Main.panel.addToStatusArea(this.uuid, this._indicator);
        this._overlay = new BreakOverlay(this);

        this.client.on('state', (snap, prev, events) => this._onState(snap, prev, events));
        this.client.on('online', () => this._indicator.update());
        this.client.on('queued', () => this._indicator.update());
        this.client.on('unauthorized', () => this._notify('time needs to sign in again', 'Your device token was rejected. Open the preferences to reconnect.', [['Preferences', () => this.openPreferences()]]));
        this.client.on('goal', streak => this._notify('Daily goal reached', streak > 1 ? `${streak} days in a row — keep going!` : 'Great work today!'));

        const connect = (obj, signal, fn) => this._signals.push([obj, obj.connect(signal, fn)]);
        connect(this._settings, 'changed::server-url', () => this._configure());
        connect(this._settings, 'changed::token', () => this._configure());
        connect(this._settings, 'changed::indicator-type', () => this._indicator.update());
        connect(this._settings, 'changed::hide-when-stopped', () => this._indicator.update());
        connect(this._settings, 'changed::dnd-during-focus', () => this._syncDnd());
        connect(this._settings, 'changed::idle-pause-minutes', () => this._syncIdle());
        connect(this._settings, 'changed::start-on-activity', () => this._syncIdle());
        connect(this._settings, 'changed::pause-on-sleep', () => this._syncSleepInhibitor());
        connect(this._settings, 'changed::pause-on-lock', () => this._syncSleepInhibitor());
        connect(Main.sessionMode, 'updated', () => this._onSessionModeChanged());
        connect(this._loginManager, 'prepare-for-sleep', (_lm, aboutToSleep) => this._onPrepareForSleep(aboutToSleep));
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
        this._watchPresence();
    }

    // Two minutes without keyboard or mouse: check the other devices less
    // often. Back at the computer: catch up with them right away.
    _watchPresence() {
        this._awayWatch = this._idleMonitor.add_idle_watch(AWAY_MS, () => {
            this.client.setAway(true);
            if (!this._backWatch) {
                this._backWatch = this._idleMonitor.add_user_active_watch(() => {
                    this._backWatch = 0;
                    this.client?.setAway(false);
                });
            }
        });
    }

    disable() {
        for (const key of Object.keys(SHORTCUTS))
            Main.wm.removeKeybinding(key);
        for (const [obj, id] of this._signals)
            obj.disconnect(id);
        this._signals = [];
        this._removeIdleWatches();
        this._sleepInhibitWanted = false;
        this._sleepInhibitCancel?.cancel();
        this._releaseSleepInhibitor();
        this._lid.destroy();
        this._lid = null;
        this._clearLidCheck();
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
            this._notify('time refused that', e.message);
            return null;
        }
    }

    // The extension used to be called Kairos: bring its settings (server,
    // token, shortcuts…) over once. Applying them reconnects by itself.
    _adoptOldSettings() {
        if (this._settings.get_string('server-url'))
            return;
        const oldPath = '/org/gnome/shell/extensions/kairos/';
        try {
            const dump = Gio.Subprocess.new(['dconf', 'dump', oldPath], Gio.SubprocessFlags.STDOUT_PIPE);
            dump.communicate_utf8_async(null, null, (proc, res) => {
                try {
                    const [, out] = proc.communicate_utf8_finish(res);
                    if (!out?.trim())
                        return;
                    const load = Gio.Subprocess.new(['dconf', 'load', '/org/gnome/shell/extensions/time/'], Gio.SubprocessFlags.STDIN_PIPE);
                    load.communicate_utf8_async(out, null, () => {
                        Gio.Subprocess.new(['dconf', 'reset', '-f', oldPath], Gio.SubprocessFlags.NONE);
                    });
                } catch (e) {
                    logError(e, 'time: adopting old settings');
                }
            });
        } catch (e) {
            // No dconf tool: nothing to adopt.
        }
    }

    toggle() {
        // What the button shows, not a toggle: a computer that hasn't caught
        // up yet can't pause a timer it shows as stopped.
        const status = this.client.snapshot?.state.status;
        this.command({action: status === 'running' ? 'pause' : status === 'paused' ? 'resume' : 'start'});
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
            logError(e, 'time: open web app');
        }
    }

    // --- reacting to the timer ---------------------------------------------

    _onState(snap, prev, events) {
        const s = snap.state;
        this._indicator.update();
        this._syncDnd();
        this._syncIdle();
        this._syncSleepInhibitor();

        // Break overlay: open when a break starts; close when it ends.
        const breakRunning = s.phase !== 'pomodoro' && s.status === 'running';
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

        // A pause we didn't make cancels our auto-resume plans.
        if (s.status !== 'paused' || (this._pausedByIdle && this._pausedByIdle !== s.block_id))
            this._pausedByIdle = null;
        if (s.status !== 'paused' || (this._pausedByLock && this._pausedByLock !== s.block_id))
            this._pausedByLock = null;
        if (s.status !== 'paused' || (this._pausedBySleep && this._pausedBySleep !== s.block_id))
            this._pausedBySleep = null;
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
            this._source = new MessageTray.Source({title: 'time', icon: this.icon('time-symbolic')});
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
                logError(e, 'time: notification');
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
            global.display.get_sound_player().play_from_file(file, 'time', null);
        } catch (e) {
            logError(e, 'time: sound');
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
                this._pausedByLock = s.block_id;
                this._ourPauseAt = this.client.now();
                this._pendingPause = this.command({action: 'pause'});
            }
        } else if (!this._sleeping) {
            this._resumeOurPause();
        }
    }

    // --- sleep (lid closed) ----------------------------------------------------

    // While a pomodoro runs, hold a "delay" lock on sleep (as the lock screen
    // does): closing the lid then waits a moment, so the pause reaches the
    // server and every device shows it, instead of the timer running on.
    async _syncSleepInhibitor() {
        const s = this.client?.snapshot?.state;
        const focusing = !!s && s.phase === 'pomodoro' && s.status === 'running' && !this._sleeping;
        // With the lid closed, letting go is up to _onLidClosed (once the
        // pause is on the server) or the lid's own time limit.
        if (this._lid && !this._lid.closed)
            this._lid.hold(focusing && this._settings.get_boolean('pause-on-sleep'));
        const want = focusing &&
            (this._settings.get_boolean('pause-on-sleep') || this._settings.get_boolean('pause-on-lock'));
        if (want === this._sleepInhibitWanted)
            return;
        this._sleepInhibitWanted = want;
        this._sleepInhibitCancel?.cancel();
        this._sleepInhibitCancel = null;
        if (!want) {
            this._releaseSleepInhibitor();
            return;
        }
        const cancellable = new Gio.Cancellable();
        this._sleepInhibitCancel = cancellable;
        try {
            const inhibitor = await this._loginManager.inhibit('Pausing the pomodoro before sleeping', cancellable);
            if (cancellable.is_cancelled() || this._sleepInhibitor)
                inhibitor?.close(null);
            else
                this._sleepInhibitor = inhibitor;
        } catch (e) {
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                console.warn(`time: can't delay sleep: ${e.message}`);
        }
    }

    _releaseSleepInhibitor() {
        this._sleepInhibitor?.close(null);
        this._sleepInhibitor = null;
    }

    async _onPrepareForSleep(aboutToSleep) {
        if (!aboutToSleep) {
            // Awake again: catch up with the other devices, then resume (now,
            // or once the screen is unlocked).
            this._sleeping = false;
            this.client.wake();
            if (!this._locked)
                this._resumeOurPause();
            this._syncSleepInhibitor();
            return;
        }
        this._sleeping = true;
        this._lidPause = false; // it did go to sleep
        this._clearLidCheck();
        this._lid?.release();
        const s = this.client.snapshot?.state;
        if (s && s.phase === 'pomodoro' && s.status === 'running' && this._settings.get_boolean('pause-on-sleep')) {
            this._pausedBySleep = s.block_id;
            this._ourPauseAt = this.client.now();
            this._pendingPause = this.command({action: 'pause'});
        }
        // Let the pause (ours or the lock screen's) reach the server, at most a
        // few seconds, then let the laptop sleep. If it couldn't be sent, it
        // is replayed on wake, dated to the moment the lid closed.
        if (this._pendingPause) {
            await Promise.race([
                this._pendingPause.catch(() => null),
                new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_DEFAULT, 3000, () => {
                    resolve();
                    return GLib.SOURCE_REMOVE;
                })),
            ]);
        }
        this._pendingPause = null;
        this._sleepInhibitWanted = false;
        this._sleepInhibitCancel?.cancel();
        this._releaseSleepInhibitor();
    }

    // --- lid --------------------------------------------------------------

    // The lid closed while we hold it (a pomodoro is running): pause, wait
    // until the pause is on the server, then let the laptop sleep.
    async _onLidClosed() {
        if (!this._lid?.held)
            return;
        try {
            const s = this.client.snapshot?.state;
            if (s && s.phase === 'pomodoro' && s.status === 'running' && this._settings.get_boolean('pause-on-sleep') &&
                await this._lid.willSleep()) {
                this._pausedBySleep = s.block_id;
                this._ourPauseAt = this.client.now();
                this._lidPause = true;
                this.command({action: 'pause'});
                // If it can't get through (offline), it's sent on wake, dated
                // to the moment the lid closed.
                await this.client.delivered(LID_MAX_MS - 1000);
            }
        } finally {
            this._lid?.release();
        }
        if (!this._lidPause)
            return;
        // Still awake a few seconds later (an external monitor, the lid set
        // to do nothing…): carry on with the pomodoro.
        this._clearLidCheck();
        this._lidCheck = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 6000, () => {
            this._lidCheck = 0;
            if (this._lidPause && !this._sleeping) {
                this._lidPause = false;
                this._resumeOurPause();
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _onLidOpened() {
        if (this._lidPause && !this._sleeping) {
            // Opened again before it went to sleep.
            this._lidPause = false;
            this._clearLidCheck();
            this._resumeOurPause();
        }
        this._syncSleepInhibitor();
    }

    _clearLidCheck() {
        if (this._lidCheck)
            GLib.source_remove(this._lidCheck);
        this._lidCheck = 0;
    }

    /**
     * Resume a pomodoro we paused for the lock screen or sleep, once we know
     * the latest state: unless another device changed it meanwhile, or you
     * were away longer than a session lasts (then it stays paused for you).
     */
    async _resumeOurPause() {
        const ours = this._pausedByLock ?? this._pausedBySleep;
        if (!ours)
            return;
        this.client.wake();
        await this.client.synced();
        const s = this.client?.snapshot?.state;
        if (!s || this._locked || this._sleeping)
            return;
        // Still our pause: same block, and not paused again later elsewhere
        // (resumed and re-paused on the phone while the laptop slept).
        const mine = s.status === 'paused' && (this._pausedByLock === s.block_id || this._pausedBySleep === s.block_id) &&
            !(s.paused_at > this._ourPauseAt + 2000);
        this._pausedByLock = null;
        this._pausedBySleep = null;
        if (!mine)
            return;
        const away = s.paused_at ? this.client.now() - s.paused_at : 0;
        const limit = (this.client.settings?.expiry_secs ?? 3600) * 1000;
        if (away > limit) {
            this._notify('Pomodoro still paused', `You were away for ${formatDuration(away)}.`,
                [['Resume', () => this.command({action: 'resume'})], ['Stop', () => this.command({action: 'stop'})]]);
            return;
        }
        this.command({action: 'resume'});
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
        const comingBack = s && s.status === 'paused' && this._pausedByIdle === s.block_id;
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
        this._pausedByIdle = s.block_id;
        // Pause as of when you left: the idle minutes don't count as focus.
        this.command({action: 'pause', at: this.client.now() - ms});
    }

    _onActive(purpose) {
        const s = this.client.snapshot?.state;
        if (!s)
            return;
        if (purpose === 'resume' && s.status === 'paused' && this._pausedByIdle === s.block_id) {
            const away = s.paused_at ? this.client.now() - s.paused_at : 0;
            this._pausedByIdle = null;
            this.command({action: 'resume'});
            this._notify('Welcome back', `Pomodoro resumed. ${formatDuration(away)} away was not counted.`, [], {transient: true});
        } else if (purpose === 'start' && s.status === 'waiting' && s.phase === 'pomodoro') {
            this.command({action: 'start'});
        }
    }

    _removeIdleWatches() {
        for (const id of [this._idleWatch, this._activeWatch, this._awayWatch, this._backWatch]) {
            if (id)
                this._idleMonitor.remove_watch(id);
        }
        this._idleWatch = 0;
        this._activeWatch = 0;
        this._activeWatchPurpose = null;
        this._awayWatch = 0;
        this._backWatch = 0;
    }
}

// Re-exported for the preferences window and tests.
export {timing};

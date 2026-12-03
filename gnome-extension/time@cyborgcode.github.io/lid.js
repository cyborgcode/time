// Closing the lid puts the laptop to sleep at once, and the network is the
// first thing to go: NetworkManager turns Wi-Fi off the moment sleep starts,
// so a pause sent then never reaches the server and the phone keeps counting.
//
// While a pomodoro runs, this holds the lid switch, the same lock GNOME
// takes while an external monitor is plugged in. Closing the lid then waits
// until the pause is on the server (a second or so); letting go of the lock
// puts the laptop to sleep as usual. It is let go of after a few seconds
// whatever happens, so the laptop always sleeps.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const LOGIND = 'org.freedesktop.login1';
const LOGIND_PATH = '/org/freedesktop/login1';
const LOGIND_IFACE = 'org.freedesktop.login1.Manager';
const UPOWER = 'org.freedesktop.UPower';
const UPOWER_PATH = '/org/freedesktop/UPower';
const WHO = 'time';

/** Never hold the lid closed longer than this. */
export const LID_MAX_MS = 5000;

// What logind does when the lid closes that keeps the laptop awake.
const STAYS_AWAKE = ['', 'ignore', 'lock'];

export class Lid {
    /** `onChange(closed)` runs when the lid closes or opens. */
    constructor(onChange) {
        this.closed = false;
        this.present = false;
        this._onChange = onChange;
        this._fd = -1;
        this._want = false;
        this._acquiring = false;
        this._denied = false;
        this._safety = 0;
        this._cancel = new Gio.Cancellable();
        this._upower = null;
        this._upowerSignal = 0;
        this._logind = null;
        this._init().catch(e => {
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                console.warn(`time: lid: ${e.message}`);
        });
    }

    async _init() {
        this._logind = await Gio.DBusProxy.new(Gio.DBus.system,
            Gio.DBusProxyFlags.DO_NOT_LOAD_PROPERTIES | Gio.DBusProxyFlags.DO_NOT_CONNECT_SIGNALS | Gio.DBusProxyFlags.DO_NOT_AUTO_START,
            null, LOGIND, LOGIND_PATH, LOGIND_IFACE, this._cancel);
        this._upower = await Gio.DBusProxy.new(Gio.DBus.system, Gio.DBusProxyFlags.DO_NOT_AUTO_START,
            null, UPOWER, UPOWER_PATH, UPOWER, this._cancel);
        this._upowerSignal = this._upower.connect('g-properties-changed', () => this._readLid());
        this._readLid();
        this.hold(this._want);
    }

    _readLid() {
        this.present = this._upower?.get_cached_property('LidIsPresent')?.get_boolean() ?? false;
        const closed = this.present && (this._upower.get_cached_property('LidIsClosed')?.get_boolean() ?? false);
        if (closed === this.closed)
            return;
        this.closed = closed;
        if (closed) {
            // Whatever happens next, the laptop gets to sleep.
            this._safety = GLib.timeout_add(GLib.PRIORITY_DEFAULT, LID_MAX_MS, () => {
                this._safety = 0;
                this.release();
                return GLib.SOURCE_REMOVE;
            });
        } else if (this._safety) {
            GLib.source_remove(this._safety);
            this._safety = 0;
        }
        this._onChange?.(closed);
    }

    /** True while we hold the lid switch. */
    get held() {
        return this._fd >= 0;
    }

    /** Hold the lid switch (while a pomodoro runs) or not. */
    async hold(want) {
        this._want = want;
        if (!want || this.closed || !this.present || this._denied || !this._logind) {
            if (!want || this.closed)
                this.release();
            return;
        }
        if (this.held || this._acquiring)
            return;
        this._acquiring = true;
        try {
            const [, fdList] = await this._logind.call_with_unix_fd_list('Inhibit',
                new GLib.Variant('(ssss)', ['handle-lid-switch', WHO, 'Pausing the pomodoro before the laptop sleeps', 'block']),
                Gio.DBusCallFlags.NONE, 2000, null, this._cancel);
            const [fd] = fdList.steal_fds();
            if (this._want && !this.closed && !this.held)
                this._fd = fd;
            else
                GLib.close(fd);
        } catch (e) {
            if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                return;
            // Not allowed (or no logind): sleep goes the usual way instead.
            this._denied = true;
            console.warn(`time: can't hold the lid switch: ${e.message}`);
        } finally {
            this._acquiring = false;
        }
    }

    /** Let go of the lid switch: with the lid closed, the laptop goes to sleep. */
    release() {
        if (this._fd < 0)
            return;
        try {
            GLib.close(this._fd);
        } catch (e) {
            console.warn(`time: lid: ${e.message}`);
        }
        this._fd = -1;
    }

    /**
     * Will the laptop sleep once we let go of the closed lid? Not when it is
     * docked or another program holds the lid (an external monitor), or when
     * the lid is set to do nothing. If logind can't say, assume it will.
     */
    async willSleep() {
        try {
            const call = (iface, method, args, type) => Gio.DBus.system.call(LOGIND, LOGIND_PATH, iface, method,
                args, new GLib.VariantType(type), Gio.DBusCallFlags.NONE, 1000, this._cancel);
            const [props] = (await call('org.freedesktop.DBus.Properties', 'GetAll',
                new GLib.Variant('(s)', [LOGIND_IFACE]), '(a{sv})')).recursiveUnpack();
            const [inhibitors] = (await call(LOGIND_IFACE, 'ListInhibitors', null, '(a(ssssuu))')).deepUnpack();
            const otherHolds = inhibitors.some(([what, who, , mode]) =>
                mode === 'block' && who !== WHO && what.split(':').includes('handle-lid-switch'));
            if (otherHolds)
                return false;
            let action = props.HandleLidSwitch;
            if (props.Docked)
                action = props.HandleLidSwitchDocked;
            else if (props.OnExternalPower && props.HandleLidSwitchExternalPower)
                action = props.HandleLidSwitchExternalPower;
            return !STAYS_AWAKE.includes(action ?? '');
        } catch (e) {
            console.warn(`time: lid: ${e.message}`);
            return true;
        }
    }

    destroy() {
        this._onChange = null;
        this._want = false;
        this._cancel.cancel();
        if (this._safety)
            GLib.source_remove(this._safety);
        this._safety = 0;
        if (this._upowerSignal)
            this._upower.disconnect(this._upowerSignal);
        this._upowerSignal = 0;
        this.release();
    }
}

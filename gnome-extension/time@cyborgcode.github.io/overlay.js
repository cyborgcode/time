// Full-screen break overlay: blurred desktop, big countdown, lock + close.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import St from 'gi://St';
import Clutter from 'gi://Clutter';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {timing, formatClock} from './client.js';

const MESSAGES = {
    short_break: "It's time to take a break",
    long_break: "It's time for a long break",
};

export class BreakOverlay {
    constructor(ext) {
        this._ext = ext;
        this._settings = ext.getSettings();
        this._actor = null;
        this._grab = null;
        this._tickId = 0;
        this._inhibitCookie = null;
        this.blockId = null;
    }

    get isOpen() {
        return this._actor !== null;
    }

    open(blockId) {
        if (this._actor) {
            this.blockId = blockId;
            this._update();
            return;
        }
        this.blockId = blockId;
        const actor = new St.Widget({
            name: 'timeOverlay',
            style_class: 'time-overlay',
            reactive: true,
            can_focus: true,
            opacity: 0,
            x: 0,
            y: 0,
            width: global.stage.width,
            height: global.stage.height,
        });
        if (this._settings.get_boolean('blur-effect')) {
            try {
                actor.add_effect_with_name('blur', new Shell.BlurEffect({
                    mode: Shell.BlurMode.BACKGROUND,
                    brightness: 0.55,
                    radius: 80,
                }));
                actor.add_style_class_name('blurred');
            } catch (e) {
                logError(e, 'time: blur unavailable');
            }
        }

        // Content is centred on the primary monitor.
        const monitor = Main.layoutManager.primaryMonitor;
        const content = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            x: monitor.x,
            y: monitor.y,
            width: monitor.width,
            height: monitor.height,
        });
        // In a BinLayout a child's alignment only counts if it may expand:
        // without x/y_expand both groups were centred, so the lock and close
        // buttons landed on top of the countdown.
        const center = new St.BoxLayout({
            vertical: true,
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'time-overlay-center',
        });
        this._time = new St.Label({style_class: 'time-overlay-time', x_align: Clutter.ActorAlign.CENTER});
        this._message = new St.Label({style_class: 'time-overlay-message', x_align: Clutter.ActorAlign.CENTER});
        center.add_child(this._time);
        center.add_child(this._message);

        const actions = new St.BoxLayout({
            style_class: 'time-overlay-actions',
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.START,
        });
        if (Main.screenShield) {
            actions.add_child(this._button('changes-prevent-symbolic', 'Lock Screen', () => {
                this.close();
                Main.screenShield.lock(true);
            }));
        }
        actions.add_child(this._button('window-close-symbolic', 'Close', () => this.dismiss()));

        content.add_child(center);
        content.add_child(actions);
        actor.add_child(content);

        actor.connect('key-press-event', (_a, event) => {
            if (event.get_key_symbol() === Clutter.KEY_Escape)
                this.dismiss();
            return Clutter.EVENT_STOP;
        });
        // Gesture: drag upwards (or scroll up) to dismiss.
        actor.connect('button-press-event', (_a, event) => {
            [, this._pressY] = event.get_coords();
            return Clutter.EVENT_STOP;
        });
        actor.connect('button-release-event', (_a, event) => {
            const [, y] = event.get_coords();
            if (this._pressY !== undefined && this._pressY - y > 150)
                this.dismiss();
            this._pressY = undefined;
            return Clutter.EVENT_STOP;
        });
        actor.connect('scroll-event', (_a, event) => {
            if (event.get_scroll_direction() === Clutter.ScrollDirection.UP)
                this.dismiss();
            return Clutter.EVENT_STOP;
        });

        // As Shell chrome, the overlay is part of the input region, so its
        // buttons get clicks even when the modal grab below couldn't take the
        // pointer (X11, another app holding the input when the break starts).
        Main.layoutManager.addTopChrome(actor);
        this._actor = actor;
        this._takeInput();
        actor.ease({opacity: 255, duration: 600, mode: Clutter.AnimationMode.EASE_OUT_QUAD});
        this._inhibitScreensaver();
        this._update();
    }

    // Take keyboard and pointer like a system dialog. A grab that didn't get
    // the pointer is given back and tried again shortly, as GNOME's own
    // dialogs do, instead of leaving a half-modal overlay on screen.
    // GNOME 50 has no get_seat_state(): its grabs always hold.
    _takeInput() {
        if (!this._actor || this._grab)
            return;
        const grab = Main.pushModal(this._actor, {actionMode: Shell.ActionMode.SYSTEM_MODAL});
        if (!grab.get_seat_state || grab.get_seat_state() & Clutter.GrabState.POINTER) {
            this._grab = grab;
            this._actor.grab_key_focus();
            return;
        }
        Main.popModal(grab);
        this._grabRetryId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 500, () => {
            this._grabRetryId = 0;
            this._takeInput();
            return GLib.SOURCE_REMOVE;
        });
    }

    _button(iconName, label, callback) {
        const button = new St.Button({
            style_class: 'time-overlay-button',
            can_focus: true,
            accessible_name: label,
            child: new St.Icon({icon_name: iconName, style_class: 'time-overlay-icon'}),
        });
        button.connect('clicked', () => callback());
        return button;
    }

    _update() {
        if (!this._actor)
            return;
        const snap = this._ext.client.snapshot;
        if (!snap) {
            this.close();
            return;
        }
        const s = snap.state;
        const t = timing(snap, this._ext.client.now());
        this._time.text = formatClock(t.remaining);
        this._message.text = s.status === 'paused' ? 'Break paused' : MESSAGES[s.phase] ?? '';
        if (this._tickId)
            GLib.source_remove(this._tickId);
        this._tickId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, (t.remaining % 1000 || 1000) + 15, () => {
            this._tickId = 0;
            this._update();
            return GLib.SOURCE_REMOVE;
        });
    }

    refresh() {
        this._update();
    }

    /** Closed by the user: don't reopen for this break. */
    dismiss() {
        this.dismissedBlockId = this.blockId;
        this.close();
    }

    close() {
        if (!this._actor)
            return;
        const actor = this._actor;
        this._actor = null;
        if (this._tickId) {
            GLib.source_remove(this._tickId);
            this._tickId = 0;
        }
        if (this._grabRetryId) {
            GLib.source_remove(this._grabRetryId);
            this._grabRetryId = 0;
        }
        if (this._grab) {
            Main.popModal(this._grab);
            this._grab = null;
        }
        this._uninhibitScreensaver();
        actor.ease({
            opacity: 0,
            duration: 400,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => {
                Main.layoutManager.removeChrome(actor);
                actor.destroy();
            },
        });
    }

    // Keep the screen from blanking while the countdown is shown.
    _inhibitScreensaver() {
        Gio.DBus.session.call(
            'org.gnome.SessionManager', '/org/gnome/SessionManager', 'org.gnome.SessionManager', 'Inhibit',
            new GLib.Variant('(susu)', ['time', 0, 'Break reminder is open', 8]),
            new GLib.VariantType('(u)'), Gio.DBusCallFlags.NONE, -1, null,
            (conn, res) => {
                try {
                    const [cookie] = conn.call_finish(res).deepUnpack();
                    if (this._actor)
                        this._inhibitCookie = cookie;
                    else
                        this._uninhibit(cookie);
                } catch (e) {
                    // Not fatal: no session manager (e.g. nested shell).
                }
            });
    }

    _uninhibitScreensaver() {
        if (this._inhibitCookie !== null) {
            this._uninhibit(this._inhibitCookie);
            this._inhibitCookie = null;
        }
    }

    _uninhibit(cookie) {
        Gio.DBus.session.call(
            'org.gnome.SessionManager', '/org/gnome/SessionManager', 'org.gnome.SessionManager', 'Uninhibit',
            new GLib.Variant('(u)', [cookie]), null, Gio.DBusCallFlags.NONE, -1, null, null);
    }

    destroy() {
        this.close();
    }
}

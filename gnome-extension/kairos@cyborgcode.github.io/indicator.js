// Top-bar indicator: a progress ring + countdown, and a popup laid out like
// Focus Timer's compact view (title, time, progress bar, rewind/play/skip).

import GObject from 'gi://GObject';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import St from 'gi://St';
import Clutter from 'gi://Clutter';

import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {timing, formatClock, formatDuration} from './client.js';

const TITLES = {pomodoro: 'Pomodoro', short_break: 'Short Break', long_break: 'Long Break'};

function rgba(color, alpha = 1) {
    return [color.red / 255, color.green / 255, color.blue / 255, (color.alpha / 255) * alpha];
}

export const KairosIndicator = GObject.registerClass(
class KairosIndicator extends PanelMenu.Button {
    _init(ext) {
        super._init(0.5, 'Kairos Focus Timer', false);
        this._ext = ext;
        this._client = ext.client;
        this._settings = ext.getSettings();
        this._scrollAccum = 0;
        this._tickId = 0;

        const box = new St.BoxLayout({style_class: 'panel-status-menu-box kairos-panel'});
        this._ring = new St.DrawingArea({style_class: 'kairos-panel-ring', y_align: Clutter.ActorAlign.CENTER});
        this._ring.connect('repaint', area => this._paintRing(area));
        this._label = new St.Label({style_class: 'kairos-panel-label', y_align: Clutter.ActorAlign.CENTER, text: ''});
        box.add_child(this._ring);
        box.add_child(this._label);
        this.add_child(box);

        this._buildMenu();
        this.menu.connect('open-state-changed', (_m, open) => {
            if (open)
                this._onMenuOpened();
        });
        this.update();
    }

    // --- popup -------------------------------------------------------------

    _buildMenu() {
        const card = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false, style_class: 'kairos-card-item'});
        const column = new St.BoxLayout({vertical: true, x_expand: true, style_class: 'kairos-card'});

        const head = new St.BoxLayout({style_class: 'kairos-card-head'});
        this._title = new St.Label({style_class: 'kairos-card-title', x_expand: true, y_align: Clutter.ActorAlign.CENTER});
        this._time = new St.Label({style_class: 'kairos-card-time', y_align: Clutter.ActorAlign.CENTER});
        head.add_child(this._title);
        head.add_child(this._time);

        this._subtitle = new St.Label({style_class: 'kairos-card-subtitle', x_expand: true});

        this._bar = new St.DrawingArea({style_class: 'kairos-card-progress', x_expand: true});
        this._bar.connect('repaint', area => this._paintBar(area));

        const controls = new St.BoxLayout({style_class: 'kairos-card-controls', x_align: Clutter.ActorAlign.CENTER});
        this._rewindBtn = this._iconButton(this._ext.icon('kairos-rewind-symbolic'), 'Rewind 1 minute', () => this._ext.command({action: 'rewind', ms: 60000}));
        this._mainBtn = this._iconButton(Gio.ThemedIcon.new('media-playback-start-symbolic'), 'Start', () => this._toggle());
        this._skipBtn = this._iconButton(Gio.ThemedIcon.new('media-skip-forward-symbolic'), 'Skip', () => this._ext.command({action: 'skip'}));
        controls.add_child(this._rewindBtn);
        controls.add_child(this._mainBtn);
        controls.add_child(this._skipBtn);

        column.add_child(head);
        column.add_child(this._subtitle);
        column.add_child(this._bar);
        column.add_child(controls);

        const side = new St.BoxLayout({vertical: true, style_class: 'kairos-card-side', y_align: Clutter.ActorAlign.FILL});
        const expand = this._iconButton(this._ext.icon('kairos-expand-symbolic'), 'Open Kairos', () => {
            this.menu.close();
            this._ext.openWebApp();
        });
        expand.y_expand = true;
        expand.y_align = Clutter.ActorAlign.CENTER;
        side.add_child(expand);

        card.add_child(column);
        card.add_child(side);
        this.menu.addMenuItem(card);

        this._statusItem = new PopupMenu.PopupMenuItem('', {reactive: false, can_focus: false, style_class: 'kairos-status-item'});
        this.menu.addMenuItem(this._statusItem);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        const start = new PopupMenu.PopupSubMenuMenuItem('Start');
        for (const [phase, label] of Object.entries(TITLES))
            start.menu.addAction(label, () => this._ext.command({action: 'start', phase}));
        this.menu.addMenuItem(start);

        this._focusMenu = new PopupMenu.PopupSubMenuMenuItem('Focus On');
        this.menu.addMenuItem(this._focusMenu);

        this._stopItem = this.menu.addAction('Stop', () => this._ext.command({action: 'stop'}));
        this._resetItem = this.menu.addAction('Reset Session', () => this._ext.command({action: 'reset'}));

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this._statsItem = this.menu.addAction('Stats', () => this._ext.openWebApp('#/stats'));
        this.menu.addAction('Preferences', () => this._ext.openPreferences());
    }

    _iconButton(gicon, accessibleName, callback) {
        const button = new St.Button({
            style_class: 'kairos-icon-button',
            can_focus: true,
            accessible_name: accessibleName,
            child: new St.Icon({gicon, style_class: 'kairos-button-icon'}),
        });
        button.connect('clicked', () => callback());
        return button;
    }

    _toggle() {
        const s = this._client.snapshot?.state;
        if (!s)
            return;
        const action = {stopped: 'start', waiting: 'start', running: 'pause', paused: 'resume'}[s.status];
        this._ext.command({action});
    }

    async _onMenuOpened() {
        this.update();
        if (!this._client.configured)
            return;
        try {
            const [summary, subjects, tasks] = await Promise.all([
                this._client.request('GET', '/api/stats/summary'),
                this._client.request('GET', '/api/subjects'),
                this._client.request('GET', '/api/tasks?done_days=0'),
            ]);
            const goal = summary.goal_ms ? ` of ${formatDuration(summary.goal_ms)}` : '';
            const streak = summary.streak.current ? ` · ${summary.streak.current}-day streak` : '';
            this._statsItem.label.text = `Today: ${formatDuration(summary.today_focus_ms)}${goal}${streak}`;
            this._fillFocusMenu(subjects, tasks);
        } catch (e) {
            this._statsItem.label.text = 'Stats';
        }
    }

    _fillFocusMenu(subjects, tasks) {
        const s = this._client.snapshot?.state;
        const menu = this._focusMenu.menu;
        menu.removeAll();
        const add = (label, subjectId, taskId) => {
            const item = menu.addAction(label, () => this._ext.command({action: 'set_focus', subject_id: subjectId, task_id: taskId}));
            if (s && s.subject_id === subjectId && s.task_id === taskId)
                item.setOrnament(PopupMenu.Ornament.CHECK);
            else
                item.setOrnament(PopupMenu.Ornament.NONE);
        };
        add('Nothing in particular', null, null);
        for (const subject of subjects.filter(x => !x.archived))
            add(subject.name, subject.id, null);
        for (const task of tasks.filter(t => !t.done).slice(0, 12))
            add(`  ${task.title}  (${task.pomodoros}/${task.estimate})`, task.subject_id ?? null, task.id);
    }

    // --- updates -------------------------------------------------------------

    update() {
        const snap = this._client.snapshot;
        const configured = this._client.configured;
        const type = this._settings.get_string('indicator-type');
        this._ring.visible = type !== 'text';

        if (!configured || !snap) {
            this._label.text = configured ? '…' : '';
            this._label.visible = configured && type !== 'icon';
            this._title.text = configured ? 'Connecting…' : 'Kairos';
            this._time.text = '';
            this._subtitle.text = configured ? '' : 'Open Preferences → Integrations to connect your server.';
            this._subtitle.visible = true;
            this._statusItem.visible = false;
            this._ring.queue_repaint();
            this._stopTicking();
            return;
        }

        const s = snap.state;
        const t = timing(snap, this._client.now());
        const active = s.status === 'running' || s.status === 'paused';
        const text = formatClock(t.display);
        this._label.text = s.status === 'paused' ? `${text}` : text;
        this._label.visible = type !== 'icon' && !(this._settings.get_boolean('hide-when-stopped') && s.status === 'stopped');
        this._label.opacity = s.status === 'paused' ? 140 : 255;
        if (!this._label.visible && !this._ring.visible)
            this._ring.visible = true;

        this._title.text = s.open_ended && s.phase === 'pomodoro' ? 'Flow' : TITLES[s.phase];
        this._time.text = text;
        const caption = {
            stopped: '',
            running: '',
            paused: 'Paused',
            waiting: s.phase === 'pomodoro' ? 'Break is over' : 'Pomodoro is over',
        }[s.status];
        const pending = this._client.pending ? ` · ${this._client.pending} to sync` : '';
        this._subtitle.text = this._client.online ? caption : `${caption ? `${caption} · ` : ''}Offline${pending}`;
        this._subtitle.visible = this._subtitle.text !== '';

        const icon = s.status === 'running' ? 'media-playback-pause-symbolic' : 'media-playback-start-symbolic';
        this._mainBtn.child.gicon = Gio.ThemedIcon.new(icon);
        this._mainBtn.accessible_name = s.status === 'running' ? 'Pause' : 'Start';
        this._rewindBtn.reactive = s.status === 'running';
        this._rewindBtn.opacity = s.status === 'running' ? 255 : 100;
        this._skipBtn.reactive = s.status !== 'stopped';
        this._skipBtn.opacity = s.status !== 'stopped' ? 255 : 100;
        this._stopItem.visible = active || s.status === 'waiting';
        this._resetItem.visible = !!s.session?.started_at;

        const cycles = snap.cycles;
        const done = Math.min(cycles, Math.floor(s.session.score));
        this._statusItem.label.text = cycles ? `Pomodoro ${Math.min(done + (s.phase === 'pomodoro' && active ? 1 : 0), cycles) || 1} of ${cycles} · ${s.session.pomodoros} done this session` : `${s.session.pomodoros} done this session`;
        this._statusItem.visible = s.status !== 'stopped' || s.session.pomodoros > 0;

        this._progress = s.status === 'stopped' ? 0 : t.progress;
        this._left = s.status === 'stopped' ? 1 : 1 - t.progress;
        this._paused = s.status === 'paused';
        this._ring.queue_repaint();
        this._bar.queue_repaint();

        if (s.status === 'running')
            this._scheduleTick(t);
        else
            this._stopTicking();
    }

    // Wake up exactly when the displayed second changes.
    _scheduleTick(t) {
        this._stopTicking();
        const ms = t.countUp ? 1000 - (t.elapsed % 1000) : (t.remaining % 1000) || 1000;
        this._tickId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms + 15, () => {
            this._tickId = 0;
            this.update();
            return GLib.SOURCE_REMOVE;
        });
    }

    _stopTicking() {
        if (this._tickId) {
            GLib.source_remove(this._tickId);
            this._tickId = 0;
        }
    }

    _paintRing(area) {
        const cr = area.get_context();
        const [w, h] = area.get_surface_size();
        const fg = area.get_theme_node().get_foreground_color();
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const lw = 2 * scale;
        const r = Math.min(w, h) / 2 - lw / 2 - 0.5;
        cr.setLineWidth(lw);
        cr.setSourceRGBA(...rgba(fg, 0.3));
        cr.arc(w / 2, h / 2, r, 0, 2 * Math.PI);
        cr.stroke();
        const left = this._left ?? 1;
        if (this._client.snapshot && left > 0) {
            cr.setSourceRGBA(...rgba(fg));
            cr.arc(w / 2, h / 2, r, -Math.PI / 2, -Math.PI / 2 + 2 * Math.PI * Math.min(1, left));
            cr.stroke();
        }
        if (this._paused) {
            cr.setSourceRGBA(...rgba(fg));
            const bw = 1.6 * scale;
            cr.rectangle(w / 2 - bw * 1.5, h / 2 - r / 2, bw, r);
            cr.rectangle(w / 2 + bw * 0.5, h / 2 - r / 2, bw, r);
            cr.fill();
        }
        cr.$dispose();
    }

    _paintBar(area) {
        const cr = area.get_context();
        const [w, h] = area.get_surface_size();
        const fg = area.get_theme_node().get_foreground_color();
        const radius = h / 2;
        const rounded = (width) => {
            cr.newSubPath();
            cr.arc(radius, radius, radius, Math.PI / 2, 3 * Math.PI / 2);
            cr.arc(Math.max(radius, width - radius), radius, radius, -Math.PI / 2, Math.PI / 2);
            cr.closePath();
        };
        cr.setSourceRGBA(...rgba(fg, 0.15));
        rounded(w);
        cr.fill();
        const p = this._progress ?? 0;
        if (p > 0) {
            cr.setSourceRGBA(...rgba(fg));
            rounded(Math.max(h, w * Math.min(1, p)));
            cr.fill();
        }
        cr.$dispose();
    }

    // --- panel gestures: middle click toggles, scroll extends / shortens -----

    vfunc_event(event) {
        const type = event.type();
        if ((type === Clutter.EventType.BUTTON_PRESS && event.get_button() === Clutter.BUTTON_MIDDLE)) {
            this._toggle();
            return Clutter.EVENT_STOP;
        }
        if (type === Clutter.EventType.SCROLL) {
            const s = this._client.snapshot?.state;
            if (!s || s.open_ended)
                return Clutter.EVENT_PROPAGATE;
            let delta = 0;
            const dir = event.get_scroll_direction();
            if (dir === Clutter.ScrollDirection.UP)
                delta = 1;
            else if (dir === Clutter.ScrollDirection.DOWN)
                delta = -1;
            else if (dir === Clutter.ScrollDirection.SMOOTH) {
                const [, dy] = event.get_scroll_delta();
                this._scrollAccum -= dy;
                if (Math.abs(this._scrollAccum) >= 1) {
                    delta = Math.sign(this._scrollAccum);
                    this._scrollAccum = 0;
                }
            }
            if (delta)
                this._ext.command({action: 'extend', ms: delta * 60000});
            return Clutter.EVENT_STOP;
        }
        return super.vfunc_event(event);
    }

    destroy() {
        this._stopTicking();
        super.destroy();
    }
});

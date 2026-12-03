// Preferences window in the Focus Timer layout: a sidebar of pages
// (Timer, Notifications, Sounds, Appearance, Keyboard Shortcuts,
// Integrations, Automation). Timer settings live on the time server and are
// shared by all devices; everything else is stored locally in GSettings.

import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {TimeClient, formatDuration} from './client.js';

const PAGES = [
    ['timer', 'Timer', 'alarm-symbolic'],
    ['notifications', 'Notifications', 'preferences-system-notifications-symbolic'],
    ['sounds', 'Sounds', 'audio-volume-high-symbolic'],
    ['appearance', 'Appearance', 'applications-graphics-symbolic'],
    ['shortcuts', 'Keyboard Shortcuts', 'input-keyboard-symbolic'],
    ['integrations', 'Integrations', 'application-x-addon-symbolic'],
    ['automation', 'Automation', 'utilities-terminal-symbolic'],
];

const SOUNDS = [['bell', 'Bell'], ['chime', 'Chime'], ['gong', 'Soft Gong'], ['none', 'None']];

export default class TimePreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        this._window = window;
        this._settings = this.getSettings();
        this._client = new TimeClient({userAgent: 'time-gnome-prefs', live: false});
        this._client.configure(this._settings.get_string('server-url'), this._settings.get_string('token'));
        this._client.disconnect(); // REST only in the preferences window
        this._server = null;
        window.connect('close-request', () => {
            this._client.destroy();
            return false;
        });
        window.set_default_size(1050, 750);
        window.set_size_request(360, 300);
        window.set_title('Preferences');

        this._stack = new Gtk.Stack({transition_type: Gtk.StackTransitionType.CROSSFADE});
        this._pages = {};
        for (const [name] of PAGES) {
            const page = new Adw.PreferencesPage();
            this._pages[name] = page;
            this._stack.add_named(page, name);
        }

        const list = new Gtk.ListBox({css_classes: ['navigation-sidebar']});
        for (const [name, title, icon] of PAGES) {
            const box = new Gtk.Box({spacing: 12, margin_top: 10, margin_bottom: 10, margin_start: 6});
            box.append(new Gtk.Image({icon_name: icon}));
            box.append(new Gtk.Label({label: title, xalign: 0}));
            const row = new Gtk.ListBoxRow({child: box});
            row._page = name;
            row._title = title;
            list.append(row);
        }

        const sidebarView = new Adw.ToolbarView();
        sidebarView.add_top_bar(new Adw.HeaderBar({show_end_title_buttons: false}));
        sidebarView.set_content(new Gtk.ScrolledWindow({child: list, hscrollbar_policy: Gtk.PolicyType.NEVER}));

        const contentView = new Adw.ToolbarView();
        contentView.add_top_bar(new Adw.HeaderBar());
        contentView.set_content(this._stack);

        const contentPage = new Adw.NavigationPage({title: 'Timer', child: contentView, tag: 'content'});
        const split = new Adw.NavigationSplitView({
            sidebar: new Adw.NavigationPage({title: 'Preferences', child: sidebarView, tag: 'sidebar'}),
            content: contentPage,
            min_sidebar_width: 250,
            max_sidebar_width: 280,
        });

        list.connect('row-activated', (_l, row) => {
            this._stack.visible_child_name = row._page;
            contentPage.title = row._title;
            split.show_content = true;
        });
        list.select_row(list.get_row_at_index(0));

        const breakpoint = new Adw.Breakpoint({condition: Adw.BreakpointCondition.parse('max-width: 600sp')});
        breakpoint.add_setter(split, 'collapsed', true);
        window.add_breakpoint(breakpoint);
        // GNOME shows an error page unless the window has a preferences
        // page; ours live in the layout above, so it gets an empty one.
        window.add(new Adw.PreferencesPage());
        // Replacing the content drops the window's own toast overlay.
        this._toasts = new Adw.ToastOverlay({child: split});
        window.set_content(this._toasts);

        this._buildLocalPages();
        this._loadServerSettings();
    }

    // --- server-backed settings --------------------------------------------

    async _loadServerSettings() {
        this._fillTimerPage();
        if (!this._client.configured)
            return;
        try {
            this._server = await this._client.request('GET', '/api/settings');
        } catch (e) {
            this._server = null;
            this._serverError = e.message;
        }
        this._fillTimerPage();
        this._fillNotificationsPage();
    }

    _saveServer(patch) {
        if (!this._server)
            return;
        Object.assign(this._server, patch);
        this._pendingPatch = {...(this._pendingPatch ?? {}), ...patch};
        if (this._saveId)
            GLib.source_remove(this._saveId);
        // Debounce slider drags.
        this._saveId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 350, () => {
            this._saveId = 0;
            const body = this._pendingPatch;
            this._pendingPatch = null;
            this._client.request('PUT', '/api/settings', body)
                .then(s => {
                    this._server = s;
                    this._updateSessionSummary();
                })
                .catch(e => this._toast(`Could not save: ${e.message}`));
            return GLib.SOURCE_REMOVE;
        });
        this._updateSessionSummary();
    }

    _toast(text) {
        try {
            this._toasts.add_toast(new Adw.Toast({title: text}));
        } catch {
            log(`time prefs: ${text}`);
        }
    }

    _clear(page) {
        for (const group of page._groups ?? [])
            page.remove(group);
        page._groups = [];
    }

    _group(page, title, description = null) {
        const group = new Adw.PreferencesGroup({title: title ?? '', description: description ?? ''});
        page.add(group);
        (page._groups ??= []).push(group);
        return group;
    }

    _fillTimerPage() {
        const page = this._pages.timer;
        this._clear(page);
        if (!this._server) {
            const group = this._group(page, 'Session');
            const row = new Adw.ActionRow({
                title: this._client.configured ? 'Could not reach your time server' : 'Connect to your time server',
                subtitle: this._serverError ?? 'Timer settings are stored on the server and shared by all your devices.',
            });
            const button = new Gtk.Button({label: 'Integrations', valign: Gtk.Align.CENTER});
            button.connect('clicked', () => this._goTo('integrations'));
            row.add_suffix(button);
            group.add(row);
            this._fillBehavior(page, null);
            return;
        }
        const s = this._server;
        const session = this._group(page, 'Session');
        session.add(this._sliderRow('Pomodoro Duration', s.pomodoro_secs / 60, 1, 90, v => this._saveServer({pomodoro_secs: v * 60})));
        session.add(this._sliderRow('Short Break Duration', s.short_break_secs / 60, 1, 30, v => this._saveServer({short_break_secs: v * 60})));
        session.add(this._sliderRow('Long Break Duration', s.long_break_secs / 60, 1, 60, v => this._saveServer({long_break_secs: v * 60})));
        const cycles = new Adw.SpinRow({
            title: 'Number of Cycles',
            adjustment: new Gtk.Adjustment({lower: 1, upper: 12, step_increment: 1, page_increment: 1, value: Math.max(1, s.cycles)}),
        });
        cycles.connect('notify::value', () => this._saveServer({cycles: Math.round(cycles.value)}));
        session.add(cycles);

        this._summary1 = new Gtk.Label({xalign: 0, use_markup: true, css_classes: ['dim-label'], margin_top: 12});
        this._summary2 = new Gtk.Label({xalign: 0, use_markup: true, css_classes: ['dim-label'], margin_top: 6});
        session.add(this._summary1);
        session.add(this._summary2);
        this._updateSessionSummary();

        this._fillBehavior(page, s);
    }

    _fillBehavior(page, s) {
        const behavior = this._group(page, 'Behavior');
        behavior.add(this._switchRow('Pause By Locking The Screen', null, 'pause-on-lock'));
        if (s) {
            behavior.add(this._serverSwitch('Confirm Starting a Break', !s.auto_start_breaks, v => this._saveServer({auto_start_breaks: !v})));
            behavior.add(this._serverSwitch('Confirm Starting a Pomodoro', !s.auto_start_pomodoros, v => this._saveServer({auto_start_pomodoros: !v})));
        }
    }

    _updateSessionSummary() {
        if (!this._summary1 || !this._server)
            return;
        const s = this._server;
        const cycles = Math.max(1, s.cycles);
        const pom = s.pomodoro_secs / 60;
        const short = s.short_break_secs / 60;
        const long = s.long_break_secs / 60;
        const total = cycles * pom + (cycles - 1) * short + long;
        const breaks = (cycles - 1) * short + long;
        const words = formatDuration(total * 60000).replace(' h', ' hours').replace(' min', ' minutes');
        this._summary1.label = `A single session will take <b>${words}</b>.`;
        this._summary2.label = `<b>${Math.round((breaks / total) * 100)}%</b> of the time will be allocated for breaks.`;
    }

    _sliderRow(title, value, min, max, onChange) {
        const row = new Adw.PreferencesRow({activatable: false});
        const box = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL, margin_top: 12, margin_bottom: 6, margin_start: 12, margin_end: 12});
        const head = new Gtk.Box();
        head.append(new Gtk.Label({label: title, xalign: 0, hexpand: true}));
        const valueLabel = new Gtk.Label({css_classes: ['dim-label']});
        head.append(valueLabel);
        const scale = new Gtk.Scale({
            adjustment: new Gtk.Adjustment({lower: min, upper: max, step_increment: 1, page_increment: 5, value}),
            draw_value: false,
            hexpand: true,
            round_digits: 0,
        });
        const show = () => {
            const v = Math.round(scale.get_value());
            valueLabel.label = `${v} minute${v === 1 ? '' : 's'}`;
        };
        scale.connect('value-changed', () => {
            show();
            onChange(Math.round(scale.get_value()));
        });
        show();
        box.append(head);
        box.append(scale);
        row.set_child(box);
        return row;
    }

    _serverSwitch(title, active, onChange) {
        const row = new Adw.SwitchRow({title, active});
        row.connect('notify::active', () => onChange(row.active));
        return row;
    }

    _switchRow(title, subtitle, key) {
        const row = new Adw.SwitchRow({title, subtitle: subtitle ?? ''});
        this._settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
        return row;
    }

    _comboRow(title, key, options, subtitle = '') {
        const row = new Adw.ComboRow({title, subtitle, model: Gtk.StringList.new(options.map(o => o[1]))});
        const current = options.findIndex(o => o[0] === this._settings.get_string(key));
        row.selected = Math.max(0, current);
        row.connect('notify::selected', () => this._settings.set_string(key, options[row.selected][0]));
        return row;
    }

    _goTo(name) {
        this._stack.visible_child_name = name;
    }

    // --- local pages ---------------------------------------------------------

    _buildLocalPages() {
        this._fillNotificationsPage();

        const sounds = this._pages.sounds;
        const sg = this._group(sounds, null);
        sg.add(this._switchRow('Sounds', 'Play a sound when a pomodoro or break ends', 'sounds'));
        const focus = this._group(sounds, 'Pomodoro Finished');
        focus.add(this._soundRow('focus-end-sound'));
        const brk = this._group(sounds, 'Break Finished');
        brk.add(this._soundRow('break-end-sound'));
        const bg = this._group(sounds, 'Background Sound', 'Brown noise, rain and ticking play in the time web app (Preferences → Sounds).');
        const open = new Adw.ActionRow({title: 'Open time', activatable: true});
        open.add_suffix(new Gtk.Image({icon_name: 'adw-external-link-symbolic'}));
        open.connect('activated', () => this._openWeb('#/preferences/sounds'));
        bg.add(open);

        const appearance = this._pages.appearance;
        const ag = this._group(appearance, 'Top Bar');
        ag.add(this._comboRow('Indicator', 'indicator-type', [['both', 'Icon and Time'], ['text', 'Time'], ['icon', 'Icon']]));
        ag.add(this._switchRow('Show Only the Icon When Stopped', null, 'hide-when-stopped'));
        const og = this._group(appearance, 'Screen Overlay');
        og.add(this._switchRow('Blur Effect', 'Blur the desktop behind the break overlay', 'blur-effect'));

        this._fillShortcutsPage();
        this._fillIntegrationsPage();
        this._fillAutomationPage();
    }

    _fillNotificationsPage() {
        const page = this._pages.notifications;
        this._clear(page);
        const g = this._group(page, null);
        g.add(this._switchRow('Notifications', 'When a pomodoro or break ends', 'notifications'));
        if (this._server) {
            const announce = new Adw.SwitchRow({title: 'Announce Time Running Out', active: this._server.announce_secs > 0});
            announce.connect('notify::active', () => this._saveServer({announce_secs: announce.active ? 60 : 0}));
            g.add(announce);
        }
        g.add(this._switchRow('Hide Non-Critical Notifications While Focusing', 'Turns on Do Not Disturb during pomodoros', 'dnd-during-focus'));
        const o = this._group(page, 'Screen Overlay');
        o.add(this._switchRow('Show Screen Overlay During Breaks', 'Dismiss it with Esc, the close button or an upward swipe', 'screen-overlay'));
    }

    _soundRow(key) {
        const row = this._comboRow('Sound', key, SOUNDS);
        const play = new Gtk.Button({icon_name: 'media-playback-start-symbolic', valign: Gtk.Align.CENTER, css_classes: ['flat'], tooltip_text: 'Play'});
        play.connect('clicked', () => {
            const name = this._settings.get_string(key);
            if (name === 'none')
                return;
            try {
                const media = Gtk.MediaFile.new_for_filename(`${this.path}/sounds/${name}.wav`);
                media.play();
                this._media = media; // keep alive while playing
            } catch (e) {
                logError(e);
            }
        });
        row.add_prefix(play);
        return row;
    }

    _fillShortcutsPage() {
        const page = this._pages.shortcuts;
        const g = this._group(page, 'Global Shortcuts', 'Work anywhere on the desktop.');
        for (const [key, title] of [['shortcut-toggle', 'Start / Pause / Resume'], ['shortcut-skip', 'Skip'], ['shortcut-stop', 'Stop']])
            g.add(this._shortcutRow(title, key));
    }

    _shortcutRow(title, key) {
        const row = new Adw.ActionRow({title, activatable: true});
        const label = new Gtk.ShortcutLabel({disabled_text: 'Disabled', valign: Gtk.Align.CENTER});
        const sync = () => {
            label.accelerator = this._settings.get_strv(key)[0] ?? '';
        };
        sync();
        this._settings.connect(`changed::${key}`, sync);
        row.add_suffix(label);
        row.connect('activated', () => this._captureShortcut(title, key));
        return row;
    }

    _captureShortcut(title, key) {
        const dialog = new Adw.Window({
            modal: true,
            transient_for: this._window,
            default_width: 400,
            default_height: 200,
            title,
        });
        const status = new Adw.StatusPage({
            title: 'Press a Key Combination',
            description: `${title}\nEsc to cancel · Backspace to disable`,
            icon_name: 'input-keyboard-symbolic',
        });
        const view = new Adw.ToolbarView();
        view.add_top_bar(new Adw.HeaderBar({show_title: false}));
        view.set_content(status);
        dialog.set_content(view);
        const controller = new Gtk.EventControllerKey();
        controller.connect('key-pressed', (_c, keyval, _code, state) => {
            const mods = state & Gtk.accelerator_get_default_mod_mask();
            if (keyval === Gdk.KEY_Escape && !mods) {
                dialog.close();
            } else if (keyval === Gdk.KEY_BackSpace && !mods) {
                this._settings.set_strv(key, []);
                dialog.close();
            } else if (Gtk.accelerator_valid(keyval, mods) && mods) {
                this._settings.set_strv(key, [Gtk.accelerator_name(keyval, mods)]);
                dialog.close();
            }
            return Gdk.EVENT_STOP;
        });
        dialog.add_controller(controller);
        dialog.present();
    }

    _fillIntegrationsPage() {
        const page = this._pages.integrations;
        this._clear(page);
        const server = this._group(page, 'time Server', 'The timer runs on your server, so it keeps going when this computer is off.');
        const url = new Adw.EntryRow({title: 'Server Address', text: this._settings.get_string('server-url'), show_apply_button: true});
        url.connect('apply', () => {
            this._settings.set_string('server-url', url.text.trim().replace(/\/+$/, ''));
            this._reconnect();
        });
        server.add(url);
        const token = new Adw.PasswordEntryRow({title: 'Device Token', text: this._settings.get_string('token'), show_apply_button: true});
        token.connect('apply', () => {
            this._settings.set_string('token', token.text.trim());
            this._reconnect();
        });
        server.add(token);

        const status = new Adw.ActionRow({title: 'Status', subtitle: 'Not connected'});
        const signIn = new Gtk.Button({label: 'Sign In…', valign: Gtk.Align.CENTER});
        signIn.connect('clicked', () => this._signInDialog(url));
        status.add_suffix(signIn);
        server.add(status);
        if (this._client.configured) {
            status.subtitle = 'Checking…';
            this._client.request('GET', '/api/me')
                .then(me => {
                    status.subtitle = `Connected as ${me.user.username}`;
                    signIn.label = 'Switch Account…';
                })
                .catch(e => {
                    status.subtitle = `Not connected: ${e.message}`;
                });
        }

        const activity = this._group(page, 'Activity', 'Uses GNOME’s idle detection; works on Wayland and X11.');
        const idle = new Adw.SpinRow({
            title: 'Pause When Idle For',
            subtitle: 'Minutes without keyboard or mouse (0 = never). Time away is not counted.',
            adjustment: new Gtk.Adjustment({lower: 0, upper: 60, step_increment: 1, value: this._settings.get_uint('idle-pause-minutes')}),
        });
        idle.connect('notify::value', () => this._settings.set_uint('idle-pause-minutes', Math.round(idle.value)));
        activity.add(idle);
        activity.add(this._switchRow('Start Pomodoro on Activity', 'After a break, start as soon as you touch the keyboard or mouse', 'start-on-activity'));

        const apps = this._group(page, 'Other Devices');
        const web = new Adw.ActionRow({title: 'Phone and Browser', subtitle: 'Install the time web app on your phone for notifications when the laptop is closed', activatable: true});
        web.add_suffix(new Gtk.Image({icon_name: 'adw-external-link-symbolic'}));
        web.connect('activated', () => this._openWeb('#/timer'));
        apps.add(web);
    }

    _reconnect() {
        this._client.configure(this._settings.get_string('server-url'), this._settings.get_string('token'));
        this._client.disconnect();
        this._fillIntegrationsPage();
        this._loadServerSettings();
    }

    _signInDialog(urlRow) {
        const dialog = new Adw.Window({modal: true, transient_for: this._window, default_width: 420, title: 'Sign In'});
        const view = new Adw.ToolbarView();
        view.add_top_bar(new Adw.HeaderBar());
        const page = new Adw.PreferencesPage();
        const group = new Adw.PreferencesGroup({description: 'Creates a token for this computer. Your password is not stored.'});
        const server = new Adw.EntryRow({title: 'Server Address', text: urlRow.text || 'https://'});
        const user = new Adw.EntryRow({title: 'Username'});
        const pass = new Adw.PasswordEntryRow({title: 'Password'});
        group.add(server);
        group.add(user);
        group.add(pass);
        const button = new Gtk.Button({label: 'Sign In', css_classes: ['suggested-action', 'pill'], halign: Gtk.Align.CENTER, margin_top: 18});
        const error = new Gtk.Label({css_classes: ['error'], wrap: true, margin_top: 12});
        group.add(button);
        group.add(error);
        page.add(group);
        view.set_content(page);
        dialog.set_content(view);
        button.connect('clicked', async () => {
            button.sensitive = false;
            error.label = '';
            try {
                const host = GLib.get_host_name();
                const res = await this._client.login(server.text, user.text.trim(), pass.text, `${host} (GNOME)`);
                this._settings.set_string('server-url', server.text.trim().replace(/\/+$/, ''));
                this._settings.set_string('token', res.token);
                dialog.close();
                this._reconnect();
                this._toast(`Signed in as ${res.user.username}`);
            } catch (e) {
                error.label = e.message;
            }
            button.sensitive = true;
        });
        dialog.present();
    }

    _fillAutomationPage() {
        const page = this._pages.automation;
        const hooks = this._group(page, 'Webhooks', 'time can POST a signed JSON payload to any URL when the timer changes — set your chat status, dim the lights, log sessions to a spreadsheet.');
        const open = new Adw.ActionRow({title: 'Manage Webhooks', subtitle: 'In the time web app', activatable: true});
        open.add_suffix(new Gtk.Image({icon_name: 'adw-external-link-symbolic'}));
        open.connect('activated', () => this._openWeb('#/preferences/automation'));
        hooks.add(open);
        const cli = this._group(page, 'Shell Commands', 'Run local commands on timer events with the time command line:');
        const example = new Gtk.Label({
            label: "time-cli hook --on start,finish \\\n  --exec 'notify-send \"$TIME_EVENT\" \"$TIME_PHASE\"'",
            selectable: true,
            xalign: 0,
            css_classes: ['monospace', 'card'],
            margin_top: 6,
        });
        example.set_margin_start(0);
        cli.add(example);
    }

    _openWeb(hash) {
        const url = this._settings.get_string('server-url');
        if (!url) {
            this._goTo('integrations');
            return;
        }
        Gtk.show_uri(this._window, `${url}/${hash}`, Gdk.CURRENT_TIME);
    }
}

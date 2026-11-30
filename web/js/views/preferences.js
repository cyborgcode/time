// Preferences, laid out like a libadwaita preferences window with a sidebar.

import { api, store, prefs, savePrefs, applyTheme, sound, isIOS, isStandalone } from '../ctx.js';
import { h, clear, icon, iconButton, toast, dialog, confirmDialog, copyText, group, row, switchRow, comboRow, sliderRow, spinRow, fmtDuration } from '../ui.js';
import { ALERTS, AMBIENT } from '../sound.js';

const PAGES = {
  timer: { title: 'Timer', icon: 'timer', render: timerPage },
  notifications: { title: 'Notifications', icon: 'bell', render: notificationsPage },
  sounds: { title: 'Sounds', icon: 'speaker', render: soundsPage },
  appearance: { title: 'Appearance', icon: 'brush', render: appearancePage },
  shortcuts: { title: 'Keyboard Shortcuts', icon: 'keyboard', render: shortcutsPage },
  integrations: { title: 'Integrations', icon: 'puzzle', render: integrationsPage },
  automation: { title: 'Automation', icon: 'terminal', render: automationPage },
  account: { title: 'Account', icon: 'user', render: accountPage },
};

let root = null;
let current = null;

export function renderPreferences(el, page) {
  root = el;
  const wide = matchMedia('(min-width: 761px)').matches;
  current = PAGES[page] ? page : wide ? 'timer' : null;
  draw();
}

export function preferencesMounted() {
  return root && root.isConnected && root.querySelector('.prefs');
}

export async function draw() {
  if (!root) return;
  const s = store.settings || (store.settings = await api.get('/api/settings'));
  const content = h('div', { class: 'page' }, h('p', { class: 'dim center' }, 'Loading…'));
  clear(root,
    h('div', { class: 'prefs', 'data-page': current || null },
      h('aside', { class: 'prefs-sidebar' },
        h('div', { class: 'side-title' }, h('span'), h('span', {}, 'Preferences'), iconButton('close', 'Close', close, 'icon close-btn')),
        h('nav', {}, Object.entries(PAGES).map(([k, p]) =>
          h('a', { href: `#/preferences/${k}`, class: k === current ? 'active' : '' }, icon(p.icon), p.title)))),
      current ? h('section', { class: 'prefs-content' },
        h('header', { class: 'headerbar' },
          h('div', { class: 'start' }, iconButton('back', 'Back', () => { location.hash = '#/preferences'; }, 'icon back-btn')),
          h('div', { class: 'title' }, PAGES[current].title),
          h('div', { class: 'end' }, iconButton('close', 'Close', close))),
        h('div', { class: 'prefs-scroll' }, content)) : null,
    ));
  if (current) {
    try {
      clear(content, await PAGES[current].render(s));
    } catch (e) {
      clear(content, h('p', { class: 'error' }, e.message));
    }
  }
}

function close() {
  location.hash = '#/timer';
}

async function save(patch) {
  try {
    store.settings = await api.put('/api/settings', patch);
    draw();
  } catch (e) {
    toast(e.message);
  }
}

const minutes = (v) => `${v} minute${v === 1 ? '' : 's'}`;

// --- Timer ------------------------------------------------------------------

function timerPage(s) {
  const pom = s.pomodoro_secs / 60;
  const short = s.short_break_secs / 60;
  const long = s.long_break_secs / 60;
  const cycles = Math.max(1, s.cycles);
  const session = cycles * pom + (cycles - 1) * short + long;
  const breaks = (cycles - 1) * short + long;
  const flow = s.mode === 'flowtime';
  const infinite = s.mode === 'infinite';
  const modeHelp = {
    pomodoro: 'Fixed focus blocks followed by breaks.',
    flowtime: 'Focus as long as you flow. The break is proportional to the focus time.',
    infinite: 'Start counts your active time. Pause counts break time until you resume. Stop shows both.',
  };
  return [
    group('Mode', [
      comboRow('Timer', s.mode, { pomodoro: 'Pomodoro', flowtime: 'Flowtime', infinite: 'Infinite' }, (v) => save({ mode: v }), {
        subtitle: modeHelp[s.mode] || modeHelp.pomodoro,
      }),
    ]),
    infinite ? null : flow
      ? group('Flowtime', [
        sliderRow('Break Length', s.flow_break_ratio, { min: 2, max: 10, step: 0.5, format: (v) => `1 minute per ${v} minutes of focus`, onchange: (v) => save({ flow_break_ratio: v }) }),
        sliderRow('Shortest Break', s.flow_min_break_secs / 60, { min: 1, max: 30, format: minutes, onchange: (v) => save({ flow_min_break_secs: v * 60 }) }),
        sliderRow('Longest Break', s.flow_max_break_secs / 60, { min: 5, max: 90, format: minutes, onchange: (v) => save({ flow_max_break_secs: v * 60 }) }),
        sliderRow('Stop Focus After', s.flow_max_focus_secs / 60, { min: 30, max: 300, step: 15, format: (v) => fmtDuration(v * 60000), onchange: (v) => save({ flow_max_focus_secs: v * 60 }) }),
      ])
      : group('Session', [
        sliderRow('Pomodoro Duration', pom, { min: 1, max: 90, format: minutes, onchange: (v) => save({ pomodoro_secs: v * 60 }) }),
        sliderRow('Short Break Duration', short, { min: 1, max: 30, format: minutes, onchange: (v) => save({ short_break_secs: v * 60 }) }),
        sliderRow('Long Break Duration', long, { min: 1, max: 60, format: minutes, onchange: (v) => save({ long_break_secs: v * 60 }) }),
        spinRow('Number of Cycles', cycles, { min: 1, max: 12, onchange: (v) => save({ cycles: v }) }),
      ], {
        footer: [
          h('div', {}, 'A single session will take ', h('b', {}, fmtDuration(session * 60000)), '.'),
          h('div', {}, h('b', {}, `${Math.round((breaks / session) * 100)}%`), ' of the time will be allocated for breaks.'),
        ],
      }),
    infinite ? null : group('Behavior', [
      switchRow('Confirm Starting a Break', !s.auto_start_breaks, (v) => save({ auto_start_breaks: !v })),
      switchRow('Confirm Starting a Pomodoro', !s.auto_start_pomodoros, (v) => save({ auto_start_pomodoros: !v })),
      switchRow('Rate Your Focus After Each Pomodoro', prefs.reflect, (v) => { prefs.reflect = v; savePrefs(); }, { subtitle: 'A quick 1–5 rating and a note, shown in your stats' }),
      comboRow('Reset Session When Idle For', String(s.expiry_secs), { 1800: '30 minutes', 3600: '1 hour', 7200: '2 hours', 14400: '4 hours' }, (v) => save({ expiry_secs: Number(v) })),
    ]),
    group('Goals', [
      comboRow('Daily Focus Goal', String(s.daily_goal_mins), Object.fromEntries([0, 60, 90, 120, 180, 240, 300, 360, 480, 600].map((m) => [m, m ? fmtDuration(m * 60000) : 'None'])), (v) => save({ daily_goal_mins: Number(v) })),
      comboRow('Week Starts On', String(s.week_start), { 1: 'Monday', 0: 'Sunday' }, (v) => save({ week_start: Number(v) })),
      timezoneRow(s.timezone),
    ]),
  ];
}

function timezoneRow(currentTz) {
  let zones = [];
  try { zones = Intl.supportedValuesOf('timeZone'); } catch { zones = []; }
  for (const z of ['UTC', currentTz]) if (!zones.includes(z)) zones.unshift(z);
  const local = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return comboRow('Time Zone', currentTz, Object.fromEntries(zones.map((z) => [z, z.replace(/_/g, ' ')])), (v) => save({ timezone: v }), {
    subtitle: local && local !== currentTz ? h('button', { class: 'link', onclick: (e) => { e.preventDefault(); save({ timezone: local }); } }, `Use this device's (${local})`) : 'Used for daily stats and streaks',
  });
}

// --- Notifications -----------------------------------------------------------

function notificationsPage(s) {
  const announce = s.announce_secs > 0;
  return [
    group('Notifications', [pushRow()], {
      description: 'Kairos keeps time on your server, so it can notify this device even when the app is closed.',
    }),
    group('Reminders', [
      switchRow('Announce Time Running Out', announce, (v) => save({ announce_secs: v ? 60 : 0 })),
      announce ? comboRow('Announce Before', String(s.announce_secs), { 15: '15 seconds', 30: '30 seconds', 60: '1 minute', 120: '2 minutes', 300: '5 minutes' }, (v) => save({ announce_secs: Number(v) })) : null,
    ]),
    group('Screen Overlay', [
      switchRow('Show Screen Overlay During Breaks', prefs.breakScreen, (v) => { prefs.breakScreen = v; savePrefs(); }, { subtitle: 'Reminds you to step away from the screen' }),
      switchRow('Vibrate', prefs.vibrate, (v) => { prefs.vibrate = v; savePrefs(); }, { subtitle: 'On phones, when a block ends' }),
    ]),
  ];
}

function pushRow() {
  const supported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  if (!supported) {
    return row('Push Notifications', null, {
      subtitle: isIOS() && !isStandalone()
        ? 'On iPhone: tap Share → “Add to Home Screen”, open Kairos from there, then enable notifications.'
        : 'Not supported by this browser.',
    });
  }
  const sw = h('input', { type: 'checkbox', class: 'switch', 'aria-label': 'Push notifications' });
  const test = h('button', { hidden: true, onclick: async (e) => { e.preventDefault(); await api.post('/api/push/test'); toast('Sent — check your notifications'); } }, 'Test');
  const sub = h('span', {}, 'Notify this device when a pomodoro or break ends');
  const refresh = async () => {
    const reg = await navigator.serviceWorker.ready;
    const subscription = await reg.pushManager.getSubscription();
    sw.checked = !!subscription && Notification.permission === 'granted';
    test.hidden = !sw.checked;
    if (Notification.permission === 'denied') sub.textContent = 'Blocked in the browser settings';
  };
  sw.addEventListener('change', async () => {
    sw.disabled = true;
    try {
      if (sw.checked) await enablePush();
      else await disablePush();
    } catch (e) {
      toast(e.message);
    }
    sw.disabled = false;
    refresh();
  });
  refresh();
  return row('Push Notifications', [test, sw], { subtitle: sub });
}

function urlBase64ToUint8Array(base64) {
  const padding = '='.repeat((4 - (base64.length % 4)) % 4);
  const raw = atob((base64 + padding).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from([...raw].map((c) => c.charCodeAt(0)));
}

export async function enablePush() {
  if ((await Notification.requestPermission()) !== 'granted') throw new Error('Notifications were not allowed');
  const reg = await navigator.serviceWorker.ready;
  const sub = (await reg.pushManager.getSubscription())
    || (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(store.config.vapid_public_key) }));
  await api.post('/api/push/subscribe', { subscription: sub.toJSON() });
}

export async function disablePush() {
  const reg = await navigator.serviceWorker.ready;
  const sub = await reg.pushManager.getSubscription();
  if (sub) {
    await api.post('/api/push/unsubscribe', { endpoint: sub.endpoint }).catch(() => {});
    await sub.unsubscribe();
  }
}

// --- Sounds -------------------------------------------------------------------

const percent = (v) => `${Math.round(v * 100)}%`;

function soundsPage() {
  const ambientChange = () => document.dispatchEvent(new Event('kairos:ambient'));
  const preview = (kind, vol, loud) => h('button', { class: 'flat', title: 'Play', 'aria-label': 'Play', onclick: (e) => { e.preventDefault(); sound.unlock(); sound.play(kind(), vol(), { loud }); } }, icon('play'));
  return [
    group(null, [switchRow('Sounds', prefs.sounds, (v) => { prefs.sounds = v; savePrefs(); draw(); }, { subtitle: 'Sound settings apply to this device only' })]),
    prefs.sounds ? [
      group('Pomodoro Finished', [
        row('Sound', [preview(() => prefs.alertFocusEnd, () => prefs.focusVolume, false),
          h('select', { class: 'dropdown', onchange: (e) => { prefs.alertFocusEnd = e.target.value; savePrefs(); sound.play(e.target.value, prefs.focusVolume); } },
            Object.entries(ALERTS).map(([k, v]) => h('option', { value: k, selected: k === prefs.alertFocusEnd }, v)))]),
        sliderRow('Volume', prefs.focusVolume, { min: 0, max: 1, step: 0.05, format: percent, onchange: (v) => { prefs.focusVolume = v; savePrefs(); sound.play(prefs.alertFocusEnd, v); } }),
      ]),
      group('Break Finished', [
        row('Sound', [preview(() => prefs.alertBreakEnd, () => prefs.breakVolume, true),
          h('select', { class: 'dropdown', onchange: (e) => { prefs.alertBreakEnd = e.target.value; savePrefs(); sound.play(e.target.value, prefs.breakVolume, { loud: true }); } },
            Object.entries(ALERTS).map(([k, v]) => h('option', { value: k, selected: k === prefs.alertBreakEnd }, v)))]),
        sliderRow('Volume', prefs.breakVolume, { min: 0, max: 1, step: 0.05, format: percent, onchange: (v) => { prefs.breakVolume = v; savePrefs(); sound.play(prefs.alertBreakEnd, v, { loud: true }); } }),
      ]),
      group('Background Sound', [
        comboRow('Sound', prefs.ambient, AMBIENT, (v) => { sound.unlock(); prefs.ambient = v; savePrefs(); ambientChange(); }, { subtitle: 'Plays while a pomodoro is running' }),
        sliderRow('Volume', prefs.ambientVolume, { min: 0, max: 1, step: 0.05, format: percent, onchange: (v) => { prefs.ambientVolume = v; savePrefs(); ambientChange(); } }),
        switchRow('Play During Breaks', prefs.ambientAlways, (v) => { prefs.ambientAlways = v; savePrefs(); ambientChange(); }),
      ]),
    ] : null,
  ];
}

// --- Appearance ---------------------------------------------------------------

function appearancePage() {
  return [
    group(null, [
      comboRow('Color Scheme', prefs.theme, { system: 'Follow System', light: 'Light', dark: 'Dark' }, (v) => { prefs.theme = v; savePrefs(); applyTheme(); }),
      switchRow('Open in Compact View', prefs.preferCompact, (v) => { prefs.preferCompact = v; savePrefs(); }),
      switchRow('Show Countdown in Window Title', prefs.titleTimer, (v) => { prefs.titleTimer = v; savePrefs(); }),
      switchRow('Keep Screen On While the Timer Runs', prefs.wakeLock, (v) => { prefs.wakeLock = v; savePrefs(); document.dispatchEvent(new Event('kairos:wakelock')); }),
    ]),
  ];
}

// --- Keyboard shortcuts -----------------------------------------------------

export const SHORTCUTS = [
  ['Timer', [['Start / Pause / Resume', 'Space'], ['Skip', 'S'], ['Stop', 'X'], ['Rewind 1 Minute', 'R'], ['Add 1 Minute', '+'], ['Remove 1 Minute', '−']]],
  ['Views', [['Timer', '1'], ['Stats', '2'], ['Compact View', 'C'], ['Preferences', ',']]],
  ['Other', [['Hide Screen Overlay', 'Esc']]],
];

function keycap(k) {
  return h('kbd', { style: { fontFamily: 'var(--font)', fontWeight: 700, fontSize: '13px', padding: '2px 8px', borderRadius: '6px', background: 'var(--button)' } }, k);
}

function shortcutsPage() {
  return [
    SHORTCUTS.map(([title, items]) => group(title, items.map(([label, key]) => row(label, keycap(key))))),
    h('p', { class: 'caption' }, 'On Ubuntu, the GNOME extension adds system-wide shortcuts (Super+Alt+P to start / pause, Super+Alt+N to skip).'),
  ];
}

// --- Integrations ---------------------------------------------------------------

async function integrationsPage() {
  const { devices, current: me } = await api.get('/api/devices');
  const kind = { web: 'Web app', gnome: 'GNOME extension', cli: 'Command line', other: 'Other' };
  return [
    group('Devices', devices.map((d) => row(d.name, d.id === me ? h('span', { class: 'badge' }, 'This device') : h('button', { onclick: async () => {
      if (await confirmDialog('Sign Out Device?', `“${d.name}” will lose access to your timer.`, 'Sign Out')) {
        await api.del(`/api/devices/${d.id}`).catch((e) => toast(e.message));
        draw();
      }
    } }, 'Sign Out'), {
      subtitle: `${kind[d.kind] || d.kind} · last seen ${d.last_used_at ? new Date(d.last_used_at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : 'never'}`,
    })), {
      description: 'Every device follows the same timer in real time.',
      suffix: h('button', { onclick: connectDevice }, 'Connect…'),
    }),
    group('GNOME Shell Extension', [
      row('Top bar timer for Ubuntu', null, { subtitle: 'Countdown in the panel, break overlay, Do Not Disturb while focusing, pause on lock or idle, global shortcuts.' }),
      row('Set up', h('button', { onclick: connectDevice }, 'Get Token'), { subtitle: 'Install the extension, then paste the server address and a device token in its preferences.' }),
    ]),
    installGroup(),
  ];
}

let installPrompt = null;
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installPrompt = e; });

function installGroup() {
  if (isStandalone()) return null;
  return group('Install', [
    row('Install Kairos as an App', installPrompt ? h('button', { class: 'suggested', onclick: async () => { await installPrompt.prompt(); installPrompt = null; draw(); } }, 'Install') : null, {
      subtitle: isIOS() ? 'Safari: Share → Add to Home Screen' : installPrompt ? 'Adds Kairos to your home screen / app launcher' : 'Use your browser menu → “Install app” or “Add to Home screen”',
    }),
  ]);
}

async function connectDevice() {
  const name = h('input', { class: 'text', value: 'Ubuntu laptop', maxlength: 60 });
  const kind = h('select', { class: 'text' }, h('option', { value: 'gnome' }, 'GNOME Shell extension'), h('option', { value: 'cli' }, 'kairos command line'), h('option', { value: 'other' }, 'Script / other'));
  const r = await dialog('Connect a Device', h('div', { class: 'stack' }, name, kind), [{ label: 'Create Token', style: 'suggested', value: () => ({ name: name.value, kind: kind.value }) }]);
  if (!r) return;
  const { token } = await api.post('/api/devices', r);
  const server = location.origin;
  const how = r.kind === 'gnome'
    ? h('ol', { style: { margin: 0, paddingLeft: '20px' } }, h('li', {}, 'Open Extensions → Kairos Focus Timer → Settings → Integrations.'), h('li', {}, 'Paste the server address and the token.'))
    : r.kind === 'cli' ? h('pre', {}, `kairos login --server ${server} --token ${token}`)
      : h('pre', {}, `curl -X POST -H "Authorization: Bearer ${token}" \\\n  ${server}/api/timer/toggle`);
  await dialog('Device Token', h('div', { class: 'stack' },
    h('p', { class: 'caption' }, 'Copy it now — it is shown only once. Anyone with this token can control your timer.'),
    copyRow('Server', server), copyRow('Token', token), how), [{ label: 'Done', style: 'suggested', value: () => true }]);
  draw();
}

function copyRow(label, value) {
  return h('div', { class: 'boxed-list' }, row(label, h('button', { onclick: (e) => { e.preventDefault(); copyText(value); } }, 'Copy'), { subtitle: h('code', { class: 'ellipsis', style: { display: 'block' } }, value) }));
}

// --- Automation -----------------------------------------------------------------

async function automationPage() {
  const hooks = await api.get('/api/webhooks');
  return [
    group('Webhooks', hooks.length ? hooks.map((w) => row(w.url, [
      h('button', { onclick: async () => { const r = await api.post(`/api/webhooks/${w.id}/test`); toast(r.error ? `Failed: ${r.error}` : `Answered HTTP ${r.status}`); } }, 'Test'),
      iconButton('trash', 'Delete', async () => { await api.del(`/api/webhooks/${w.id}`); draw(); }),
    ], { subtitle: `On: ${w.events.join(', ')}` })) : [row('No webhooks yet', null, { subtitle: 'Run your own actions when the timer changes.' })], {
      description: 'Kairos POSTs a signed JSON payload to these URLs on timer events — e.g. set Discord / Slack status, dim smart lights, log to Notion or Google Sheets.',
      suffix: h('button', { onclick: addWebhook }, 'Add…'),
    }),
    group('Local Commands', [row('Run shell commands on events', null, {
      subtitle: h('code', {}, "kairos hook --on start,finish --exec 'notify-send \"$KAIROS_EVENT\" \"$KAIROS_PHASE\"'"),
    })], { description: 'With the kairos command line on your computer.' }),
  ];
}

async function addWebhook() {
  const url = h('input', { class: 'text', type: 'url', placeholder: 'https://example.com/hook' });
  const events = h('input', { class: 'text', value: 'start, pause, resume, finish, stop', placeholder: '* for all events' });
  const r = await dialog('Add Webhook', h('div', { class: 'stack' }, url, events,
    h('p', { class: 'caption' }, 'Events: start, pause, resume, stop, skip, finish, waiting, about_to_end, session_completed, reset, expire, change, goal_reached — or * for all.')),
  [{ label: 'Add', style: 'suggested', value: () => ({ url: url.value.trim(), events: events.value.split(',').map((x) => x.trim()).filter(Boolean) }) }]);
  if (!r) return;
  try {
    const w = await api.post('/api/webhooks', r);
    await dialog('Webhook Secret', h('div', { class: 'stack' }, h('p', { class: 'caption' }, 'Verify requests with an HMAC-SHA256 of the body (header X-Kairos-Signature).'), copyRow('Secret', w.secret)),
      [{ label: 'Done', style: 'suggested', value: () => true }]);
    draw();
  } catch (e) {
    toast(e.message);
  }
}

// --- Account --------------------------------------------------------------------

function accountPage() {
  return [
    group(null, [
      row(store.user?.username || '', null, { subtitle: 'Signed in', prefix: icon('user') }),
      row('Change Password', icon('next'), { onclick: changePassword }),
      row('Export All Data', icon('next'), { onclick: () => { location.hash = '#/stats'; toast('Use “Export All” at the bottom of Stats'); } }),
    ]),
    group('Sample Data', [
      row('Load Sample Data', icon('next'), { subtitle: 'Six weeks of made-up study sessions to explore Stats with', onclick: loadSample }),
      row('Remove Sample Data', icon('next'), { subtitle: 'Your own sessions are kept', onclick: removeSample }),
    ]),
    group(null, [row(h('span', { style: { color: 'var(--destructive)', fontWeight: 700 } }, 'Sign Out'), null, { onclick: signOut })]),
    h('p', { class: 'caption center' }, `Kairos ${store.config?.version || ''} — your data lives on your own server.`),
  ];
}

async function loadSample() {
  if (!api.online) return toast('Connect to the internet to load sample data');
  try {
    const r = await api.post('/api/demo');
    toast('Added six weeks of sample data');
    location.hash = '#/stats';
  } catch (e) {
    toast(e.message);
  }
}

async function removeSample() {
  if (!(await confirmDialog('Remove Sample Data?', 'Only the sample sessions are deleted.', 'Remove'))) return;
  try {
    await api.del('/api/demo');
    toast('Sample data removed');
  } catch (e) {
    toast(e.message);
  }
}

async function changePassword() {
  const old = h('input', { class: 'text', type: 'password', placeholder: 'Current password', autocomplete: 'current-password' });
  const next = h('input', { class: 'text', type: 'password', placeholder: 'New password (8+ characters)', autocomplete: 'new-password' });
  const others = h('input', { type: 'checkbox', class: 'switch' });
  const r = await dialog('Change Password', h('div', { class: 'stack' }, old, next, h('label', { class: 'row between' }, 'Sign out other devices', others)),
    [{ label: 'Change', style: 'suggested', value: () => ({ old_password: old.value, new_password: next.value, sign_out_others: others.checked }) }]);
  if (!r) return;
  try {
    await api.post('/api/auth/password', r);
    toast('Password changed');
  } catch (e) {
    toast(e.message);
  }
}

export async function signOut() {
  if (!(await confirmDialog('Sign Out?', 'The timer keeps running on your other devices.', 'Sign Out'))) return;
  if ('serviceWorker' in navigator) await disablePush().catch(() => {});
  await api.post('/api/auth/logout').catch(() => {});
  api.setToken(null);
  location.hash = '';
  location.reload();
}

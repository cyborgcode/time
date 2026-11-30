// Kairos PWA entry point: auth, header bar + routing, and the reactions to
// timer events (sounds, vibration, break overlay, wake lock, window title).

import { api, store, prefs, sound, applyTheme, timing, isInfinite, sessionTotals, deviceName } from './ctx.js';
import { h, clear, $, toast, icon, iconButton, popover, dialog, group, row, fmtClock, fmtHM, PHASE_TITLES } from './ui.js';
import { renderTimer, renderCompact, tickTimer, timerMounted, askReflection } from './views/timer.js';
import { renderStats, statsMounted, draw as drawStats } from './views/stats.js';
import { renderPreferences, preferencesMounted, draw as drawPrefs, SHORTCUTS, signOut } from './views/preferences.js';

/** The app icon, white or dark to match the theme (CSS shows one). */
const logo = () => [
  h('img', { class: 'logo logo-light', src: '/icons/icon-light.svg', alt: '', width: 96, height: 96 }),
  h('img', { class: 'logo logo-dark', src: '/icons/icon-dark.svg', alt: '', width: 96, height: 96 }),
];

let dismissedBreak = null;
let lastLocalFinish = null;
let wakeLock = null;
let pipWindow = null;

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

async function boot() {
  applyTheme();
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyTheme);
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
    // A new version took over: switch to it now (right after opening), or the
    // next time the app goes to the background, instead of on the next launch.
    const hadController = !!navigator.serviceWorker.controller;
    let refreshing = false;
    const reload = () => { if (!refreshing) { refreshing = true; location.reload(); } };
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController) return; // first install: nothing old to replace
      if (performance.now() < 15000 && !document.querySelector('dialog[open]')) reload();
      else document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') reload(); });
    });
    navigator.serviceWorker.addEventListener('message', (e) => {
      if (e.data?.type === 'snapshot') api.applySnapshot(e.data.snapshot, [], e.data.snapshot.server_time, true);
    });
  }
  // A native-app feel on phones: no pinch / double-tap zoom. Computers keep
  // their usual zoom (trackpad pinch in Safari fires these events too).
  if (!matchMedia('(hover: hover) and (pointer: fine)').matches) {
    for (const type of ['gesturestart', 'gesturechange', 'gestureend']) {
      document.addEventListener(type, (e) => e.preventDefault(), { passive: false });
    }
  }
  preventBounce();
  document.addEventListener('pointerdown', () => sound.unlock(), { capture: true });
  document.addEventListener('keydown', () => sound.unlock(), { capture: true, once: true });
  // Start from what the device remembers; refresh in the background.
  const cachedConfig = api.cached('/api/config');
  if (cachedConfig && api.token) {
    store.config = cachedConfig;
    api.get('/api/config').then((c) => { store.config = c; api.setRealtime(c.realtime); }).catch(() => {});
  } else {
    try {
      store.config = await api.get('/api/config');
    } catch (e) {
      store.config = { signup_allowed: false, version: '' };
      // e.g. a fresh Vercel deployment without a database yet: say so.
      if (e.status === 503) store.configError = e.message;
    }
  }
  api.setRealtime(store.config.realtime);
  if (!api.token) return showAuth();
  await startApp();
}

async function startApp() {
  const useMe = (me) => {
    store.user = me.user;
    store.settings = me.settings;
    api.setSettings(me.settings);
  };
  const cachedMe = api.cached('/api/me');
  if (cachedMe) {
    // Show the app right away; the server's copy follows.
    useMe(cachedMe);
    api.get('/api/me').then((me) => {
      useMe(me);
      if (preferencesMounted() && !document.activeElement?.closest('.prefs')) drawPrefs();
    }).catch(() => {});
  } else {
    try {
      useMe(await api.get('/api/me'));
    } catch {
      if (!api.token) return showAuth();
      toast('Offline — showing the last known state');
    }
  }
  buildShell();
  api.connect();
  api.refresh();
  prefetchStats();
  window.addEventListener('hashchange', route);
  if (prefs.preferCompact && !location.hash) location.hash = '#/compact';
  route();
  handleLaunchAction();
  setInterval(frame, 250);
  document.addEventListener('visibilitychange', () => { syncWakeLock(); frame(); });
  document.addEventListener('kairos:ambient', syncAmbient);
  document.addEventListener('kairos:wakelock', syncWakeLock);
  document.addEventListener('keydown', shortcuts);
}

function handleLaunchAction() {
  const action = new URLSearchParams(location.search).get('action');
  if (!action) return;
  history.replaceState(null, '', location.pathname + location.hash);
  if (['toggle', 'start', 'pause', 'skip', 'stop'].includes(action)) api.command({ action });
}

// ---------------------------------------------------------------------------
// Sign in
// ---------------------------------------------------------------------------

function showAuth() {
  let mode = store.config?.signup_allowed ? 'register' : 'login';
  const draw = (error = '') => {
    const form = h('form', { class: 'auth', onsubmit: submit },
      logo(),
      h('h1', {}, 'Kairos'),
      h('p', { class: 'dim' }, mode === 'register' ? 'Create your account. The timer lives on this server, so every device stays in sync.' : 'Sign in to sync your timer.'),
      store.configError ? h('div', { class: 'boxed-list', style: { padding: '14px', textAlign: 'left' } },
        h('strong', {}, 'Server setup needed'), h('p', { class: 'dim small', style: { marginTop: '6px' } }, store.configError)) : null,
      h('div', { class: 'boxed-list', style: { textAlign: 'left' } },
        h('input', { name: 'username', placeholder: 'Username', autocomplete: 'username', required: true, minlength: 3, maxlength: 32 }),
        h('input', { name: 'password', type: 'password', placeholder: 'Password', autocomplete: mode === 'login' ? 'current-password' : 'new-password', required: true, minlength: 8 })),
      error ? h('p', { class: 'error' }, error) : null,
      h('button', { class: 'suggested pill' }, mode === 'login' ? 'Sign In' : 'Create Account'),
      store.config?.signup_allowed
        ? h('button', { type: 'button', class: 'flat', onclick: () => { mode = mode === 'login' ? 'register' : 'login'; draw(); } }, mode === 'login' ? 'Create an account' : 'I already have an account')
        : null,
    );
    clear($('#app'), h('main', { class: 'auth-wrap' }, form));
    form.querySelector('input').focus();
  };
  const submit = async (e) => {
    e.preventDefault();
    const f = e.target.elements;
    try {
      const res = await api.post(`/api/auth/${mode}`, {
        username: f.username.value.trim(),
        password: f.password.value,
        device_name: deviceName(),
        device_kind: 'web',
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      });
      api.setToken(res.token);
      await startApp();
    } catch (err) {
      draw(err.message);
    }
  };
  draw();
}

// ---------------------------------------------------------------------------
// Shell: header bar + routing
// ---------------------------------------------------------------------------

const header = {};

function buildShell() {
  header.start = h('div', { class: 'start' });
  header.center = h('div', {});
  header.offline = h('span', { class: 'offline-badge', hidden: true }, 'Offline');
  header.menu = iconButton('menu', 'Main Menu', () => openMenu(header.menu));
  clear($('#app'),
    h('header', { class: 'headerbar app-header' }, header.start, header.center, h('div', { class: 'end' }, header.offline, header.menu)),
    h('main', { id: 'view' }));
  api.addEventListener('online', updateOnline);
  api.addEventListener('queued', updateOnline);
  api.addEventListener('logout', () => location.reload());
  api.addEventListener('state', onState);
  api.addEventListener('settings', (e) => {
    store.settings = e.detail;
    tickTimer(true);
    if (preferencesMounted() && !document.activeElement?.closest('.prefs')) drawPrefs();
  });
  api.addEventListener('data', onData);
  api.addEventListener('syncerror', (e) => toast(`Couldn't save a change: ${e.detail}`));
  api.addEventListener('goal', (e) => {
    toast(`Daily goal reached${e.detail > 1 ? ` — ${e.detail} days in a row!` : '!'}`, { timeout: 5000 });
    if (prefs.sounds) sound.play('chime', prefs.focusVolume * 0.7);
  });
  updateOnline();
}

let routed = false;

function route() {
  // The new page is drawn at once; a very short fade keeps it from popping.
  renderRoute();
  if (routed) {
    const view = $('#view');
    view.classList.remove('entering');
    void view.offsetWidth; // restart the fade
    view.classList.add('entering');
    clearTimeout(route.fade);
    route.fade = setTimeout(() => view.classList.remove('entering'), 200);
  }
  routed = true;
}

function renderRoute() {
  const [name = 'timer', sub] = location.hash.replace(/^#\/?/, '').split('/');
  const view = $('#view');
  document.body.classList.toggle('prefs-mode', name === 'preferences');
  document.body.classList.toggle('compact', name === 'compact');
  const main = name === 'stats' ? 'stats' : name === 'timer' || !name ? 'timer' : null;
  clear(header.start, main ? null : iconButton('back', 'Back', () => { location.hash = '#/timer'; }));
  clear(header.center, main
    ? h('nav', { class: 'view-switcher' },
      h('a', { href: '#/timer', class: main === 'timer' ? 'active' : '' }, 'Timer'),
      h('a', { href: '#/stats', class: main === 'stats' ? 'active' : '' }, 'Stats'))
    : h('div', { class: 'title' }, ''));
  switch (name) {
    case 'stats': return renderStats(view);
    case 'preferences': return renderPreferences(view, sub);
    case 'compact': return renderCompact(view);
    default: return renderTimer(view);
  }
}

function updateOnline() {
  if (header.offline) {
    header.offline.hidden = api.online;
    header.offline.textContent = api.queue.length ? `Offline · ${api.queue.length} pending` : 'Offline';
  }
}

function openMenu(anchor) {
  const s = api.snapshot?.state;
  const active = s && (s.status === 'running' || s.status === 'paused');
  const infinite = store.settings?.mode === 'infinite';
  popover(anchor, [
    'documentPictureInPicture' in window ? { label: 'Pop Out Timer', onclick: popOut } : null,
    { label: 'Compact View', accel: 'C', onclick: () => { location.hash = '#/compact'; } },
    active || s?.status === 'waiting' ? { label: 'Stop', accel: 'X', onclick: () => api.command({ action: 'stop' }) } : null,
    !infinite && s?.session?.started_at ? { label: 'Reset Session', onclick: () => api.command({ action: 'reset' }).then(() => toast('Session reset')) } : null,
    infinite ? null : { label: 'Start Long Break', onclick: () => api.command({ action: 'start', phase: 'long_break' }) },
    '-',
    { label: 'Preferences', accel: ',', onclick: () => { location.hash = '#/preferences'; } },
    { label: 'Keyboard Shortcuts', onclick: showShortcuts },
    { label: 'About Kairos', onclick: showAbout },
    '-',
    { status: api.online ? `Synced as ${store.user?.username || ''}` : 'Offline — changes will sync later' },
    { label: 'Sign Out', onclick: signOut },
  ]);
}

function showShortcuts() {
  dialog('Keyboard Shortcuts', h('div', {}, SHORTCUTS.map(([title, items]) => group(title, items.map(([label, key]) => row(label, h('kbd', { class: 'badge' }, key)))))));
}

function showAbout() {
  dialog('About', h('div', { class: 'stack center', style: { alignItems: 'center' } },
    logo(),
    h('h2', {}, 'Kairos'),
    h('p', { class: 'dim' }, `Version ${store.config?.version || ''}`),
    h('p', {}, 'A Pomodoro, Flowtime and Infinite timer that runs in the cloud: start on your laptop, get the break reminder on your phone.'),
    h('p', { class: 'caption' }, 'Inspired by Focus Timer for GNOME. Free software (GPL-3.0-or-later).'),
    h('a', { href: 'https://github.com/cyborgcode/time', target: '_blank', rel: 'noopener' }, 'Source code')));
}

/** Always-on-top mini timer (Chrome / Edge Document Picture-in-Picture). */
async function popOut() {
  try {
    if (pipWindow) return pipWindow.focus();
    pipWindow = await window.documentPictureInPicture.requestWindow({ width: 340, height: 130 });
    const doc = pipWindow.document;
    doc.documentElement.dataset.theme = document.documentElement.dataset.theme;
    doc.head.append(h('link', { rel: 'stylesheet', href: new URL('/styles.css', location.href).href }));
    doc.body.className = 'pip';
    const root = h('div', {});
    doc.body.append(root);
    renderCompact(root, { popout: () => { pipWindow?.close(); } });
    pipWindow.addEventListener('pagehide', () => { pipWindow = null; });
  } catch (e) {
    toast(e.message);
  }
}

async function onData(e) {
  // Another device changed something: refresh what's on screen.
  const kind = e.detail;
  if (statsMounted() && ['*', 'blocks'].includes(kind)) drawStats();
}

/** Warm the cache for today's stats so the Stats tab opens instantly. */
function prefetchStats() {
  const d = new Date();
  const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  setTimeout(() => {
    api.get(`/api/stats?from=${day}&to=${day}`).catch(() => {});
    api.get(`/api/blocks?from=${day}&to=${day}`).catch(() => {});
  }, 1500);
}

/**
 * iOS drags the whole app down (or up) with a rubber-band bounce when you
 * swipe somewhere that can't scroll, showing a gap above the header. Only let
 * a swipe through when it starts on something that can scroll that way.
 */
function preventBounce() {
  let startX = 0;
  let startY = 0;
  document.addEventListener('touchstart', (e) => {
    startX = e.touches[0].clientX;
    startY = e.touches[0].clientY;
  }, { passive: true });
  document.addEventListener('touchmove', (e) => {
    if (e.touches.length > 1) return e.preventDefault(); // pinch zoom
    if (!e.cancelable) return; // a scroll is already under way
    const dx = e.touches[0].clientX - startX;
    const dy = e.touches[0].clientY - startY; // > 0: pulling down
    const vertical = Math.abs(dy) >= Math.abs(dx);
    for (let el = e.target; el && el !== document.body && el.nodeType === 1; el = el.parentElement) {
      if (!vertical && el.matches('input[type=range]')) return; // dragging a slider
      if (el === document.activeElement && el.matches('input, textarea')) return; // moving the caret
      const style = getComputedStyle(el);
      if (vertical && /auto|scroll/.test(style.overflowY) && el.scrollHeight > el.clientHeight + 1) {
        const atTop = el.scrollTop <= 0;
        const atBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 1;
        if ((dy > 0 && atTop) || (dy < 0 && atBottom)) break; // would bounce the app
        return;
      }
      if (!vertical && /auto|scroll/.test(style.overflowX) && el.scrollWidth > el.clientWidth + 1) return;
    }
    e.preventDefault();
  }, { passive: false });
}

// ---------------------------------------------------------------------------
// Reacting to the timer
// ---------------------------------------------------------------------------

function onState(e) {
  const { snapshot, prev, events } = e.detail;
  const s = snapshot.state;
  for (const ev of events) {
    if (ev.type === 'finished') {
      // Already rung locally at zero (polling / offline)? Don't ring twice.
      if (lastLocalFinish !== prev?.state.block_id) alertFinished(ev.phase);
      lastLocalFinish = prev?.state.block_id;
    }
    if (ev.type === 'about_to_end') {
      const secs = Math.round(ev.remaining_ms / 1000);
      toast(`${secs >= 60 ? `${Math.round(secs / 60)} min` : `${secs} s`} left`);
      if (prefs.vibrate) navigator.vibrate?.(80);
    }
    if (ev.type === 'session_completed') toast(`Session complete — ${ev.pomodoros} pomodoros`, { timeout: 5000 });
    if (ev.type === 'session_reset' && ev.expired) toast('Session reset after inactivity');
  }
  const p = prev?.state;
  // Infinite mode: Stop shows how the time was spent.
  const infinite = p && p.open_ended && store.settings?.mode === 'infinite';
  if (infinite && p.status === 'running' && s.status === 'stopped' && s.session.id !== lastSummary
    && (s.session.focus_ms || 0) + (s.session.break_ms || 0) > 0) {
    lastSummary = s.session.id;
    showSummary(s.session);
  }
  // A focus block just ended: offer the focus rating.
  if (p && p.phase === 'pomodoro' && (p.status === 'running' || p.status === 'paused') && p.block_id !== s.block_id) {
    if (statsMounted()) drawStats();
    if (!infinite && timing(prev, api.now()).elapsed >= 5 * 60000 && document.visibilityState === 'visible') askReflection(p.block_id);
  }
  tickTimer();
  syncAmbient();
  syncWakeLock();
  frame();
}

let lastSummary = null;

/** "1h 12m", or "4m 05s" for short runs so a quick test isn't all zeros. */
function fmtSpent(ms) {
  if (ms >= 3600000) return fmtHM(ms);
  const secs = Math.round(ms / 1000);
  return `${Math.floor(secs / 60)}m ${String(secs % 60).padStart(2, '0')}s`;
}

function showSummary(session) {
  const active = session.focus_ms || 0;
  const rest = session.break_ms || 0;
  const total = active + rest;
  const share = total ? Math.round((active / total) * 100) : 0;
  const stat = (label, value) => h('div', {}, h('div', { class: 'label' }, label), h('div', { class: 'value' }, value));
  dialog('Session Summary', h('div', { class: 'stack' },
    h('div', { class: 'stat-grid summary-grid' }, stat('Active', fmtSpent(active)), stat('Break', fmtSpent(rest))),
    h('div', { class: 'progress summary-bar' }, h('i', { style: { width: `${share}%` } })),
    h('p', { class: 'caption center' }, `${fmtSpent(total)} in total · ${share}% active`)),
  [{ label: 'Done', style: 'suggested', value: () => true }]);
}

function alertFinished(phase) {
  if (prefs.sounds) {
    if (phase === 'pomodoro') sound.play(prefs.alertFocusEnd, prefs.focusVolume);
    else sound.play(prefs.alertBreakEnd, prefs.breakVolume, { loud: true });
  }
  if (prefs.vibrate) navigator.vibrate?.(phase === 'pomodoro' ? [200, 100, 200] : [300, 120, 300, 120, 300]);
  // Tab open in the background without push on this device: local notification.
  if (document.visibilityState === 'hidden' && 'Notification' in window && Notification.permission === 'granted') {
    navigator.serviceWorker?.ready.then(async (reg) => {
      if (await reg.pushManager?.getSubscription()) return;
      const s = api.snapshot.state;
      reg.showNotification(phase === 'pomodoro' ? 'Pomodoro finished' : 'Break is over', {
        body: s.status === 'running' ? `${PHASE_TITLES[s.phase]} started` : `Ready for ${PHASE_TITLES[s.phase].toLowerCase()}?`,
        tag: 'kairos-timer', icon: '/icons/icon-192.png', badge: '/icons/badge-96.png',
      });
    });
  }
}

function frame() {
  const snap = api.snapshot;
  if (!snap) return;
  const s = snap.state;
  const t = timing(snap);
  tickTimer();
  const active = s.status === 'running' || s.status === 'paused';
  let label = `${fmtClock(t.display)} – ${PHASE_TITLES[s.phase]}`;
  if (isInfinite(snap)) {
    const tot = sessionTotals(snap, t);
    label = s.phase === 'pomodoro' ? `${fmtClock(tot.active)} – Active` : `${fmtClock(tot.rest)} – Break`;
  }
  document.title = prefs.titleTimer && active ? `${s.status === 'paused' ? '⏸ ' : ''}${label}` : 'Kairos';

  // Ring locally the moment the countdown hits zero when there's no push
  // channel (polling or offline); the server catches up right after.
  if (s.status === 'running' && !t.countUp && t.remaining <= 0 && (api.realtime === 'poll' || !api.online) && lastLocalFinish !== s.block_id) {
    lastLocalFinish = s.block_id;
    alertFinished(s.phase);
    api.refresh();
  }
  renderOverlay(s, t);
}

const TIPS = {
  short_break: [
    'Stand up and stretch.', 'Drink some water.', 'Look at something far away for 20 seconds.',
    'Take a few slow, deep breaths.', 'Walk around for a minute.', 'Leave the phone alone — your brain needs the rest.',
  ],
  long_break: [
    'Get some fresh air.', 'Have a proper snack.', 'Go for a short walk.',
    'Summarise what you just studied in two sentences.', 'Tidy your desk for the next session.',
  ],
};

function renderOverlay(s, t) {
  const host = $('#overlay');
  const show = prefs.breakScreen && s.phase !== 'pomodoro' && s.status === 'running' && !s.open_ended && dismissedBreak !== s.block_id
    && document.visibilityState === 'visible' && !document.body.classList.contains('compact');
  if (!show) {
    if (!host.hidden && !host.classList.contains('fading')) {
      // Fade out instead of vanishing.
      host.classList.add('fading');
      setTimeout(() => {
        host.hidden = true;
        host.classList.remove('fading');
        clear(host);
        host.dataset.block = '';
      }, 400);
    }
    return;
  }
  host.classList.remove('fading');
  if (host.dataset.block !== s.block_id || !host.firstChild) {
    host.dataset.block = s.block_id;
    const tips = TIPS[s.phase];
    let startY = null;
    clear(host,
      h('div', { class: 'overlay-actions' },
        h('button', { title: 'Skip Break', 'aria-label': 'Skip break', onclick: () => api.command({ action: 'skip' }) }, icon('skip')),
        h('button', { title: 'Close', 'aria-label': 'Close', onclick: hideOverlay }, icon('close'))),
      h('div', {},
        h('div', { class: 'overlay-time' }),
        h('div', { class: 'overlay-text' }, s.phase === 'long_break' ? "It's time for a long break" : "It's time to take a break"),
        h('div', { class: 'overlay-tip' }, tips[Math.floor(Math.random() * tips.length)])));
    // Swipe up to dismiss, like the desktop overlay's gesture.
    host.onpointerdown = (e) => { startY = e.clientY; };
    host.onpointerup = (e) => { if (startY !== null && startY - e.clientY > 120) hideOverlay(); startY = null; };
    host.hidden = false;
  }
  host.querySelector('.overlay-time').textContent = fmtClock(t.remaining);
}

function hideOverlay() {
  dismissedBreak = api.snapshot?.state.block_id;
  frame();
}

function syncAmbient() {
  const s = api.snapshot?.state;
  const on = s && s.status === 'running' && (s.phase === 'pomodoro' || prefs.ambientAlways) && prefs.ambient !== 'none';
  if (on) sound.setAmbient(prefs.ambient, prefs.ambientVolume);
  else sound.stopAmbient();
}

async function syncWakeLock() {
  const s = api.snapshot?.state;
  const want = prefs.wakeLock && s && s.status === 'running' && document.visibilityState === 'visible' && 'wakeLock' in navigator;
  try {
    if (want && !wakeLock) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    } else if (!want && wakeLock) {
      await wakeLock.release();
      wakeLock = null;
    }
  } catch {
    wakeLock = null;
  }
}

function shortcuts(e) {
  if (e.target.closest('input, textarea, select, dialog, .popover') || e.metaKey || e.ctrlKey || e.altKey) return;
  const s = api.snapshot?.state;
  if (!s) return;
  const go = (hash) => () => { location.hash = hash; };
  const keys = {
    ' ': () => api.command({ action: 'toggle' }),
    s: () => s.status !== 'stopped' && api.command({ action: 'skip' }),
    x: () => s.status !== 'stopped' && api.command({ action: 'stop' }),
    r: () => s.status === 'running' && api.command({ action: 'rewind', ms: 60000 }),
    '+': () => api.command({ action: 'extend', ms: 60000 }),
    '=': () => api.command({ action: 'extend', ms: 60000 }),
    '-': () => api.command({ action: 'extend', ms: -60000 }),
    c: () => { location.hash = document.body.classList.contains('compact') ? '#/timer' : '#/compact'; },
    1: go('#/timer'),
    2: go('#/stats'),
    ',': go('#/preferences'),
    Escape: () => { if (!$('#overlay').hidden) hideOverlay(); },
  };
  const fn = keys[e.key];
  if (fn) {
    e.preventDefault();
    fn();
  }
}

boot();

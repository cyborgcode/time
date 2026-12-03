// Shared singletons and data loading used by every view.

import { Client } from './api.js';
import { Sound } from './sound.js';

export const api = new Client();
export const sound = new Sound();

export const store = {
  config: null,
  user: null,
  settings: null,
  summary: null,
};

// Preferences that belong to this device only (not synced).
const PREF_KEY = 'time.prefs';
const DEFAULT_PREFS = {
  theme: 'system',
  sounds: true,
  focusVolume: 0.8,
  breakVolume: 0.8,
  alertFocusEnd: 'bell',
  alertBreakEnd: 'chime',
  ambient: 'none',
  ambientVolume: 0.35,
  ambientAlways: false,
  breakScreen: true,
  wakeLock: true,
  vibrate: true,
  reflect: false,
  preferCompact: false,
  titleTimer: true,
  localNotifications: true,
};

export const prefs = { ...DEFAULT_PREFS, ...JSON.parse(localStorage.getItem(PREF_KEY) || '{}') };

export function savePrefs() {
  localStorage.setItem(PREF_KEY, JSON.stringify(prefs));
}

// A full-screen view (the break screen) can paint the status bar its own colour.
let statusBar = null;
export function setStatusBar(color) {
  if (color === statusBar) return;
  statusBar = color;
  applyTheme();
}

export function applyTheme() {
  const t = prefs.theme === 'system' ? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') : prefs.theme;
  document.documentElement.dataset.theme = t;
  // The status bar (iPhone) and browser bar follow the app's theme, even
  // when it differs from the system's.
  for (const meta of document.querySelectorAll('meta[name="theme-color"]')) meta.content = statusBar || (t === 'dark' ? '#18181b' : '#fafafb');
  // iOS saves the home-screen icon once, when you add the app: offer the twin
  // that matches the appearance you're in at that moment.
  const touch = document.querySelector('link[rel="apple-touch-icon"]');
  if (touch) touch.href = `/icons/apple-touch-icon${t === 'dark' ? '-dark' : ''}.png?v=12`;
}

/**
 * Stale-while-revalidate: answer from the device at once when we have a copy,
 * fetch the server's version in the background and announce it ('fresh') if
 * it differs, so views redraw. Screens never wait for the network.
 */
function swr(path, key, kind) {
  const cached = api.cached(path);
  const network = api.get(path).then((value) => {
    const changed = JSON.stringify(value) !== JSON.stringify(store[key]);
    store[key] = value;
    if (changed && cached !== undefined) api.emit('fresh', kind);
    return value;
  });
  if (cached === undefined) return network;
  network.catch(() => {});
  store[key] = cached;
  return Promise.resolve(cached);
}

export const loadSummary = () => swr('/api/stats/summary', 'summary', 'summary');

export function deviceName() {
  const ua = navigator.userAgent;
  const os = /Android/i.test(ua) ? 'Android' : /iPhone|iPad|iPod/i.test(ua) ? 'iOS' : /Mac/i.test(ua) ? 'Mac' : /Windows/i.test(ua) ? 'Windows' : /Linux/i.test(ua) ? 'Linux' : 'Device';
  const browser = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
  const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  return `${os} · ${standalone ? 'app' : browser}`;
}

export function isIOS() {
  return /iPhone|iPad|iPod/i.test(navigator.userAgent);
}

export function isStandalone() {
  return matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
}

/** Elapsed/remaining computed locally from the authoritative timestamps. */
export function timing(snapshot, now = api.now()) {
  const s = snapshot.state;
  let elapsed = 0;
  if (s.started_at != null) {
    if (s.status === 'running') elapsed = now - s.started_at - s.paused_ms;
    else if (s.status === 'paused') elapsed = s.paused_at - s.started_at - s.paused_ms;
  }
  elapsed = Math.max(0, elapsed);
  const remaining = Math.max(0, s.duration_ms - elapsed);
  // Flowtime focus counts up.
  const countUp = !!s.open_ended;
  const unit = (store.settings?.pomodoro_secs || 1500) * 1000;
  const progress = countUp ? (elapsed % unit) / unit : s.duration_ms ? elapsed / s.duration_ms : 0;
  return { elapsed, remaining, countUp, progress, display: countUp ? elapsed : s.status === 'stopped' || s.status === 'waiting' ? s.duration_ms : remaining };
}

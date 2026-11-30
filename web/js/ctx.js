// Shared singletons and data loading used by every view.

import { Client } from './api.js';
import { Sound } from './sound.js';

export const api = new Client();
export const sound = new Sound();

export const store = {
  config: null,
  user: null,
  settings: null,
  subjects: [],
  tasks: [],
  exams: [],
  distractions: [],
  summary: null,
};

// Preferences that belong to this device only (not synced).
const PREF_KEY = 'kairos.prefs';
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

export function applyTheme() {
  const t = prefs.theme === 'system' ? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') : prefs.theme;
  document.documentElement.dataset.theme = t;
}

export async function loadSubjects() {
  store.subjects = await api.get('/api/subjects');
  return store.subjects;
}

export async function loadTasks() {
  store.tasks = await api.get('/api/tasks');
  return store.tasks;
}

export async function loadExams() {
  store.exams = await api.get('/api/exams');
  return store.exams;
}

export async function loadDistractions() {
  store.distractions = await api.get('/api/distractions');
  return store.distractions;
}

export async function loadSummary() {
  store.summary = await api.get('/api/stats/summary');
  return store.summary;
}

export function subjectById(id) {
  return store.subjects.find((s) => s.id === id);
}

export function taskById(id) {
  return store.tasks.find((t) => t.id === id);
}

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
  const countUp = s.open_ended && s.phase === 'pomodoro';
  const unit = (store.settings?.pomodoro_secs || 1500) * 1000;
  const progress = countUp ? (elapsed % unit) / unit : s.duration_ms ? elapsed / s.duration_ms : 0;
  return { elapsed, remaining, countUp, progress, display: countUp ? elapsed : s.status === 'stopped' || s.status === 'waiting' ? s.duration_ms : remaining };
}

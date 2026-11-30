// Tiny DOM helpers, symbolic icons, Adwaita-style dialogs / popovers / toasts.

export function h(tag, attrs, ...children) {
  const el = attrs?.svg ? document.createElementNS('http://www.w3.org/2000/svg', tag) : document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false || k === 'svg') continue;
    if (k === 'class') el.setAttribute('class', v);
    else if (k === 'style' && typeof v === 'object') {
      for (const [p, val] of Object.entries(v)) p.startsWith('--') ? el.style.setProperty(p, val) : (el.style[p] = val);
    } else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'value' && 'value' in el) el.value = v;
    else if (k === 'checked' || k === 'selected' || k === 'disabled') el[k] = !!v;
    else if (k === 'html') el.innerHTML = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  append(el, children);
  return el;
}

function append(el, children) {
  for (const c of children.flat(Infinity)) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}

export function svg(tag, attrs = {}, ...children) {
  return h(tag, { ...attrs, svg: true }, ...children);
}

export function clear(el, ...children) {
  el.replaceChildren();
  append(el, children);
  return el;
}

export const $ = (sel, root = document) => root.querySelector(sel);

// --- symbolic icons (16×16, drawn for Kairos) --------------------------------

const S = 'fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"';
const ICONS = {
  play: '<path d="M4.5 2.9v10.2c0 .7.7 1.1 1.3.7l8-5.1c.5-.3.5-1.1 0-1.4l-8-5.1c-.6-.4-1.3 0-1.3.7z" fill="currentColor"/>',
  pause: '<rect x="3.5" y="2.5" width="3" height="11" rx="1" fill="currentColor"/><rect x="9.5" y="2.5" width="3" height="11" rx="1" fill="currentColor"/>',
  skip: '<path d="M2.5 3.4v9.2c0 .7.7 1.1 1.3.7l6.9-4.6c.5-.3.5-1.1 0-1.4L3.8 2.7c-.6-.4-1.3 0-1.3.7z" fill="currentColor"/><rect x="11.5" y="2.5" width="2.5" height="11" rx="1" fill="currentColor"/>',
  stop: '<rect x="3" y="3" width="10" height="10" rx="1.5" fill="currentColor"/>',
  rewind: `<path d="M3.4 6.1A5.2 5.2 0 1 1 3.2 10" ${S} stroke-width="1.8"/><path d="M1.5 2.7v4.4h4.4z" fill="currentColor"/>`,
  menu: '<rect x="2" y="3" width="12" height="1.7" rx=".85" fill="currentColor"/><rect x="2" y="7.15" width="12" height="1.7" rx=".85" fill="currentColor"/><rect x="2" y="11.3" width="12" height="1.7" rx=".85" fill="currentColor"/>',
  close: `<path d="M4 4l8 8M12 4l-8 8" ${S} stroke-width="1.8"/>`,
  back: `<path d="M10 3L5 8l5 5" ${S} stroke-width="1.8"/>`,
  next: `<path d="M6 3l5 5-5 5" ${S} stroke-width="1.8"/>`,
  up: `<path d="M3 10.5l5-5 5 5" ${S} stroke-width="1.8"/>`,
  lock: `<rect x="3" y="7" width="10" height="7.5" rx="1.6" fill="currentColor"/><path d="M5.2 7V5.2a2.8 2.8 0 0 1 5.6 0V7" ${S} stroke-width="1.8"/>`,
  expand: `<rect x="1.8" y="1.8" width="12.4" height="12.4" rx="2.6" ${S} stroke-width="1.5"/><path d="M5.5 5.5l5 5M10.5 6.8v3.7H6.8" ${S} stroke-width="1.5"/>`,
  shrink: `<rect x="1.8" y="1.8" width="12.4" height="12.4" rx="2.6" ${S} stroke-width="1.5"/><path d="M10.5 10.5l-5-5M5.5 9.2V5.5h3.7" ${S} stroke-width="1.5"/>`,
  add: `<path d="M8 3v10M3 8h10" ${S} stroke-width="1.8"/>`,
  remove: `<path d="M3 8h10" ${S} stroke-width="1.8"/>`,
  check: `<path d="M3 8.5l3.2 3.2L13 4.8" ${S} stroke-width="1.8"/>`,
  trash: `<path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 9h5.8l.6-9" ${S} stroke-width="1.5"/>`,
  timer: `<circle cx="8" cy="9" r="5.3" ${S} stroke-width="1.6"/><path d="M8 9V6.3M6.4 1.8h3.2M12.3 4.3l1 -1" ${S} stroke-width="1.6"/>`,
  bell: '<path d="M8 1.8A4.2 4.2 0 0 0 3.8 6v2.8L2.3 11.5h11.4L12.2 8.8V6A4.2 4.2 0 0 0 8 1.8z" fill="currentColor"/><path d="M6.3 12.8a1.7 1.7 0 0 0 3.4 0z" fill="currentColor"/>',
  speaker: `<path d="M2 5.8h2.6L8 3v10L4.6 10.2H2z" fill="currentColor"/><path d="M10.6 5.6a3.4 3.4 0 0 1 0 4.8M12.6 3.6a6.2 6.2 0 0 1 0 8.8" ${S} stroke-width="1.5"/>`,
  brush: '<path d="M13.4 1.9L7 8.3l1.1 1.1 6.4-6.4a.8.8 0 0 0-1.1-1.1z" fill="currentColor"/><path d="M6.2 9.2c-1.6 0-3 1-3 2.9 0 .8-.5 1.3-1.6 1.6 3.6.9 6.4-.5 6.3-3.1z" fill="currentColor"/>',
  keyboard: `<rect x="1" y="3.8" width="14" height="8.6" rx="1.6" ${S} stroke-width="1.4"/><path d="M3.6 6.4h.8M6 6.4h.8M8.4 6.4h.8M10.8 6.4h1.6M3.6 8.4h.8M6 8.4h.8M8.4 8.4h.8M10.8 8.4h1.6M5 10.4h6" ${S} stroke-width="1.2"/>`,
  puzzle: '<path d="M6 2.6a1.6 1.6 0 0 1 3.2 0V4h3v3h-1.4a1.6 1.6 0 0 0 0 3.2h1.4v3.3h-3v-1.4a1.6 1.6 0 0 0-3.2 0v1.4H3v-3.3h1.4a1.6 1.6 0 0 0 0-3.2H3V4h3z" fill="currentColor"/>',
  terminal: `<rect x="1.5" y="2.5" width="13" height="11" rx="2" ${S} stroke-width="1.4"/><path d="M4.5 6l2 2-2 2M8.2 10.4h3.3" ${S} stroke-width="1.4"/>`,
  user: '<circle cx="8" cy="5.3" r="3" fill="currentColor"/><path d="M2.4 14c.5-3 2.8-4.6 5.6-4.6s5.1 1.6 5.6 4.6z" fill="currentColor"/>',
  target: `<circle cx="8" cy="8" r="6" ${S} stroke-width="1.5"/><circle cx="8" cy="8" r="3" ${S} stroke-width="1.5"/><circle cx="8" cy="8" r=".9" fill="currentColor"/>`,
  tasks: `<path d="M2.5 4l1.2 1.2L6 3M2.5 9l1.2 1.2L6 8M8.5 4.3h5M8.5 9.3h5M2.8 13.3h.4M8.5 13.3h5" ${S} stroke-width="1.5"/>`,
  calendar: `<rect x="2" y="3" width="12" height="11" rx="2" ${S} stroke-width="1.5"/><path d="M2 6.5h12M5.5 1.8v2.5M10.5 1.8v2.5" ${S} stroke-width="1.5"/>`,
  note: `<path d="M3 2.5h7l3 3v8H3z" ${S} stroke-width="1.5"/><path d="M5.5 8h5M5.5 10.5h3.5" ${S} stroke-width="1.5"/>`,
  info: `<circle cx="8" cy="8" r="6.2" ${S} stroke-width="1.5"/><path d="M8 7.2v4M8 4.9v.1" ${S} stroke-width="1.8"/>`,
  logout: `<path d="M6.5 2.5h-3a1 1 0 0 0-1 1v9a1 1 0 0 0 1 1h3M10 5l3 3-3 3M13 8H6.5" ${S} stroke-width="1.5"/>`,
  devices: `<rect x="1.5" y="3" width="9" height="7" rx="1.2" ${S} stroke-width="1.4"/><path d="M3.5 12.8h5" ${S} stroke-width="1.4"/><rect x="11" y="5.5" width="3.5" height="7.5" rx="1" ${S} stroke-width="1.4"/>`,
  sliders: `<path d="M2.5 4.5h11M2.5 11.5h11" ${S} stroke-width="1.4"/><circle cx="5.5" cy="4.5" r="1.8" fill="currentColor"/><circle cx="10.5" cy="11.5" r="1.8" fill="currentColor"/>`,
};

export function icon(name, cls = '') {
  return h('span', { class: `icon-wrap`, html: `<svg class="icon-svg ${cls}" viewBox="0 0 16 16" aria-hidden="true">${ICONS[name] || ''}</svg>` }).firstChild;
}

export function iconButton(name, title, onclick, cls = 'icon') {
  return h('button', { class: cls, title, 'aria-label': title, onclick }, icon(name));
}

// --- motion -------------------------------------------------------------------

export function reducedMotion() {
  return matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/** Swap content with a cross-fade where View Transitions exist (Safari 18+, Chrome). */
export function withTransition(update) {
  if (!document.startViewTransition || reducedMotion() || document.visibilityState !== 'visible') {
    update();
    return;
  }
  // Don't hand back update's promise: a slow network must not freeze the page.
  document.startViewTransition(() => { update(); });
}

// --- formatting ---------------------------------------------------------------

export function fmtClock(ms) {
  const total = Math.max(0, Math.round(ms / 1000));
  const hh = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return hh ? `${hh}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

/** "5h 44m", "45m", "0m" — the compact style of the stats view. */
export function fmtHM(ms) {
  const mins = Math.round(ms / 60000);
  const hh = Math.floor(mins / 60);
  const m = mins % 60;
  return hh ? (m ? `${hh}h ${m}m` : `${hh}h`) : `${m}m`;
}

export function fmtDuration(ms) {
  const mins = Math.round(ms / 60000);
  if (mins < 60) return `${mins} minute${mins === 1 ? '' : 's'}`;
  const hh = Math.floor(mins / 60);
  const m = mins % 60;
  return `${hh} hour${hh === 1 ? '' : 's'}${m ? ` ${m} minute${m === 1 ? '' : 's'}` : ''}`;
}

export function fmtHours(ms) {
  const v = ms / 3600000;
  return `${v >= 10 ? Math.round(v) : v.toFixed(1).replace(/\.0$/, '')} h`;
}

export function isoDate(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function parseDate(s) {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(y, m - 1, d);
}

export function addDays(d, n) {
  const x = new Date(d);
  x.setDate(x.getDate() + n);
  return x;
}

export function daysBetween(a, b) {
  return Math.round((parseDate(isoDate(b)) - parseDate(isoDate(a))) / 86400000);
}

export function isoWeek(d) {
  const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  return Math.ceil(((t - yearStart) / 86400000 + 1) / 7);
}

export function fmtDay(dateStr, opts = { weekday: 'short', day: 'numeric', month: 'short' }) {
  return parseDate(dateStr).toLocaleDateString([], opts);
}

export function fmtTime(ts) {
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

// --- toast ----------------------------------------------------------------------

let toastTimer;
export function toast(message, { action, onAction, timeout = 3000 } = {}) {
  const host = $('#toast');
  clearTimeout(toastTimer);
  clear(host, h('span', {}, message),
    action && h('button', { class: 'link', onclick: () => { host.classList.remove('show'); onAction?.(); } }, action));
  host.classList.add('show');
  toastTimer = setTimeout(() => host.classList.remove('show'), timeout);
}

// --- dialogs --------------------------------------------------------------------

/**
 * Adwaita-style dialog. `actions`: [{ label, value(dlg), style: 'suggested'|'destructive' }].
 * Resolves with the chosen action's value, or null when cancelled.
 */
export function dialog(title, body, actions = [], { alert = false } = {}) {
  return new Promise((resolve) => {
    let done = false;
    const close = (v) => {
      if (done) return;
      done = true;
      resolve(v);
      // Let the closing animation play, then remove.
      dlg.classList.add('closing');
      setTimeout(() => { dlg.close(); dlg.remove(); }, reducedMotion() ? 0 : 170);
    };
    const primary = actions.find((a) => a.style === 'suggested') || actions[actions.length - 1];
    const form = h('form', { method: 'dialog', onsubmit: (e) => { e.preventDefault(); if (primary) close(primary.value(dlg)); } },
      alert ? null : h('div', { class: 'dialog-head' }, h('h3', {}, title), iconButton('close', 'Close', () => close(null), 'icon close')),
      h('div', { class: 'dialog-body' }, alert ? h('h3', {}, title) : null, body),
      actions.length ? h('div', { class: 'dialog-actions' },
        alert ? h('button', { type: 'button', onclick: () => close(null) }, 'Cancel') : null,
        actions.map((a) => h('button', {
          type: a === primary ? 'submit' : 'button',
          class: a.style || '',
          onclick: a === primary ? null : () => close(a.value(dlg)),
        }, a.label))) : null,
    );
    const dlg = h('dialog', { class: `adw-dialog ${alert ? 'alert' : ''}` }, form);
    dlg.addEventListener('cancel', (e) => { e.preventDefault(); close(null); });
    dlg.addEventListener('click', (e) => { if (e.target === dlg) close(null); });
    document.body.append(dlg);
    dlg.showModal();
    dlg.querySelector('.dialog-body input:not([type=checkbox]), .dialog-body textarea')?.focus();
  });
}

export async function confirmDialog(title, text, label = 'Delete', style = 'destructive') {
  return !!(await dialog(title, h('p', { class: 'dim' }, text), [{ label, style, value: () => true }], { alert: true }));
}

/** Popover menu anchored under `anchor`. items: [{ label, onclick, accel } | '-' | { status }] */
export function popover(anchor, items) {
  document.querySelector('.popover')?.remove();
  const close = () => {
    pop.remove();
    document.removeEventListener('pointerdown', outside, true);
    document.removeEventListener('keydown', esc, true);
  };
  const outside = (e) => { if (!pop.contains(e.target) && !anchor.contains(e.target)) close(); };
  const esc = (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
  const pop = h('div', { class: 'popover', role: 'menu' }, items.filter(Boolean).map((it) => {
    if (it === '-') return h('hr');
    if (it.status) return h('div', { class: 'menu-status' }, it.status);
    return h('button', { class: 'menu-item', role: 'menuitem', onclick: () => { close(); it.onclick(); } },
      h('span', {}, it.label), it.accel ? h('span', { class: 'accel' }, it.accel) : null);
  }));
  document.body.append(pop);
  const r = anchor.getBoundingClientRect();
  const w = pop.offsetWidth;
  pop.style.top = `${r.bottom + 6}px`;
  pop.style.left = `${Math.max(8, Math.min(window.innerWidth - w - 8, r.right - w))}px`;
  setTimeout(() => {
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('keydown', esc, true);
  });
  pop.querySelector('button')?.focus();
  return close;
}

export function copyText(text) {
  const done = () => toast('Copied to clipboard');
  if (navigator.clipboard?.writeText) return navigator.clipboard.writeText(text).then(done);
  const ta = h('textarea', {}, text);
  document.body.append(ta);
  ta.select();
  document.execCommand('copy');
  ta.remove();
  done();
  return Promise.resolve();
}

// --- Adwaita rows -----------------------------------------------------------

export function group(title, children, { description, suffix, footer } = {}) {
  return h('div', { class: 'group' },
    title || suffix ? h('div', { class: 'group-title' }, h('span', {}, title || ''), suffix || null) : null,
    description ? h('div', { class: 'group-desc' }, description) : null,
    h('div', { class: 'boxed-list' }, children),
    footer ? h('div', { class: 'group-footer' }, footer) : null);
}

export function row(title, suffix, { subtitle, onclick, prefix, cls = '', label = false } = {}) {
  // Only rows wrapping a single control are <label>s (clicking the row toggles it).
  return h(label && !onclick ? 'label' : 'div', { class: `row-item ${onclick ? 'activatable' : ''} ${cls}`, onclick, role: onclick ? 'button' : null, tabindex: onclick ? 0 : null },
    prefix || null,
    h('div', { class: 'row-text' }, h('div', { class: 'row-title' }, title), subtitle ? h('div', { class: 'row-subtitle' }, spanned(subtitle)) : null),
    suffix != null ? h('div', { class: 'row-suffix' }, suffix) : null);
}

// Wrap loose strings so each subtitle part is its own flex item (gap applies).
function spanned(parts) {
  return Array.isArray(parts) ? parts.flat(Infinity).filter((p) => p != null && p !== false && p !== '').map((p) => (p instanceof Node ? p : h('span', {}, p))) : parts;
}

export function switchRow(title, value, onchange, opts = {}) {
  return row(title, h('input', { type: 'checkbox', class: 'switch', checked: value, onchange: (e) => onchange(e.target.checked) }), { label: true, ...opts });
}

export function comboRow(title, value, options, onchange, opts = {}) {
  return row(title, h('select', { class: 'dropdown', onchange: (e) => onchange(e.target.value) },
    Object.entries(options).map(([k, v]) => h('option', { value: k, selected: String(k) === String(value) }, v))), { label: true, ...opts });
}

/** Slider row like Focus Timer's duration rows: title + value on top, slider below. */
export function sliderRow(title, value, { min, max, step = 1, format, onchange }) {
  const label = h('span', { class: 'dim' }, format(value));
  const input = h('input', { type: 'range', class: 'slider', min, max, step, value });
  const paint = () => input.style.setProperty('--fill', `${((input.value - min) / (max - min)) * 100}%`);
  input.addEventListener('input', () => { label.textContent = format(Number(input.value)); paint(); });
  input.addEventListener('change', () => onchange(Number(input.value)));
  paint();
  return h('div', { class: 'row-item slider' }, h('div', { class: 'row-head' }, h('span', {}, title), label), input);
}

export function spinRow(title, value, { min, max, step = 1, onchange, subtitle }) {
  const input = h('input', { class: 'spin-value', type: 'number', min, max, step, value, 'aria-label': title });
  const set = (v) => {
    const clamped = Math.min(max, Math.max(min, Math.round(v / step) * step));
    input.value = clamped;
    onchange(clamped);
  };
  input.addEventListener('change', () => set(Number(input.value)));
  return row(title, [
    input,
    h('button', { class: 'circular', 'aria-label': 'Decrease', onclick: (e) => { e.preventDefault(); set(Number(input.value) - step); } }, icon('remove')),
    h('button', { class: 'circular', 'aria-label': 'Increase', onclick: (e) => { e.preventDefault(); set(Number(input.value) + step); } }, icon('add')),
  ], { subtitle });
}

export const PHASE_TITLES = { pomodoro: 'Pomodoro', short_break: 'Short Break', long_break: 'Long Break' };

export const SUBJECT_COLORS = ['#3584e4', '#2190a4', '#3a944a', '#c88800', '#ed5b00', '#e62d42', '#d56199', '#9141ac', '#6f8396'];

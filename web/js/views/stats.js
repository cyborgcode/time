// Stats in the Focus Timer style: day (hour bars), week (day bars), month
// (calendar bubbles), each with a 2×2 summary grid. Extras for students
// (goal, streak, subjects, log) sit underneath.

import { api, store, loadSubjects, loadTasks, subjectById, taskById } from '../ctx.js';
import { h, clear, toast, icon, iconButton, fmtHM, fmtTime, isoDate, addDays, parseDate, isoWeek, group, row, confirmDialog, PHASE_TITLES } from '../ui.js';

let root = null;
const view = { range: 'day', anchor: new Date() };

export async function renderStats(el) {
  root = el;
  if (!store.subjects.length) await loadSubjects().catch(() => {});
  if (!store.tasks.length) await loadTasks().catch(() => {});
  await draw();
}

export function statsMounted() {
  return root && root.isConnected && root.querySelector('.stats-page');
}

const weekStart = () => store.settings?.week_start ?? 1;

function bounds() {
  const a = new Date(view.anchor);
  if (view.range === 'day') return [a, a];
  if (view.range === 'week') {
    const from = addDays(a, -((a.getDay() - weekStart() + 7) % 7));
    return [from, addDays(from, 6)];
  }
  return [new Date(a.getFullYear(), a.getMonth(), 1), new Date(a.getFullYear(), a.getMonth() + 1, 0)];
}

function shift(dir) {
  const a = new Date(view.anchor);
  if (view.range === 'day') a.setDate(a.getDate() + dir);
  else if (view.range === 'week') a.setDate(a.getDate() + 7 * dir);
  else a.setMonth(a.getMonth() + dir, 1);
  view.anchor = a;
  draw();
}

function zoomOut() {
  view.range = view.range === 'day' ? 'week' : 'month';
  draw();
}

function openDay(dateStr) {
  view.range = 'day';
  view.anchor = parseDate(dateStr);
  draw();
}

function heading(from, to) {
  if (view.range === 'day') return [from.toLocaleDateString([], { day: 'numeric', month: 'long' }), from.toLocaleDateString([], { weekday: 'long' })];
  if (view.range === 'week') {
    const sameMonth = from.getMonth() === to.getMonth();
    return [`Week ${isoWeek(addDays(from, 3))}`, `${from.toLocaleDateString([], sameMonth ? { day: 'numeric' } : { day: 'numeric', month: 'long' })} – ${to.toLocaleDateString([], { day: 'numeric', month: 'long' })}`];
  }
  const sameYear = from.getFullYear() === new Date().getFullYear();
  return [from.toLocaleDateString([], { month: 'long' }), sameYear ? '' : String(from.getFullYear())];
}

let drawToken = 0;

/** Show the last known numbers instantly, then the fresh ones. */
export async function draw() {
  if (!root) return;
  const token = ++drawToken;
  const [from, to] = bounds();
  const qs = `from=${isoDate(from)}&to=${isoDate(to)}`;
  const day = view.range === 'day';
  const cachedData = api.cached(`/api/stats?${qs}`);
  const cachedBlocks = day ? api.cached(`/api/blocks?${qs}`) : null;
  let shown = null;
  if (cachedData && (!day || cachedBlocks)) {
    shown = JSON.stringify([cachedData.report, cachedBlocks]);
    render(from, to, cachedData, cachedBlocks?.blocks ?? null);
  }
  try {
    const [data, blocks] = await Promise.all([
      api.get(`/api/stats?${qs}`),
      day ? api.get(`/api/blocks?${qs}`) : null,
    ]);
    if (token !== drawToken || !statsMounted() && shown) return; // the user moved on
    if (JSON.stringify([data.report, blocks]) !== shown) render(from, to, data, blocks?.blocks ?? null);
  } catch (e) {
    if (!shown && token === drawToken) {
      clear(root, h('div', { class: 'page' }, h('div', { class: 'status-page' }, h('h2', {}, 'Stats unavailable'), e.message)));
    }
  }
}

function render(from, to, data, blocks) {
  const r = data.report;
  const today = data.today;
  const [title, sub] = heading(from, to);
  const atPresent = isoDate(to) >= today;

  let chart;
  if (view.range === 'day') chart = dayChart(r);
  else if (view.range === 'week') chart = weekChart(r, today);
  else chart = monthCalendar(r, from, today);

  const total = r.total_focus_ms + r.total_break_ms;
  const ratio = total ? Math.round((r.total_break_ms / total) * 100) : 0;

  clear(root,
    h('div', { class: 'page stats-page' },
      h('div', { class: 'stats-head' },
        h('div', {}, h('h1', {}, title), sub ? h('div', { class: 'sub' }, sub) : null),
        h('div', { class: 'stats-nav' },
          view.range !== 'month' ? iconButton('up', view.range === 'day' ? 'Show week' : 'Show month', zoomOut) : null,
          iconButton('back', 'Previous', () => shift(-1)),
          h('button', { class: 'icon', title: 'Next', 'aria-label': 'Next', disabled: atPresent, onclick: () => shift(1) }, icon('next')))),
      chart,
      h('div', { class: 'stat-grid' },
        stat('Pomodoro', fmtHM(r.total_focus_ms)),
        stat('Breaks', fmtHM(r.total_break_ms)),
        stat('Interruptions', r.interruptions),
        stat('Break Ratio', `${ratio}%`)),
      extras(data, r, blocks),
    ));
}

function stat(label, value) {
  return h('div', {}, h('div', { class: 'label' }, label), h('div', { class: 'value' }, value));
}

// --- charts -------------------------------------------------------------------

function niceMax(ms, unitMs) {
  const steps = [1, 2, 3, 4, 5, 6, 8, 10, 12, 16, 20, 24];
  const units = ms / unitMs;
  return (steps.find((s) => s * 3 >= units) ?? Math.ceil(units / 3)) * 3 * unitMs;
}

function barChart(cols, { max, yLabels }) {
  const plot = h('div', { class: 'plot' },
    h('div', { class: 'grid' }, yLabels.map(() => h('span'))),
    cols.map((c) => h('div', { class: `col ${c.onclick ? 'clickable' : ''} ${c.today ? 'today' : ''}`, title: c.title, onclick: c.onclick },
      c.back > 0 ? h('div', { class: 'back', style: { height: `${Math.max(6, (c.back / max) * 100)}%` } }) : null,
      c.front > 0 ? h('div', { class: 'front', style: { height: `${Math.max(6, (c.front / max) * 100)}%` } }) : null)));
  return h('div', { class: 'chart' },
    h('div', { class: 'y-axis' }, yLabels.slice().reverse().map((l) => h('span', {}, l))),
    plot,
    h('div', { class: 'x-axis' }, cols.map((c) => h('span', {}, c.label))));
}

function dayChart(r) {
  const totals = r.hours.map((f, i) => f + r.break_hours[i]);
  let first = totals.findIndex((v) => v > 0);
  let last = 23 - [...totals].reverse().findIndex((v) => v > 0);
  if (first < 0) return h('div', { class: 'chart-empty' }, 'No pomodoros on this day');
  // Show at least 8 hours, starting on an even hour so labels line up.
  first = Math.max(0, Math.min(first, 16) - (Math.min(first, 16) % 2));
  last = Math.min(23, Math.max(last, first + 7));
  const max = 60 * 60000;
  const cols = [];
  for (let hr = first; hr <= last; hr++) {
    cols.push({
      label: hr % 2 === 0 ? `${hr}:00` : '',
      front: r.hours[hr],
      back: totals[hr],
      title: `${hr}:00 — focus ${fmtHM(r.hours[hr])}, breaks ${fmtHM(r.break_hours[hr])}`,
    });
  }
  return barChart(cols, { max, yLabels: ['0m', '20m', '40m', '60m'] });
}

function weekChart(r, today) {
  const peak = Math.max(...r.days.map((d) => d.focus_ms + d.break_ms), 60 * 60000);
  const max = niceMax(peak, 3600000);
  const step = max / 3;
  const fmt = (v) => (v % 3600000 === 0 ? `${v / 3600000}h` : fmtHM(v));
  const cols = r.days.map((d) => ({
    label: parseDate(d.date).toLocaleDateString([], { weekday: 'short' }),
    front: d.focus_ms,
    back: d.focus_ms + d.break_ms,
    today: d.date === today,
    title: `${parseDate(d.date).toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long' })} — ${fmtHM(d.focus_ms)}`,
    onclick: () => openDay(d.date),
  }));
  return barChart(cols, { max, yLabels: [0, step, 2 * step, max].map((v) => (v === 0 ? '0h' : fmt(v))) });
}

function monthCalendar(r, from, today) {
  const ws = weekStart();
  const byDate = new Map(r.days.map((d) => [d.date, d]));
  const peak = Math.max(...r.days.map((d) => d.focus_ms), 1);
  const scale = Math.max(peak, (store.settings?.daily_goal_mins || 240) * 60000);
  const cells = [h('span')];
  for (let i = 0; i < 7; i++) cells.push(h('span', { class: 'wd' }, new Date(2024, 0, 7 + ((ws + i) % 7)).toLocaleDateString([], { weekday: 'short' })));
  const lead = (from.getDay() - ws + 7) % 7;
  let d = addDays(from, -lead);
  const month = from.getMonth();
  while (d.getMonth() === month || addDays(d, 0) < from) {
    cells.push(h('span', { class: 'wk' }, isoWeek(addDays(d, 3))));
    for (let i = 0; i < 7; i++, d = addDays(d, 1)) {
      const key = isoDate(d);
      if (d.getMonth() !== month) {
        cells.push(h('span'));
        continue;
      }
      const stat = byDate.get(key);
      const ms = stat?.focus_ms || 0;
      const future = key > today;
      const size = future ? 30 : ms > 0 ? Math.round(12 + 22 * Math.sqrt(ms / scale)) : 6;
      const cls = future ? 'future' : ms > 0 ? '' : 'zero';
      cells.push(h('button', {
        class: 'day', title: `${parseDate(key).toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long' })}${future ? '' : ` — ${fmtHM(ms)}`}`,
        disabled: future, onclick: () => openDay(key),
      }, h('span', { class: `bubble ${cls} ${key === today ? 'today' : ''}`, style: { width: `${size}px`, height: `${size}px` } })));
    }
  }
  return h('div', { class: 'calendar' }, cells);
}

// --- extras: goal, streak, subjects, log ----------------------------------------

function extras(data, r, blocks) {
  const goal = data.goal_ms;
  const parts = [];
  const todayPct = goal ? Math.min(100, Math.round((data.today_focus_ms / goal) * 100)) : 0;
  parts.push(group('Progress', [
    goal ? row('Daily goal', h('span', {}, `${fmtHM(data.today_focus_ms)} / ${fmtHM(goal)}`), {
      subtitle: h('div', { class: 'progress', style: { width: '100%' } }, h('i', { style: { width: `${todayPct}%` } })),
    }) : null,
    row('Streak', `${data.streak.current} day${data.streak.current === 1 ? '' : 's'}`, { subtitle: `Days in a row reaching your goal · best ${data.streak.best}` }),
    row('Pomodoros completed', String(r.pomodoros), { subtitle: r.started_pomodoros ? `${Math.round(r.completion_rate * 100)}% of the ones you started` : null }),
    view.range !== 'day' && r.total_focus_ms ? row('Best focus hours', bestHours(r.hours)) : null,
  ]));
  if (r.subjects.length) {
    parts.push(group('Subjects', r.subjects.map((s) => {
      const subj = subjectById(s.subject_id);
      const pct = r.total_focus_ms ? (s.focus_ms / r.total_focus_ms) * 100 : 0;
      return row(subj?.name || 'No subject', fmtHM(s.focus_ms), {
        prefix: h('span', { class: 'dot', style: { background: subj?.color || 'var(--faint)' } }),
        subtitle: h('div', { class: 'progress', style: { width: '100%' } }, h('i', { style: { width: `${pct}%`, background: subj?.color || 'var(--faint)' } })),
      });
    })));
  }
  if (blocks && blocks.length) {
    const faces = ['', '😫', '😕', '😐', '🙂', '🤩'];
    parts.push(group('Log', blocks.slice().reverse().map((b) => {
      const subj = subjectById(b.subject_id);
      const task = taskById(b.task_id);
      return row(`${PHASE_TITLES[b.phase]} · ${fmtHM(b.focus_ms)}${b.completed ? '' : ' (partial)'}`, [
        b.rating ? h('span', { title: `Focus ${b.rating}/5` }, faces[b.rating]) : null,
        h('button', { class: 'icon', title: 'Remove from history', 'aria-label': 'Remove', onclick: async () => {
          if (await confirmDialog('Remove Entry?', 'It will no longer count in your stats.', 'Remove')) {
            await api.del(`/api/blocks/${b.id}`).catch((e) => toast(e.message));
            draw();
          }
        } }, icon('trash')),
      ], {
        subtitle: [
          `${fmtTime(b.started_at)} – ${fmtTime(b.ended_at)}`,
          subj ? h('span', { class: 'tag' }, h('span', { class: 'dot', style: { background: subj.color } }), subj.name) : null,
          task ? task.title : null,
          b.note ? `“${b.note}”` : null,
        ],
      });
    })));
  }
  parts.push(h('div', { class: 'row center', style: { gap: '8px', marginTop: '4px' } },
    h('button', { onclick: () => download('/api/export/blocks.csv', 'kairos-sessions.csv') }, 'Export CSV'),
    h('button', { onclick: () => download('/api/export/all.json', 'kairos-export.json') }, 'Export All')));
  return h('div', { class: 'stats-extra' }, parts);
}

function bestHours(hours) {
  let best = 0;
  let at = 0;
  for (let i = 0; i < 24; i++) {
    const v = hours[i] + hours[(i + 1) % 24];
    if (v > best) { best = v; at = i; }
  }
  const f = (hr) => new Date(2000, 0, 1, hr).toLocaleTimeString([], { hour: 'numeric' });
  return `${f(at)} – ${f((at + 2) % 24)}`;
}

async function download(path, filename) {
  try {
    const res = await fetch(path, { headers: { Authorization: `Bearer ${api.token}` } });
    if (!res.ok) throw new Error(res.statusText);
    const url = URL.createObjectURL(await res.blob());
    const a = h('a', { href: url, download: filename });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (e) {
    toast(`Export failed: ${e.message}`);
  }
}

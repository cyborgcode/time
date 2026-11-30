// Exams & deadlines: countdowns with a study-hours target.

import { api, store, loadExams, loadSubjects, subjectById } from '../ctx.js';
import { h, clear, toast, dialog, confirmDialog, group, row, fmtHours, fmtDay, daysBetween, parseDate, isoDate, addDays } from '../ui.js';

let root = null;

export async function renderExams(el) {
  root = el;
  clear(root, h('div', { class: 'page wide' }, h('p', { class: 'dim center' }, 'Loading…')));
  await Promise.all([loadExams(), store.subjects.length ? null : loadSubjects()]).catch((e) => toast(e.message));
  draw();
}

export function examsMounted() {
  return root && root.isConnected && root.querySelector('.exams-page');
}

export function draw() {
  if (!root) return;
  const today = new Date();
  const upcoming = store.exams.filter((e) => daysBetween(today, parseDate(e.date)) >= 0);
  const past = store.exams.filter((e) => daysBetween(today, parseDate(e.date)) < 0).reverse();
  clear(root,
    h('div', { class: 'page wide exams-page' },
      group('Upcoming', upcoming.length ? upcoming.map(examRow) : [row('No upcoming exams', null, { subtitle: 'Add one to get a countdown and a daily study target.' })], {
        description: 'Focus time on the exam’s subject counts toward its target from the day you add it.',
        suffix: h('button', { class: 'suggested', onclick: () => editExam() }, 'Add…'),
      }),
      past.length ? group('Past', past.map(examRow)) : null,
    ));
}

function examRow(e) {
  const subj = subjectById(e.subject_id);
  const days = daysBetween(new Date(), parseDate(e.date));
  const doneH = e.focus_ms / 3600000;
  const leftH = Math.max(0, e.target_hours - doneH);
  const perDay = days > 0 ? leftH / days : leftH;
  const pct = e.target_hours > 0 ? Math.min(100, (doneH / e.target_hours) * 100) : 0;
  const when = days < 0 ? 'Done' : days === 0 ? 'Today' : days === 1 ? 'Tomorrow' : `${days} days`;
  return row(e.title, h('strong', { style: { color: days >= 0 && days <= 3 ? 'var(--warning)' : 'var(--fg)' } }, when), {
    prefix: h('span', { class: 'dot', style: { background: subj?.color || 'var(--faint)' } }),
    onclick: () => editExam(e),
    subtitle: [
      fmtDay(e.date, { weekday: 'short', day: 'numeric', month: 'short' }),
      subj?.name,
      e.target_hours > 0 ? `${fmtHours(e.focus_ms)} of ${e.target_hours} h` : `${fmtHours(e.focus_ms)} studied`,
      days >= 0 && leftH > 0 && e.target_hours > 0 ? `≈ ${perDay >= 1 ? `${perDay.toFixed(1)} h` : `${Math.ceil(perDay * 60)} min`} a day` : null,
      e.target_hours > 0 ? h('div', { class: 'progress', style: { width: '100%' } }, h('i', { style: { width: `${pct}%`, background: subj?.color } })) : null,
    ],
  });
}

async function editExam(e) {
  const title = h('input', { class: 'text', value: e?.title || '', placeholder: 'e.g. Calculus midterm', maxlength: 120 });
  const date = h('input', { class: 'text', type: 'date', value: e?.date || isoDate(addDays(new Date(), 14)) });
  const subject = h('select', { class: 'text' }, h('option', { value: '' }, 'All subjects'),
    store.subjects.filter((s) => !s.archived || s.id === e?.subject_id).map((s) => h('option', { value: s.id, selected: s.id === e?.subject_id }, s.name)));
  const target = h('input', { class: 'text', type: 'number', min: 0, max: 2000, step: 0.5, value: e?.target_hours ?? 10 });
  const field = (label, input) => h('label', { class: 'stack', style: { gap: '6px' } }, h('span', { class: 'caption' }, label), input);
  const actions = [{ label: e ? 'Save' : 'Add', style: 'suggested', value: () => 'save' }];
  if (e) actions.unshift({ label: 'Delete', style: 'destructive-text', value: () => 'delete' });
  const r = await dialog(e ? 'Exam' : 'New Exam', h('div', { class: 'stack' }, field('Title', title), field('Date', date), field('Subject', subject), field('Study target (hours)', target)), actions);
  try {
    if (r === 'delete') {
      if (!(await confirmDialog('Delete Exam?', `“${e.title}” will be removed.`))) return;
      await api.del(`/api/exams/${e.id}`);
    } else if (r === 'save') {
      const body = { title: title.value, date: date.value, subject_id: subject.value || null, target_hours: Number(target.value) || 0 };
      if (e) await api.patch(`/api/exams/${e.id}`, body);
      else await api.post('/api/exams', body);
    } else return;
    await loadExams();
    draw();
  } catch (err) {
    toast(err.message);
  }
}

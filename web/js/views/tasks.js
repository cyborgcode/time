// Tasks (with pomodoro estimates), subjects and the distraction inbox.

import { api, store, loadTasks, loadSubjects, loadDistractions, subjectById } from '../ctx.js';
import { h, clear, toast, dialog, confirmDialog, icon, iconButton, group, row, fmtHM, daysBetween, parseDate, fmtDay, SUBJECT_COLORS } from '../ui.js';

let root = null;

export async function renderTasks(el) {
  root = el;
  clear(root, h('div', { class: 'page wide' }, h('p', { class: 'dim center' }, 'Loading…')));
  await Promise.all([loadTasks(), loadSubjects(), loadDistractions()]).catch((e) => toast(e.message));
  draw();
}

export function tasksMounted() {
  return root && root.isConnected && root.querySelector('.tasks-page');
}

export function draw() {
  if (!root) return;
  const open = store.tasks.filter((t) => !t.done);
  const done = store.tasks.filter((t) => t.done);
  const inbox = store.distractions.filter((d) => !d.resolved);
  const left = open.reduce((a, t) => a + Math.max(0, t.estimate - t.pomodoros), 0);

  const title = h('input', { class: 'entry', placeholder: 'New task…', maxlength: 200, 'aria-label': 'New task' });
  const subject = h('select', { class: 'dropdown', 'aria-label': 'Subject' }, h('option', { value: '' }, 'No subject'),
    store.subjects.filter((s) => !s.archived).map((s) => h('option', { value: s.id, selected: s.id === api.snapshot?.state.subject_id }, s.name)));
  const add = async (e) => {
    e.preventDefault();
    if (!title.value.trim()) return;
    try {
      await api.post('/api/tasks', { title: title.value, subject_id: subject.value || null, estimate: 1 });
      await loadTasks();
      draw();
      root.querySelector('.entry')?.focus();
    } catch (err) {
      toast(err.message);
    }
  };

  clear(root,
    h('div', { class: 'page wide tasks-page' },
      h('form', { onsubmit: add }, group(null, [h('div', { class: 'row-item' }, icon('add'), title, subject, h('button', { class: 'suggested' }, 'Add'))])),
      group(open.length ? `To Do · ${left} pomodoro${left === 1 ? '' : 's'} left` : 'To Do',
        open.length ? open.map(taskRow) : [row('Nothing planned', null, { subtitle: 'Add what you want to study today.' })]),
      inbox.length ? group('Inbox', inbox.map(distractionRow), { description: 'Thoughts you noted during focus. Turn them into tasks, or let them go.' }) : null,
      group('Subjects', store.subjects.length ? store.subjects.map(subjectRow) : [row('No subjects yet', null, { subtitle: 'Add your courses to see where your time goes.' })], {
        suffix: h('button', { onclick: async () => { if (await subjectDialog()) { await loadSubjects(); draw(); } } }, 'Add…'),
      }),
      done.length ? group('Completed Recently', done.map(taskRow)) : null,
    ));
}

function dueBadge(due) {
  if (!due) return null;
  const days = daysBetween(new Date(), parseDate(due));
  const text = days < 0 ? `${-days} d late` : days === 0 ? 'Due today' : days === 1 ? 'Due tomorrow' : `Due ${fmtDay(due, days < 7 ? { weekday: 'long' } : { day: 'numeric', month: 'short' })}`;
  return h('span', { class: `badge ${days < 0 ? 'late' : days <= 1 ? 'warn' : ''}` }, text);
}

function taskRow(t) {
  const subj = subjectById(t.subject_id);
  const focused = api.snapshot?.state.task_id === t.id;
  const check = h('input', {
    type: 'checkbox', class: 'check', checked: t.done, 'aria-label': 'Done',
    onclick: (e) => e.stopPropagation(),
    onchange: async (e) => {
      try {
        await api.patch(`/api/tasks/${t.id}`, { done: e.target.checked });
        if (e.target.checked) toast('Task completed');
        await loadTasks();
        draw();
      } catch (err) { toast(err.message); }
    },
  });
  const focusBtn = !t.done && h('button', {
    class: focused ? 'circular suggested' : 'circular', title: focused ? 'Focusing on this task' : 'Focus on this task', 'aria-label': 'Focus on this task',
    onclick: async (e) => {
      e.stopPropagation();
      await api.command({ action: 'set_focus', subject_id: t.subject_id, task_id: t.id });
      const st = api.snapshot?.state;
      if (st && (st.status === 'stopped' || (st.status === 'waiting' && st.phase === 'pomodoro'))) await api.command({ action: 'start' });
      location.hash = '#/timer';
    },
  }, icon('play'));
  return row(t.title, focusBtn, {
    cls: `${t.done ? 'done' : ''} ${focused ? 'focused' : ''}`,
    prefix: check,
    onclick: () => editTask(t),
    subtitle: [
      subj ? h('span', { class: 'tag' }, h('span', { class: 'dot', style: { background: subj.color } }), subj.name) : null,
      `${t.pomodoros} / ${t.estimate} pomodoros`,
      t.focus_ms ? fmtHM(t.focus_ms) : null,
      dueBadge(t.due),
    ],
  });
}

async function editTask(t) {
  const title = h('input', { class: 'text', value: t.title, maxlength: 200 });
  const subject = h('select', { class: 'text' }, h('option', { value: '' }, 'No subject'),
    store.subjects.filter((s) => !s.archived || s.id === t.subject_id).map((s) => h('option', { value: s.id, selected: s.id === t.subject_id }, s.name)));
  const estimate = h('input', { class: 'text', type: 'number', min: 0, max: 50, value: t.estimate });
  const due = h('input', { class: 'text', type: 'date', value: t.due || '' });
  const notes = h('textarea', { class: 'text', rows: 3, placeholder: 'Notes', maxlength: 4000 }, t.notes);
  const field = (label, input) => h('label', { class: 'stack', style: { gap: '6px' } }, h('span', { class: 'caption' }, label), input);
  const r = await dialog('Task', h('div', { class: 'stack' }, field('Title', title), field('Subject', subject),
    h('div', { class: 'row', style: { gap: '12px' } }, h('div', { class: 'grow' }, field('Estimated pomodoros', estimate)), h('div', { class: 'grow' }, field('Due', due))),
    field('Notes', notes)), [
    { label: 'Delete', style: 'destructive-text', value: () => 'delete' },
    { label: 'Save', style: 'suggested', value: () => 'save' },
  ]);
  try {
    if (r === 'delete') {
      if (!(await confirmDialog('Delete Task?', `“${t.title}” will be removed. Its focus time stays in your stats.`))) return;
      await api.del(`/api/tasks/${t.id}`);
    } else if (r === 'save') {
      await api.patch(`/api/tasks/${t.id}`, { title: title.value, subject_id: subject.value || null, estimate: Number(estimate.value) || 0, due: due.value || null, notes: notes.value });
    } else return;
    await loadTasks();
    draw();
  } catch (err) {
    toast(err.message);
  }
}

function distractionRow(d) {
  return row(d.text, [
    h('button', { onclick: async () => {
      await api.post('/api/tasks', { title: d.text, estimate: 1 });
      await api.patch(`/api/distractions/${d.id}`, { resolved: true });
      await Promise.all([loadTasks(), loadDistractions()]);
      draw();
    } }, 'Make Task'),
    iconButton('check', 'Dismiss', async () => {
      await api.patch(`/api/distractions/${d.id}`, { resolved: true });
      await loadDistractions();
      draw();
    }),
  ], { subtitle: new Date(d.created_at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) });
}

function subjectRow(s) {
  return row(s.name, icon('next'), {
    prefix: h('span', { class: 'dot', style: { background: s.color } }),
    subtitle: s.archived ? 'Archived' : null,
    onclick: async () => { if (await subjectDialog(s)) { await Promise.all([loadSubjects(), loadTasks()]); draw(); } },
  });
}

export async function subjectDialog(existing) {
  const name = h('input', { class: 'text', value: existing?.name || '', placeholder: 'e.g. Linear Algebra', maxlength: 60 });
  let color = existing?.color || SUBJECT_COLORS[store.subjects.length % SUBJECT_COLORS.length];
  const swatches = h('div', { class: 'swatches' }, SUBJECT_COLORS.map((c) => h('button', {
    type: 'button', class: `swatch ${c === color ? 'on' : ''}`, style: { background: c }, 'aria-label': c,
    onclick: (e) => { color = c; swatches.querySelectorAll('.swatch').forEach((x) => x.classList.toggle('on', x === e.currentTarget)); },
  })));
  const archived = h('input', { type: 'checkbox', class: 'switch', checked: existing?.archived });
  const actions = [{ label: existing ? 'Save' : 'Add', style: 'suggested', value: () => 'save' }];
  if (existing) actions.unshift({ label: 'Delete', style: 'destructive-text', value: () => 'delete' });
  const r = await dialog(existing ? 'Subject' : 'New Subject', h('div', { class: 'stack' }, name, swatches,
    existing ? h('label', { class: 'row between' }, 'Archived', archived) : null), actions);
  try {
    if (r === 'delete') {
      if (!(await confirmDialog('Delete Subject?', 'Tasks and exams keep existing without a subject.'))) return null;
      await api.del(`/api/subjects/${existing.id}`);
      return existing;
    }
    if (r !== 'save') return null;
    if (existing) return await api.patch(`/api/subjects/${existing.id}`, { name: name.value, color, archived: archived.checked });
    return await api.post('/api/subjects', { name: name.value, color });
  } catch (err) {
    toast(err.message);
    return null;
  }
}

export async function noteDistraction() {
  const text = h('input', { class: 'text', placeholder: 'What popped into your head?', maxlength: 500 });
  const r = await dialog('Note a Distraction', h('div', { class: 'stack' }, text,
    h('p', { class: 'caption' }, 'Write it down and get back to work — it waits in your Tasks inbox.')),
  [{ label: 'Save', style: 'suggested', value: () => text.value.trim() }]);
  if (!r) return;
  try {
    await api.post('/api/distractions', { text: r });
    toast('Saved to your inbox');
  } catch (e) {
    toast(e.message);
  }
}

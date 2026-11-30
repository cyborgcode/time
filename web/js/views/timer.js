// Timer page and compact view, laid out like Focus Timer.

import { api, store, prefs, timing, isInfinite, sessionTotals, sound } from '../ctx.js';
import { h, svg, clear, icon, fmtClock, PHASE_TITLES, dialog, toast } from '../ui.js';

// Every mounted timer (main page, compact page, pop-out window).
const instances = new Set();

const R = 160; // ring radius in a 340×340 viewBox
const C = 2 * Math.PI * R;

export function renderTimer(root) {
  const bar = svg('circle', {
    cx: 170, cy: 170, r: R, class: 'ring-bar', fill: 'none', 'stroke-width': 5,
    'stroke-dasharray': C, 'stroke-dashoffset': 0, transform: 'rotate(-90 170 170)', 'stroke-linecap': 'round',
  });
  const refs = {
    root,
    compact: false,
    title: h('h1', { class: 'timer-title' }),
    time: h('div', { class: 'time' }),
    caption: h('div', { class: 'state-caption' }),
    bars: h('div', { class: 'session-bars' }),
    bar,
    controls: h('div', { class: 'timer-controls' }),
    hint: h('div', { class: 'kbd-hint' }),
    key: null,
  };
  clear(root,
    h('div', { class: 'page timer-page' },
      refs.title,
      h('div', { class: 'dial' },
        svg('svg', { viewBox: '0 0 340 340' }, svg('circle', { cx: 170, cy: 170, r: R, class: 'ring-track', fill: 'none', 'stroke-width': 5 }), bar),
        // The time sits exactly in the middle of the ring; the session bars and
        // the caption hang below it without pushing it up.
        h('div', { class: 'dial-center' }, refs.time, h('div', { class: 'dial-under' }, refs.bars, refs.caption))),
      refs.controls,
      refs.hint, // keyboard shortcuts, shown on computers
    ));
  instances.add(refs);
  update(refs, true);
}

export function renderCompact(root, { popout } = {}) {
  const refs = {
    root,
    compact: true,
    title: h('div', { class: 'phase' }),
    time: h('div', { class: 'time' }),
    progress: h('i'),
    controls: h('div', { class: 'compact-controls' }),
    key: null,
  };
  clear(root,
    h('div', { class: 'compact-wrap' },
      h('div', { class: 'compact-card' },
        h('div', { class: 'compact-main' },
          h('div', { class: 'compact-head' }, refs.title, refs.time),
          h('div', { class: 'compact-progress' }, refs.progress),
          refs.controls),
        h('div', { class: 'compact-side' },
          h('button', { class: 'icon', title: 'Leave compact view', onclick: popout || (() => { location.hash = '#/timer'; }) }, icon('expand'))))));
  instances.add(refs);
  update(refs, true);
}

export function timerMounted() {
  for (const r of instances) if (!r.root.isConnected) instances.delete(r);
  return instances.size > 0;
}

function cmd(action, extra = {}) {
  return (e) => {
    e?.preventDefault();
    sound.unlock();
    api.command({ action, ...extra }).catch((err) => toast(err.message));
  };
}

/** Called 4×/s and on every state change. */
export function tickTimer(force = false) {
  if (!timerMounted() || !api.snapshot) return;
  for (const refs of instances) update(refs, force);
}

function update(refs, force) {
  if (!api.snapshot) return;
  const snap = api.snapshot;
  const s = snap.state;
  const t = timing(snap);
  const infinite = isInfinite(snap);
  refs.time.classList.toggle('paused', s.status === 'paused');

  if (infinite) {
    // Big number: the stopwatch that is running (work or break).
    const tot = sessionTotals(snap, t);
    const onBreak = s.phase !== 'pomodoro' && s.status !== 'stopped';
    const shown = onBreak ? tot.rest : tot.active;
    refs.time.textContent = fmtClock(shown);
    if (!refs.compact) {
      const share = tot.total ? Math.round((tot.active / tot.total) * 100) : 100;
      refs.caption.textContent = onBreak ? `Active ${fmtClock(tot.active)}`
        : tot.rest ? `Break ${fmtClock(tot.rest)} · ${share}% active` : '';
    }
    // The stroke sweeps round once a minute, like a stopwatch hand: it draws
    // itself clockwise from 12 o'clock, then its tail follows it round.
    const laps = s.status === 'stopped' ? null : shown / LAP_MS;
    setStroke(refs, laps, `${s.status === 'stopped' ? 'stopped' : s.phase}`);
  } else {
    // The dark arc shows the time that is left; it starts full at 12 o'clock.
    refs.time.textContent = fmtClock(t.display);
    const left = s.status === 'stopped' ? 1 : 1 - t.progress;
    if (refs.compact) refs.progress.style.width = `${(s.status === 'stopped' ? 0 : t.progress) * 100}%`;
    else {
      refs.bar.classList.remove('lap');
      setRing(refs, C * (1 - Math.max(0, Math.min(1, left))), 'countdown', false);
    }
  }

  const key = `${infinite}|${s.status}|${s.phase}|${s.version}|${snap.cycles}|${s.open_ended}`;
  if (!force && key === refs.key) {
    if (!refs.compact) updateBars(refs, snap, t);
    return;
  }
  refs.key = key;
  renderStatic(refs, snap, t);
}

function renderStatic(refs, snap, t) {
  const s = snap.state;
  document.body.dataset.phase = s.phase;
  document.body.dataset.status = s.status;
  if (isInfinite(snap)) return renderInfinite(refs, snap);
  const flow = s.open_ended && s.phase === 'pomodoro';
  refs.title.textContent = flow ? 'Flow' : PHASE_TITLES[s.phase];

  const mainIcon = s.status === 'running' ? 'pause' : 'play';
  const mainTitle = { stopped: 'Start', waiting: s.phase === 'pomodoro' ? 'Start Pomodoro' : 'Start Break', running: 'Pause', paused: 'Resume' }[s.status];
  const mainAction = { stopped: 'start', waiting: 'start', running: 'pause', paused: 'resume' }[s.status];
  const active = s.status === 'running' || s.status === 'paused';
  const rewind = h('button', {
    class: refs.compact ? 'icon' : 'side', title: 'Rewind 1 minute', 'aria-label': 'Rewind 1 minute', disabled: !active,
    onclick: cmd('rewind', { ms: 60000 }),
  }, h('span', { class: 'rewind-icon' }, icon('rewind', refs.compact ? '' : 'lg'), refs.compact ? null : h('small', {}, '60')));
  const skipTitle = s.phase === 'pomodoro' ? (flow ? 'Take a Break' : 'Skip to Break') : 'Skip Break';
  const main = h('button', { class: refs.compact ? 'icon' : 'main', title: mainTitle, 'aria-label': mainTitle, onclick: cmd(mainAction) }, icon(mainIcon, refs.compact ? '' : 'lg'));
  const skip = h('button', { class: refs.compact ? 'icon' : 'side', title: skipTitle, 'aria-label': skipTitle, disabled: s.status === 'stopped', onclick: cmd('skip') }, icon('skip', refs.compact ? '' : 'lg'));
  clear(refs.controls, rewind, main, skip);

  if (refs.compact) return;
  setHint(refs, [['Space', s.status === 'running' ? 'Pause' : 'Start'], ['S', 'Skip'], ['R', 'Rewind'], ['C', 'Compact']]);

  const captions = {
    stopped: '',
    running: '',
    paused: 'Paused',
    waiting: s.phase === 'pomodoro' ? 'Break is over' : 'Pomodoro is over',
  };
  refs.caption.textContent = captions[s.status];

  const n = snap.cycles || 0;
  refs.bars.classList.toggle('many', n > 6);
  clear(refs.bars, Array.from({ length: n }, () => h('span', {}, h('i'))));
  refs.bars.hidden = n === 0;
  updateBars(refs, snap, t);
}

/** One bar per pomodoro of the session; the current one fills up as you focus. */
function updateBars(refs, snap, t) {
  const s = snap.state;
  const done = Math.floor(s.session.score);
  const bars = refs.bars.children;
  for (let i = 0; i < bars.length; i++) {
    let fill = i < done ? 1 : 0;
    if (i === done && s.phase === 'pomodoro' && (s.status === 'running' || s.status === 'paused')) {
      fill = t.countUp ? Math.min(1, t.elapsed / ((store.settings?.pomodoro_secs || 1500) * 1000)) : t.progress;
    }
    bars[i].firstChild.style.width = `${Math.max(0, Math.min(1, fill)) * 100}%`;
  }
}

function setHint(refs, keys) {
  clear(refs.hint, keys.map(([key, label]) => h('span', {}, h('kbd', {}, key), label)));
}

const LAP_MS = 60000;

/**
 * Infinite mode's stopwatch stroke. With the ring's dash pattern (one ring
 * drawn, one ring of gap), an offset of C·(1 − laps) draws the arc during even
 * laps and erases it from the tail during odd ones, so it only ever moves
 * clockwise. `laps` null: stopped, full ring.
 */
function setStroke(refs, laps, segment) {
  // Jumps (switching work ⇄ break, coming back to the app) are set at once
  // instead of spinning through every lap in between.
  const jump = segment !== refs.segment || laps == null || refs.laps == null || laps < refs.laps || laps - refs.laps > 0.25;
  refs.laps = laps;
  if (refs.compact) {
    const lap = laps == null ? 0 : Math.floor(laps);
    const p = laps == null ? 0 : laps - lap;
    const erasing = lap % 2 === 1;
    const bar = refs.progress;
    const wrap = refs.erasing && !erasing; // erased → starts drawing again
    refs.erasing = erasing;
    refs.segment = segment;
    if (jump || wrap) bar.style.transition = 'none';
    bar.style.marginLeft = `${erasing ? p * 100 : 0}%`;
    bar.style.width = `${(erasing ? 1 - p : p) * 100}%`;
    if (jump || wrap) {
      getComputedStyle(bar).width; // apply without animating
      bar.style.transition = '';
    }
    return;
  }
  refs.bar.classList.add('lap'); // keeps up with the digits
  setRing(refs, laps == null ? 0 : C * (1 - laps), segment, jump);
}

function setRing(refs, offset, segment, jump) {
  const instant = jump || segment !== refs.segment;
  refs.segment = segment;
  if (instant) refs.bar.style.transition = 'none';
  refs.bar.setAttribute('stroke-dashoffset', String(offset));
  if (instant) {
    getComputedStyle(refs.bar).strokeDashoffset; // apply without animating
    refs.bar.style.transition = '';
  }
}

/** Infinite mode: one button switches between work and break, Stop ends it. */
function renderInfinite(refs, snap) {
  const s = snap.state;
  const tot = sessionTotals(snap);
  const onBreak = s.phase !== 'pomodoro';
  refs.title.textContent = s.status === 'stopped' ? (tot.total ? 'Last Session' : 'Infinite')
    : s.status === 'paused' ? 'Paused' : onBreak ? 'Break' : 'Active';

  const [mainIcon, mainTitle] = s.status === 'stopped' ? ['play', 'Start']
    : s.status === 'paused' ? ['play', 'Resume']
      : onBreak ? ['play', 'Back to Work'] : ['pause', 'Take a Break'];
  const main = h('button', { class: refs.compact ? 'icon' : 'main', title: mainTitle, 'aria-label': mainTitle, onclick: cmd('toggle') }, icon(mainIcon, refs.compact ? '' : 'lg'));
  const stop = h('button', {
    class: refs.compact ? 'icon' : 'side', title: 'Stop and Show Summary', 'aria-label': 'Stop', disabled: s.status === 'stopped',
    onclick: cmd('stop'),
  }, icon('stop', refs.compact ? '' : 'lg'));
  // An invisible twin of the Stop button keeps Start in the middle.
  const spacer = h('button', { class: refs.compact ? 'icon' : 'side', tabindex: -1, 'aria-hidden': 'true', style: { visibility: 'hidden' } }, icon('stop', refs.compact ? '' : 'lg'));
  clear(refs.controls, refs.compact ? null : spacer, main, stop);
  if (refs.compact) return;
  setHint(refs, [['Space', s.status === 'stopped' ? 'Start' : onBreak ? 'Back to work' : 'Take a break'], ['X', 'Stop'], ['C', 'Compact']]);
  refs.bars.hidden = true;
  clear(refs.bars);
}

/** After a pomodoro: optional focus rating (Preferences → Timer). */
export async function askReflection(blockId) {
  if (!prefs.reflect) return;
  const faces = ['😫', '😕', '😐', '🙂', '🤩'];
  let rating = null;
  const note = h('input', { class: 'text', placeholder: 'What did you get done? (optional)', maxlength: 2000 });
  const row = h('div', { class: 'row center', style: { gap: '4px' } }, faces.map((f, i) => h('button', {
    type: 'button', class: 'flat', style: { fontSize: '26px', filter: 'grayscale(.7)' }, title: `${i + 1} / 5`,
    onclick: (e) => {
      rating = i + 1;
      [...row.children].forEach((b, j) => { b.style.filter = j === i ? 'none' : 'grayscale(.7)'; b.style.opacity = j === i ? 1 : 0.6; });
      e.currentTarget.blur();
    },
  }, f)));
  const r = await dialog('How Was Your Focus?', h('div', { class: 'stack' }, row, note), [{ label: 'Save', style: 'suggested', value: () => true }]);
  if (!r) return;
  try {
    await api.patch(`/api/blocks/${blockId}`, { rating: rating ?? undefined, note: note.value.trim() || undefined });
    toast('Saved to your stats');
  } catch (e) {
    toast(e.message);
  }
}

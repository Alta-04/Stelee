// Library tab: saved tasks, recordings (macros) and run history.

import {
  clearRunHistory, deleteMacro, deleteTask, getMacros, getRunHistory, getSavedTasks, saveMacro, updateMacro,
} from '../lib/storage.js';
import { SCHEDULE_CHOICES, describeSchedule, nextRunAt, sanitizeSchedule } from '../lib/schedule.js';
import { $, el, formatTokens, request, setStatus } from './dom.js';
import { icon } from './icons.js';
import { initTeach, startTeach } from './teach.js';

const els = {
  tasks: $('tasks-list'),
  macros: $('macros-list'),
  history: $('history-list'),
  clear: $('history-clear-btn'),
  macrosStatus: $('macros-status'),
};
const openSchedules = new Set(); // recordings whose schedule editor is open

let actions = { runTask: () => {}, replay: () => {}, openTab: () => {} };

function button(text, onClick, { title, iconName, ghost } = {}) {
  const b = el('button', { className: `btn btn-small${ghost ? ' btn-ghost' : ''}`, type: 'button', ...(title ? { title } : {}) });
  if (iconName) b.append(icon(iconName, 13));
  b.append(text);
  b.addEventListener('click', onClick);
  return b;
}

/** An empty list explains how to fill it, with a shortcut to get there. */
function empty(list, iconName, text, cta, onCta) {
  const li = el('li', { className: 'empty' }, icon(iconName, 18), el('span', { text }));
  if (cta) li.append(button(cta, onCta || (() => { actions.openTab('agent'); actions.focusTask?.(); }), { iconName: 'forward' }));
  list.append(li);
}

function titleRow(text, badge) {
  const row = el('div', { className: 'item-title' }, el('span', { className: 't', text }));
  if (badge) row.append(badge);
  return row;
}

function when(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return `${d.toLocaleDateString()} ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
}

async function renderTasks() {
  els.tasks.textContent = '';
  const tasks = await getSavedTasks();
  if (!tasks.length) empty(els.tasks, 'bookmark', 'Tasks you save with the bookmark button in Agent show up here, ready to run again in one click.', 'Write a task');
  for (const t of tasks) {
    els.tasks.append(el('li', {},
      titleRow(t.goal || t.name),
      el('div', { className: 'item-actions' },
        button('Run', () => { actions.openTab('agent'); actions.runTask(t.goal); }, { iconName: 'play' }),
        button('Edit', () => { actions.openTab('agent'); actions.setTaskText(t.goal); }, { iconName: 'pencil' }),
        button('Delete', async () => { await deleteTask(t.id); renderTasks(); }, { ghost: true })),
    ));
  }
}

async function renderMacros() {
  els.macros.textContent = '';
  const macros = await getMacros();
  if (!macros.length) empty(els.macros, 'redo', 'Recordings replay steps without the model: fast, free and private. Teach one by doing the task yourself, or save one after a successful run.', 'Teach a recording', startTeach);
  for (const m of macros) {
    const steps = m.steps.map((s) => `${s.name}${s.target && s.target.name ? ` "${s.target.name.slice(0, 30)}"` : s.input && s.input.url ? ` ${s.input.url.slice(0, 40)}` : ''}`).join(' → ');
    const sched = sanitizeSchedule(m.schedule);
    const badge = sched ? el('span', { className: 'badge', title: describeSchedule(sched) }, icon('clock', 11)) : m.taught ? el('span', { className: 'badge', text: 'taught' }) : null;
    const li = el('li', {},
      titleRow(m.name, badge),
      el('div', { className: 'item-meta', text: `${m.steps.length} steps · ${when(m.createdAt)}` }),
      el('div', { className: 'item-meta', text: steps.slice(0, 300) }));
    if (sched) li.append(el('div', { className: 'item-meta', text: scheduleLine(m) }));
    li.append(el('div', { className: 'item-actions' },
      button('Replay', () => { actions.openTab('agent'); actions.replay(m); }, { title: 'Runs the recorded steps on the current tab, no model needed', iconName: 'play' }),
      button(sched ? 'Schedule' : 'Schedule…', () => { if (openSchedules.has(m.id)) openSchedules.delete(m.id); else openSchedules.add(m.id); renderMacros(); }, { iconName: 'clock', title: 'Replay this automatically in a background tab' }),
      button('Delete', async () => { openSchedules.delete(m.id); await deleteMacro(m.id); renderMacros(); }, { ghost: true })));
    if (openSchedules.has(m.id)) li.append(scheduleEditor(m));
    els.macros.append(li);
  }
}

const STATUS_WORD = { done: 'done', failed: 'failed', stopped: 'needs you', error: 'error', max_steps: 'step limit', budget: 'token limit' };

function scheduleLine(m) {
  const s = m.schedule;
  const parts = [describeSchedule(s)];
  if (s.nextRunAt) parts.push(`next ${when(new Date(s.nextRunAt).toISOString())}`);
  if (s.lastRunAt) parts.push(`last ${STATUS_WORD[s.lastStatus] || s.lastStatus || 'ran'} ${when(new Date(s.lastRunAt).toISOString())}`);
  return parts.join(' · ');
}

function scheduleEditor(m) {
  const current = sanitizeSchedule(m.schedule);
  const select = el('select', { 'aria-label': 'How often' });
  for (const c of SCHEDULE_CHOICES) select.append(new Option(c.label, c.value));
  const time = el('input', { type: 'time', 'aria-label': 'Time of day', value: current && current.kind === 'daily' ? current.at : '09:00' });
  if (!current) select.value = 'off';
  else if (current.kind === 'daily') select.value = 'daily';
  else {
    const v = `every:${current.minutes}`;
    if (![...select.options].some((o) => o.value === v)) select.append(new Option(describeSchedule(current), v));
    select.value = v;
  }
  const sync = () => { time.hidden = select.value !== 'daily'; };
  select.addEventListener('change', sync);
  sync();
  const save = button('Save', async () => {
    let schedule = null;
    if (select.value === 'daily') schedule = sanitizeSchedule({ kind: 'daily', at: time.value });
    else if (select.value.startsWith('every:')) schedule = sanitizeSchedule({ kind: 'every', minutes: Number(select.value.slice(6)) });
    if (schedule) schedule.nextRunAt = nextRunAt(schedule);
    await updateMacro(m.id, { schedule });
    openSchedules.delete(m.id);
    setStatus(els.macrosStatus, schedule ? `"${m.name}": ${describeSchedule(schedule).toLowerCase()}.` : `"${m.name}" is no longer scheduled.`, 'ok');
  }, { iconName: 'check' });
  const test = button('Test now', async (e) => {
    e.target.disabled = true;
    setStatus(els.macrosStatus, `Replaying "${m.name}" in a background tab…`);
    try {
      const r = await request('SCHEDULE_RUN_NOW', { id: m.id });
      setStatus(els.macrosStatus, `${r.status === 'done' ? 'Worked' : 'Did not finish'}: ${r.message}`, r.status === 'done' ? 'ok' : 'error');
    } catch (err) {
      setStatus(els.macrosStatus, err.message, 'error');
    } finally {
      e.target.disabled = false;
    }
  }, { ghost: true, title: 'Run it now the way the schedule will: in a background tab, stopping at anything that needs approval' });
  return el('div', { className: 'sched' }, select, time, save, test,
    el('p', { className: 'note', text: 'Runs in a background tab while Chrome is open, with no model. Anything that needs your approval stops it and you get a notification.' }));
}

async function renderHistory() {
  els.history.textContent = '';
  const history = await getRunHistory();
  els.clear.hidden = !history.length;
  if (!history.length) empty(els.history, 'clock', 'Every task you run is listed here with its result, steps and token use.', 'Start a task');
  for (const h of history) {
    const title = titleRow(h.goal, el('span', { className: `badge ${h.status}`, text: h.status === 'budget' ? 'token limit' : h.status.replace('_', ' ') }));
    const u = h.usage || {};
    const meta = [when(h.startedAt), `${h.steps} steps`, h.model, u.input ? `${formatTokens(u.input)} tokens in` : '', h.dataRows ? `${h.dataRows} rows` : ''].filter(Boolean).join(' · ');
    const buttons = [];
    if (h.kind !== 'replay' && h.kind !== 'scheduled') buttons.push(button('Run again', () => { actions.openTab('agent'); actions.runTask(h.goal); }, { iconName: 'redo' }));
    if (h.recording && h.recording.length) {
      buttons.push(button('Save as recording', async (e) => {
        await saveMacro({ name: h.goal.slice(0, 70), goal: h.goal, steps: h.recording });
        e.target.disabled = true;
        e.target.textContent = 'Saved';
      }));
    }
    els.history.append(el('li', {},
      title,
      el('div', { className: 'item-meta', text: meta }),
      el('div', { className: 'item-meta', text: String(h.message || '').slice(0, 240) }),
      el('div', { className: 'item-actions' }, ...buttons),
    ));
  }
}

export async function renderLibrary() {
  await Promise.all([renderTasks(), renderMacros(), renderHistory()]);
}

export async function initLibraryTab(a) {
  actions = { ...actions, ...a };
  initTeach({ isBusy: a.isBusy });
  els.clear.addEventListener('click', async () => { await clearRunHistory(); renderHistory(); });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes['stelee:saved-tasks']) renderTasks();
    if (changes['stelee:macros']) renderMacros();
    if (changes['stelee:run-history']) renderHistory();
  });
  await renderLibrary();
}

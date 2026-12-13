// Agent tab: runs a task (or replays a recording) through the service worker
// over a port and renders it as a feed of step cards, plus approvals,
// ask-user requests, collected data and the privacy receipt.

import { summarizeFindings } from '../lib/redaction.js';
import { saveAgentSettings, saveMacro, saveTask } from '../lib/storage.js';
import { $, download, el, flash, formatTokens, panelWindowId, setStatus } from './dom.js';
import { ACTION_ICONS, icon } from './icons.js';
import { bindRunSettings, readSettings } from './runSettings.js';
import { initVoice } from './voice.js';

const els = {
  input: $('task-input'),
  run: $('task-run-btn'),
  stop: $('task-stop-btn'),
  save: $('task-save-btn'),
  status: $('task-status'),
  usage: $('task-usage'),
  suggestions: $('suggestions'),
  feedBox: $('feed-box'),
  runGoal: $('run-goal'),
  log: $('task-log'),
  confirmCard: $('confirm-card'),
  confirmReason: $('confirm-reason'),
  confirmAction: $('confirm-action'),
  confirmYes: $('confirm-yes'),
  confirmNo: $('confirm-no'),
  askCard: $('ask-card'),
  askQuestion: $('askuser-question'),
  askAnswer: $('askuser-answer'),
  askSend: $('askuser-send'),
  askDone: $('askuser-done'),
  askSkip: $('askuser-skip'),
  dataBox: $('data-box'),
  dataCount: $('data-count'),
  dataTable: $('data-table'),
  dataCsv: $('data-csv-btn'),
  dataJson: $('data-json-btn'),
  receiptBox: $('receipt-box'),
  receiptPart: $('receipt-part'),
  receipt: $('receipt'),
  exportJson: $('trace-json-btn'),
  exportMd: $('trace-md-btn'),
  macroSave: $('macro-save-btn'),
  settingsHint: $('settings-hint'),
  meter: $('budget-meter'),
};

const VERBS = {
  goto: 'Open', open_link: 'Open link', click: 'Click', hover: 'Hover', type: 'Type', press_key: 'Press',
  select_option: 'Choose', scroll: 'Scroll', seek_video: 'Seek', read_page: 'Read page', wait: 'Wait',
  new_tab: 'New tab', switch_tab: 'Switch tab', look: 'Look', save_data: 'Save data', ask_user: 'Ask you',
  go_back: 'Back', go_forward: 'Forward', run_script: 'Run script', done: 'Finish', page_dialog: 'Answer dialog',
};

let port = null;
let pingTimer = null;
let pendingConfirm = null;
let pendingAsk = null;
let trace = null;
let data = [];
let stepBody = null; // the card body that new lines go into
let lastPage = ''; // page line shown only when the URL or masking changes
let onBusyChange = () => {};

/** One-line summary next to "Run settings" so the collapsed sheet still informs. */
function renderSettingsHint() {
  const s = readSettings();
  const parts = [`${s.maxSteps} steps`, s.vision === 'off' ? 'no screenshots' : s.vision === 'auto' ? 'screenshots on ask' : 'screenshots'];
  if (s.tokenBudget > 0) parts.push(`${formatTokens(s.tokenBudget)} token limit`);
  if (s.approveEach) parts.push('approve each');
  els.settingsHint.textContent = `· ${parts.join(' · ')}`;
}

// ----- feed rendering -----

function scrollFeed() {
  const last = els.log.lastElementChild;
  if (last) last.scrollIntoView({ block: 'nearest' });
}

function target() {
  return stepBody || els.log;
}

/** A small line with an icon: page, notes, observations, your decisions. */
function line(iconName, text, cls = '') {
  const row = el('div', { className: `line ${cls}` }, icon(iconName, 13), el('span', { text }));
  target().append(row);
  scrollFeed();
  return row;
}

function startStep(step, max) {
  const body = el('div', { className: 'step-body' });
  const card = el('article', { className: 'step', 'data-step': String(step) },
    el('header', { className: 'step-head' }, el('span', { text: `Step ${step}` }), el('span', { className: 'of', text: `of ${max}` })),
    body);
  els.log.append(card);
  stepBody = body;
  scrollFeed();
}

function describeInput(input) {
  const parts = [];
  for (const [k, v] of Object.entries(input || {})) {
    if (k === 'thought' || v == null || v === '') continue;
    if (k === 'index') { parts.push(`#${v}`); continue; }
    if (Array.isArray(v)) { parts.push(`${v.length} ${k}`); continue; }
    let s = typeof v === 'string' ? `"${v.length > 70 ? `${v.slice(0, 70)}…` : v}"` : JSON.stringify(v);
    if (s.length > 90) s = `${s.slice(0, 90)}…`;
    parts.push(k === 'text' || k === 'url' || k === 'message' ? s : `${k} ${s}`);
  }
  return parts.join(' · ');
}

function actionRow(action) {
  return el('div', { className: 'action' },
    el('span', { className: 'badge-ico' }, icon(ACTION_ICONS[action.name] || 'dot', 13)),
    el('div', { className: 'what' },
      el('span', { className: 'verb', text: VERBS[action.name] || action.name }),
      el('code', { text: describeInput(action.input) })));
}

function renderDecision(ev) {
  const t = target();
  if (ev.thought) t.append(el('p', { className: 'thought', text: ev.thought }));
  if (ev.evaluate || ev.memory) {
    const d = el('details', { className: 'reasoning' }, el('summary', { text: 'Reasoning' }));
    if (ev.evaluate) d.append(el('p', {}, el('b', { text: 'Last step: ' }), ev.evaluate));
    if (ev.memory) d.append(el('p', {}, el('b', { text: 'Memory: ' }), ev.memory));
    t.append(d);
  }
  t.append(actionRow(ev.action));
  scrollFeed();
}

function renderResult(ev) {
  const labels = { done: 'Done', failed: 'Could not finish', stopped: 'Stopped', max_steps: 'Step limit reached', budget: 'Token limit reached', error: 'Error' };
  const ok = ev.status === 'done';
  stepBody = null;
  els.log.append(el('div', { className: `result ${ok ? 'done' : 'fail'}` },
    el('div', { className: 'result-label' }, icon(ok ? 'check' : ev.status === 'stopped' ? 'stop' : 'x', 14), el('span', { text: labels[ev.status] || ev.status })),
    el('p', { className: 'result-msg', text: ev.message || '' })));
  scrollFeed();
  return labels[ev.status] || ev.status;
}

function addThumb(step, dataUrl, sent) {
  const card = els.log.querySelector(`.step[data-step="${step}"] .step-body`) || target();
  const fig = el('figure', { className: 'thumb', title: sent ? 'Redacted screenshot sent to the model (click to open)' : 'Local only, never sent (click to open)' },
    el('img', { src: dataUrl, alt: `Step ${step} screenshot` }));
  if (sent) fig.append(el('figcaption', { text: 'Sent · redacted' }));
  fig.addEventListener('click', async () => {
    const blob = await (await fetch(dataUrl)).blob();
    chrome.tabs.create({ url: URL.createObjectURL(blob) });
  });
  // A sent screenshot replaces the local thumbnail of the same step.
  if (sent) card.querySelectorAll('.thumb').forEach((f) => f.remove());
  else if (card.querySelector('.thumb')) return;
  card.append(fig);
}

// ----- run state -----

function setRunning(running) {
  els.run.hidden = running;
  els.stop.hidden = !running;
  els.stop.disabled = false;
  els.input.disabled = running;
  els.exportJson.disabled = running || !trace;
  els.exportMd.disabled = running || !trace;
  if (running) els.macroSave.disabled = true;
  onBusyChange(running);
}

function showConfirm(ev) {
  pendingConfirm = ev.id;
  els.confirmReason.textContent = ev.step ? `Step ${ev.step}: this action ${ev.reason}.` : `This action ${ev.reason}.`;
  els.confirmAction.textContent = `${VERBS[ev.action.name] || ev.action.name}  ${describeInput(ev.action.input)}\n\n${JSON.stringify(ev.action.input, null, 2)}`;
  els.confirmCard.hidden = false;
  els.confirmYes.focus();
}

function answerConfirm(approved) {
  if (pendingConfirm == null || !port) return;
  port.postMessage({ type: 'confirm-result', id: pendingConfirm, approved });
  line(approved ? 'check' : 'x', approved ? 'You approved this action.' : 'You declined this action.', 'you');
  pendingConfirm = null;
  els.confirmCard.hidden = true;
}

function showAsk(ev) {
  pendingAsk = ev.id;
  els.askQuestion.textContent = ev.question;
  els.askAnswer.value = '';
  els.askCard.hidden = false;
  els.askAnswer.focus();
  line('message', `Asked you: ${ev.question}`, 'warn');
  if (document.hidden || !document.hasFocus()) {
    try { new Notification('Stelee needs you', { body: ev.question.slice(0, 120), icon: 'icons/icon128.png' }); } catch { /* not permitted */ }
  }
}

function answerAsk(answer) {
  if (pendingAsk == null || !port) return;
  port.postMessage({ type: 'ask-result', id: pendingAsk, answer });
  line('person', answer == null ? 'You skipped the question.' : `You: ${answer}`, 'you');
  pendingAsk = null;
  els.askCard.hidden = true;
}

// ----- collected data -----

function renderData() {
  els.dataBox.hidden = !data.length;
  els.dataCount.textContent = `${data.length} row${data.length === 1 ? '' : 's'}`;
  const cols = Array.from(new Set(data.flatMap((r) => Object.keys(r))));
  els.dataTable.textContent = '';
  const head = el('tr', {}, ...cols.map((c) => el('th', { text: c })));
  els.dataTable.append(el('thead', {}, head));
  const body = el('tbody');
  for (const r of data.slice(0, 300)) body.append(el('tr', {}, ...cols.map((c) => el('td', { text: r[c] ?? '' }))));
  els.dataTable.append(body);
}

export function toCsv(rows) {
  const cols = Array.from(new Set(rows.flatMap((r) => Object.keys(r))));
  const q = (v) => {
    const s = String(v ?? '');
    return /[",\n\r]/.test(s) || /^[=+\-@]/.test(s) ? `"${s.replace(/"/g, '""').replace(/^([=+\-@])/, "'$1")}"` : s;
  };
  return [cols.map(q).join(','), ...rows.map((r) => cols.map((c) => q(r[c])).join(','))].join('\r\n');
}

// ----- privacy receipt -----

function renderReceipt(t) {
  const sent = t.events.filter((e) => e.type === 'sent');
  const captures = t.events.filter((e) => e.type === 'capture');
  const shots = t.events.filter((e) => e.type === 'screenshot');
  const placeholders = t.events.filter((e) => e.type === 'observation' && /filled in on the user's device/.test(e.text || '')).length;
  const redactions = captures.flatMap((c) => c.redactions || []);
  const chars = sent.reduce((a, s) => a + (s.chars || 0), 0);
  const diffs = sent.filter((s) => s.mode === 'changes').length;
  const usage = (t.result && t.result.usage) || {};
  const rows = [
    ['Model', t.model || '?'],
    ['Messages sent', `${sent.length}${diffs ? ` (${diffs} changes only)` : ''}`],
    ['Text sent', `${chars.toLocaleString()} chars · ~${Math.round(chars / 4).toLocaleString()} tokens`],
    ['Tokens billed', usage.input ? `${formatTokens(usage.input)} in${usage.cached ? ` (${formatTokens(usage.cached)} cached)` : ''} · ${formatTokens(usage.output)} out` : '—'],
    ['Masked before sending', redactions.length ? `${redactions.length}: ${summarizeFindings(redactions)}` : 'none found'],
    ['Screenshots sent', shots.length ? `${shots.length} · ${shots.reduce((a, s) => a + (s.faces || 0), 0)} faces blurred · ${shots.reduce((a, s) => a + (s.masked || 0), 0)} areas masked` : 'none'],
    ['Typed via placeholders', placeholders ? `${placeholders} (values never sent)` : 'none'],
  ];
  els.receipt.textContent = '';
  for (const [k, v] of rows) els.receipt.append(el('div', { className: 'r-row' }, el('span', { text: k }), el('span', { text: v })));
  if (sent.length) {
    const d = el('details', {}, el('summary', { text: 'Exactly what was sent, step by step' }));
    for (const s of sent) d.append(el('pre', { text: `— step ${s.step} (${s.mode}${s.image ? ', + redacted screenshot' : ''}) —\n${s.text}` }));
    els.receipt.append(d);
  }
}

function handleEvent(ev) {
  if (trace && ev.type !== 'thumb') trace.events.push({ t: Date.now(), ...(ev.type === 'screenshot' ? { ...ev, dataUrl: undefined } : ev) });
  switch (ev.type) {
    case 'started':
      trace.model = ev.model;
      trace.startUrl = ev.url;
      setStatus(els.status, ev.replay ? `Replaying ${ev.model.replace(/^replay · /, '')}…` : `Running with ${ev.model}…`);
      break;
    case 'step':
      startStep(ev.step, ev.maxSteps);
      break;
    case 'capture': {
      let where = ev.url || '(blank)';
      try { const u = new URL(ev.url); where = `${u.host}${u.pathname === '/' ? '' : u.pathname}`; } catch { /* keep raw */ }
      const masked = ev.redactions ? ev.redactions.length : 0;
      const key = `${ev.url}|${masked}`;
      if (key === lastPage) break; // same page as the last step: don't repeat it
      lastPage = key;
      line('globe', `${where} · ${ev.stats ? ev.stats.interactive : 0} interactive`);
      if (masked) line('lock', `${masked} value${masked === 1 ? '' : 's'} masked before sending: ${summarizeFindings(ev.redactions)}`);
      break;
    }
    case 'sent':
      if (ev.mode === 'changes') line('dot', `Sent only what changed (${ev.chars.toLocaleString()} chars)`);
      break;
    case 'decision':
      renderDecision(ev);
      break;
    case 'observation': {
      line(ev.ok ? 'check' : 'x', ev.text, ev.ok ? 'ok' : 'fail');
      if (ev.detail) {
        target().append(el('details', { className: 'result-detail' },
          el('summary', { text: `Result text · ${ev.detail.length.toLocaleString()} chars, redacted` }), el('pre', { text: ev.detail })));
      }
      break;
    }
    case 'warning':
      line('alert', ev.text, 'warn');
      break;
    case 'confirm':
      showConfirm(ev);
      break;
    case 'ask':
      showAsk(ev);
      break;
    case 'data':
      data.push(...ev.rows);
      renderData();
      break;
    case 'thumb':
      addThumb(ev.step, ev.dataUrl, false);
      break;
    case 'screenshot':
      addThumb(ev.step, ev.dataUrl, true);
      break;
    case 'usage':
      renderUsage(ev.usage);
      break;
    case 'final': {
      const label = renderResult(ev);
      setStatus(els.status, label, ev.status === 'done' ? 'ok' : ev.status === 'stopped' ? '' : 'error');
      if (trace) {
        trace.result = { status: ev.status, message: ev.message, usage: ev.usage };
        trace.recording = ev.recording || [];
        els.receiptPart.hidden = Boolean(trace.replay);
        if (!trace.replay) renderReceipt(trace);
        els.receiptBox.hidden = false;
      }
      break;
    }
    case 'error':
      setStatus(els.status, ev.text, 'error');
      break;
    case 'ended':
      finishRun();
      break;
    default:
      break;
  }
}

/** Live token counter; with a limit set, "12k / 50k tokens" and a meter that fills up. */
function renderUsage(u) {
  const budget = trace && trace.settings ? Number(trace.settings.tokenBudget) || 0 : 0;
  const used = (u.input || 0) + (u.output || 0);
  const detail = `${formatTokens(u.input)} in${u.cached ? ` (${formatTokens(u.cached)} cached)` : ''} · ${formatTokens(u.output)} out · ${u.calls} call${u.calls === 1 ? '' : 's'}`;
  if (budget > 0) {
    const pct = Math.min(100, Math.round((used / budget) * 100));
    els.usage.textContent = `${formatTokens(used)} / ${formatTokens(budget)} tokens`;
    els.usage.title = detail;
    els.meter.hidden = false;
    els.meter.style.setProperty('--fill', `${pct}%`);
    els.meter.setAttribute('aria-valuenow', String(pct));
    els.meter.classList.toggle('near', pct >= 80);
  } else {
    els.usage.textContent = detail;
    els.usage.title = '';
  }
}

function finishRun() {
  clearInterval(pingTimer);
  pingTimer = null;
  pendingConfirm = null;
  pendingAsk = null;
  stepBody = null;
  els.confirmCard.hidden = true;
  els.askCard.hidden = true;
  if (port) { try { port.disconnect(); } catch { /* already gone */ } }
  port = null;
  setRunning(false);
  els.macroSave.disabled = !(trace && trace.result && trace.result.status === 'done' && trace.recording && trace.recording.length);
}

function openPort(startMsg, meta) {
  els.log.textContent = '';
  els.usage.textContent = '';
  els.meter.hidden = true;
  els.meter.style.setProperty('--fill', '0%');
  els.receiptBox.hidden = true;
  els.suggestions.hidden = true;
  els.feedBox.hidden = false;
  els.runGoal.textContent = meta.goal;
  els.runGoal.title = meta.goal;
  stepBody = null;
  lastPage = '';
  data = [];
  renderData();
  trace = { ...meta, startedAt: new Date().toISOString(), events: [] };
  setRunning(true);
  setStatus(els.status, 'Starting…');

  port = chrome.runtime.connect({ name: 'agent' });
  port.onMessage.addListener(handleEvent);
  port.onDisconnect.addListener(() => {
    if (port) {
      line('x', 'Lost the connection to the extension background.', 'fail');
      finishRun();
    }
  });
  // Messages keep the service worker awake while the model is thinking.
  pingTimer = setInterval(() => { try { port && port.postMessage({ type: 'ping' }); } catch { /* ignore */ } }, 20000);
  port.postMessage(startMsg);
}

export async function runTask(goalText) {
  const goal = (goalText ?? els.input.value).trim();
  if (!goal || port) return;
  els.input.value = goal;
  const settings = readSettings();
  await saveAgentSettings(settings);
  openPort({ type: 'start', goal, settings, windowId: await panelWindowId() }, { goal, settings });
}

export async function replayMacro(macro) {
  if (port) return;
  const settings = readSettings();
  openPort({ type: 'replay', macroId: macro.id, settings, windowId: await panelWindowId() }, { goal: `Replay: ${macro.name}`, settings, replay: true });
}

export function focusTask() {
  els.input.focus();
}

export function setTaskText(text) {
  els.input.value = text;
}

function traceToMarkdown(t) {
  const out = [`# Stelee run`, '', `- **Goal:** ${t.goal}`, `- **Model:** ${t.model || '?'}`, `- **Started:** ${t.startedAt}`];
  if (t.result) out.push(`- **Result:** ${t.result.status}: ${t.result.message}`);
  out.push('');
  for (const ev of t.events) {
    if (ev.type === 'step') out.push(`\n## Step ${ev.step}`);
    else if (ev.type === 'capture') out.push(`- Page: ${ev.url}${ev.redactions && ev.redactions.length ? ` (redacted: ${summarizeFindings(ev.redactions)})` : ''}`);
    else if (ev.type === 'decision') {
      if (ev.evaluate) out.push(`- Evaluate: ${ev.evaluate}`);
      if (ev.memory) out.push(`- Memory: ${ev.memory}`);
      if (ev.thought) out.push(`- Thought: ${ev.thought}`);
      out.push(`- Action: \`${ev.action.name} ${JSON.stringify(ev.action.input)}\``);
    } else if (ev.type === 'observation') out.push(`- Observation${ev.ok ? '' : ' (failed)'}: ${ev.text}`);
    else if (ev.type === 'warning') out.push(`- Note: ${ev.text}`);
  }
  return out.join('\n');
}

export async function initAgentTab({ onBusy }) {
  onBusyChange = onBusy || onBusyChange;
  await bindRunSettings(renderSettingsHint);

  els.run.addEventListener('click', () => runTask());
  els.input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) runTask(); });
  els.stop.addEventListener('click', () => {
    if (!port) return;
    els.stop.disabled = true;
    setStatus(els.status, 'Stopping…');
    port.postMessage({ type: 'stop' });
  });
  els.save.addEventListener('click', async () => {
    const goal = els.input.value.trim();
    if (!goal) { flash(els.status, 'Type a task first.', 'error'); return; }
    await saveTask({ goal });
    flash(els.status, 'Saved to the Library.');
  });
  els.confirmYes.addEventListener('click', () => answerConfirm(true));
  els.confirmNo.addEventListener('click', () => answerConfirm(false));
  els.askSend.addEventListener('click', () => answerAsk(els.askAnswer.value.trim() || 'done'));
  els.askDone.addEventListener('click', () => answerAsk('I did it. Continue.'));
  els.askSkip.addEventListener('click', () => answerAsk(null));
  els.askAnswer.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); els.askSend.click(); } });
  els.dataCsv.addEventListener('click', () => data.length && download(`stelee-data-${Date.now()}.csv`, toCsv(data), 'text/csv'));
  els.dataJson.addEventListener('click', () => data.length && download(`stelee-data-${Date.now()}.json`, JSON.stringify(data, null, 2), 'application/json'));
  els.exportJson.addEventListener('click', () => trace && download(`stelee-run-${Date.now()}.json`, JSON.stringify(trace, null, 2), 'application/json'));
  els.exportMd.addEventListener('click', () => trace && download(`stelee-run-${Date.now()}.md`, traceToMarkdown(trace), 'text/markdown'));
  els.macroSave.addEventListener('click', async () => {
    if (!trace || !trace.recording || !trace.recording.length) return;
    await saveMacro({ name: trace.goal.slice(0, 70), goal: trace.goal, steps: trace.recording });
    els.macroSave.disabled = true;
    flash(els.status, 'Recording saved to the Library.');
  });
  initVoice({ button: $('voice-btn'), input: els.input, status: els.status });
}

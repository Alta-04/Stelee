// Teach mode: you do the task yourself while Stelee watches the tab and
// writes down each step. The result is a recording that replays without a
// model. The recorder runs in the page (lib/page/interact.js); this module
// shows the steps live and saves them.

import { $, el, panelWindowId, setStatus } from './dom.js';
import { icon } from './icons.js';

const els = {
  start: $('teach-btn'),
  box: $('teach-box'),
  where: $('teach-where'),
  steps: $('teach-steps'),
  note: $('teach-note'),
  name: $('teach-name'),
  save: $('teach-save-btn'),
  cancel: $('teach-cancel-btn'),
  status: $('macros-status'),
};

let port = null;
let ping = null; // keeps the service worker awake while you think between steps
let ended = false;
let busy = () => false;

function show(on) {
  els.box.hidden = !on;
  els.start.disabled = on;
  if (on) els.box.scrollIntoView({ block: 'nearest' });
}

function renderSteps(steps) {
  els.steps.textContent = '';
  for (const st of steps) {
    const li = el('li', {}, el('span', { className: 'n', text: String(st.i + 1) }), el('span', { className: 't', text: st.label }));
    if (st.i > 0) {
      const rm = el('button', { className: 'icon-btn bare', type: 'button', title: 'Remove this step', 'aria-label': `Remove step ${st.i + 1}` }, icon('x', 12));
      rm.addEventListener('click', () => port && port.postMessage({ type: 'remove', index: st.i }));
      li.append(rm);
    }
    els.steps.append(li);
  }
  els.save.disabled = steps.length < 2;
  const last = els.steps.lastElementChild;
  if (last) last.scrollIntoView({ block: 'nearest' });
}

function end() {
  ended = true;
  clearInterval(ping);
  ping = null;
  if (port) { try { port.disconnect(); } catch { /* gone */ } }
  port = null;
  show(false);
  els.note.textContent = '';
  els.note.hidden = true;
}

async function start() {
  if (port) return;
  if (busy()) { setStatus(els.status, 'Wait for the running task to finish first.', 'error'); return; }
  setStatus(els.status, '');
  els.name.value = '';
  els.steps.textContent = '';
  els.note.hidden = true;
  ended = false;
  port = chrome.runtime.connect({ name: 'teach' });
  ping = setInterval(() => { try { port && port.postMessage({ type: 'ping' }); } catch { /* closed */ } }, 20000);
  port.onMessage.addListener((ev) => {
    if (ev.type === 'teach-started') {
      els.where.textContent = `Recording on ${ev.host}`;
      show(true);
    } else if (ev.type === 'teach-steps') {
      renderSteps(ev.steps);
    } else if (ev.type === 'teach-note') {
      els.note.textContent = ev.text;
      els.note.hidden = false;
    } else if (ev.type === 'teach-error') {
      setStatus(els.status, ev.text, 'error');
      if (els.box.hidden) end(); // could not start: release the port so Teach works again
    } else if (ev.type === 'teach-saved') {
      setStatus(els.status, `Saved "${ev.name}" (${ev.count} steps). Replay it or give it a schedule below.`, 'ok');
    } else if (ev.type === 'teach-ended') {
      end();
    }
  });
  port.onDisconnect.addListener(() => {
    clearInterval(ping);
    ping = null;
    port = null;
    show(false);
    if (!ended) setStatus(els.status, 'Teach mode stopped unexpectedly (the extension restarted). Steps not saved; press Teach to start again.', 'error');
  });
  port.postMessage({ type: 'start', windowId: await panelWindowId() });
}

export function startTeach() {
  start();
}

export function initTeach({ isBusy }) {
  busy = isBusy || busy;
  els.start.addEventListener('click', start);
  els.save.addEventListener('click', () => port && port.postMessage({ type: 'save', name: els.name.value }));
  els.cancel.addEventListener('click', () => port && port.postMessage({ type: 'cancel' }));
  els.name.addEventListener('keydown', (e) => { if (e.key === 'Enter') els.save.click(); });
}

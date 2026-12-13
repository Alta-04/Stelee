// Read aloud: listen to the page and move through it by keyboard.
// Everything happens on this computer: the outline is built in the page and
// spoken with the browser's own speech voices. Nothing goes to a model.

import { JUMP_KEYS, filterItems, jump, outlineSummary, speechFor, tagFor } from '../lib/readAloud.js';
import { redactText } from '../lib/redaction.js';
import { $, el, request, setStatus } from './dom.js';
import { setIcon } from './icons.js';

const RATE_KEY = 'stelee:read-rate';
const VOICE_KEY = 'stelee:read-voice';

const els = {
  start: $('read-start-btn'),
  play: $('read-play-btn'),
  stop: $('read-stop-btn'),
  filter: $('read-filter'),
  rate: $('read-rate'),
  voice: $('read-voice'),
  list: $('read-list'),
  status: $('read-status'),
  body: $('read-body'),
};

let outline = null;
let view = []; // filtered items
let pos = -1; // index into view
let playing = false;
let utterance = null;
const synth = globalThis.speechSynthesis;

function pickVoice() {
  if (!synth) return null;
  const voices = synth.getVoices();
  const chosen = voices.find((v) => v.voiceURI === els.voice.value);
  if (chosen) return chosen;
  const lang = (navigator.language || 'en').slice(0, 2);
  return voices.find((v) => v.localService && v.lang.startsWith(lang)) || voices.find((v) => v.localService) || null;
}

function fillVoices() {
  if (!synth) return;
  const voices = synth.getVoices();
  if (!voices.length) return;
  const saved = localStorage.getItem(VOICE_KEY) || '';
  els.voice.textContent = '';
  els.voice.append(new Option('Default voice', ''));
  // On-device voices first: online voices send the text to the voice provider.
  const sorted = [...voices].sort((a, b) => Number(b.localService) - Number(a.localService) || a.name.localeCompare(b.name));
  for (const v of sorted) els.voice.append(new Option(`${v.name}${v.localService ? '' : ' (online)'}`, v.voiceURI));
  els.voice.value = [...els.voice.options].some((o) => o.value === saved) ? saved : '';
}

function speak(text, onEnd) {
  if (!synth) { setStatus(els.status, 'Speech is not available in this browser.', 'error'); return; }
  synth.cancel();
  const voice = pickVoice();
  // Online voices send the text to the voice provider: mask codes, card numbers etc. first.
  utterance = new SpeechSynthesisUtterance(voice && voice.localService ? text : redactText(text).text.replace(/\[REDACTED:([A-Z_]+)\]/g, (_, t) => `hidden ${t.toLowerCase().replace(/_/g, ' ')}`));
  utterance.rate = Number(els.rate.value) || 1;
  if (voice) { utterance.voice = voice; utterance.lang = voice.lang; }
  const mine = utterance;
  utterance.onend = () => { if (utterance === mine && onEnd) onEnd(); };
  synth.speak(utterance);
}

function setPlaying(on) {
  playing = on;
  setIcon(els.play, on ? 'stop' : 'play');
  els.play.setAttribute('aria-label', on ? 'Pause' : 'Read from here');
  els.play.title = on ? 'Pause (Space)' : 'Read from here (Space)';
  if (!on && synth) synth.cancel();
}

function renderList() {
  els.list.textContent = '';
  view.forEach((it, i) => {
    const li = el('li', { role: 'option', id: `read-item-${i}`, 'data-kind': it.kind, 'aria-selected': String(i === pos) },
      el('span', { className: 'tag', text: tagFor(it) }),
      el('span', { className: 'txt', text: it.kind === 'field' ? `${it.text} · ${it.state || ''}` : it.text || it.role }));
    if (it.kind === 'heading') li.style.paddingLeft = `${Math.min(5, (it.level || 2) - 1) * 10 + 8}px`;
    li.addEventListener('click', () => { moveTo(i, true); els.list.focus(); });
    els.list.append(li);
  });
  if (!view.length) els.list.append(el('li', { className: 'none', text: 'Nothing of this kind on the page.' }));
}

async function moveTo(i, say) {
  if (i < 0 || i >= view.length) return false;
  const prev = els.list.querySelector('[aria-selected="true"]');
  if (prev) prev.setAttribute('aria-selected', 'false');
  pos = i;
  const li = $(`read-item-${i}`);
  if (li) { li.setAttribute('aria-selected', 'true'); li.scrollIntoView({ block: 'nearest' }); els.list.setAttribute('aria-activedescendant', li.id); }
  const res = await request('READ_FOCUS', { index: view[i].i }).catch(() => ({ ok: false }));
  if (res.stale) {
    setPlaying(false);
    setStatus(els.status, 'The page changed. Press "Read this page" again.', 'error');
    return false;
  }
  if (say) speak(speechFor(view[i]), playing ? () => { if (playing && !advance()) setPlaying(false); } : null);
  return true;
}

function advance() {
  if (pos + 1 >= view.length) { speak('End of page.'); return false; }
  moveTo(pos + 1, true);
  return true;
}

function applyFilter() {
  setPlaying(false);
  const current = view[pos];
  view = filterItems(outline ? outline.items : [], els.filter.value);
  pos = current ? view.indexOf(current) : -1;
  renderList();
  if (pos >= 0) moveTo(pos, false);
}

export async function startReading() {
  setPlaying(false);
  setStatus(els.status, 'Reading the page structure…');
  try {
    outline = await request('READ_OUTLINE');
    els.body.hidden = false;
    view = filterItems(outline.items, els.filter.value);
    pos = -1;
    renderList();
    setStatus(els.status, `${outline.items.length} items`, 'ok');
    els.list.focus();
    speak(outlineSummary(outline), () => {
      if (view.length) { setPlaying(true); moveTo(0, true); }
    });
  } catch (err) {
    setStatus(els.status, err.message, 'error');
  }
}

function stopReading() {
  setPlaying(false);
  request('READ_CLEAR').catch(() => {});
}

function onKey(e) {
  if (!outline || e.altKey || e.ctrlKey || e.metaKey) return;
  const k = e.key.toLowerCase();
  let handled = true;
  if (k === 'arrowdown' || k === 'j') { setPlaying(false); moveTo(Math.min(view.length - 1, pos + 1), true); }
  else if (k === 'arrowup' || k === 'k') { setPlaying(false); moveTo(Math.max(0, pos - 1), true); }
  else if (k === 'home') { setPlaying(false); moveTo(0, true); }
  else if (k === 'end') { setPlaying(false); moveTo(view.length - 1, true); }
  else if (JUMP_KEYS[k]) {
    setPlaying(false);
    const to = jump(view, pos, JUMP_KEYS[k], e.shiftKey ? -1 : 1);
    if (to >= 0) moveTo(to, true); else speak(`No ${e.shiftKey ? 'earlier' : 'more'} ${JUMP_KEYS[k]}s.`);
  } else if (k === ' ') togglePlay();
  else if (k === 'enter') activate();
  else if (k === 'escape') stopReading();
  else handled = false;
  if (handled) e.preventDefault();
}

function togglePlay() {
  if (playing) { setPlaying(false); return; }
  if (!view.length) return;
  setPlaying(true);
  moveTo(pos < 0 ? 0 : pos, true);
}

async function activate() {
  const it = view[pos];
  if (!it) return;
  setPlaying(false);
  const res = await request('READ_ACTIVATE', { index: it.i }).catch((err) => ({ ok: false, error: err.message }));
  if (res.stale) { setStatus(els.status, 'The page changed. Press "Read this page" again.', 'error'); return; }
  speak(res.note === 'focused' ? `Editing ${it.text}. Type in the page.` : `Activated ${it.text}.`);
  if (res.note === 'activated') setTimeout(() => { if (!playing) setStatus(els.status, 'If the page changed, press "Read this page" again.'); }, 600);
}

export function initReadAloud() {
  els.rate.value = localStorage.getItem(RATE_KEY) || '1';
  els.rate.addEventListener('change', () => localStorage.setItem(RATE_KEY, els.rate.value));
  els.voice.addEventListener('change', () => localStorage.setItem(VOICE_KEY, els.voice.value));
  if (synth) { fillVoices(); synth.addEventListener('voiceschanged', fillVoices); }
  els.start.addEventListener('click', startReading);
  els.play.addEventListener('click', togglePlay);
  els.stop.addEventListener('click', stopReading);
  els.filter.addEventListener('change', applyFilter);
  els.list.addEventListener('keydown', onKey);
  // Leaving the panel or closing it stops the voice.
  window.addEventListener('pagehide', () => { if (synth) synth.cancel(); });
}

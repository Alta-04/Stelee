// "Set up a local model" card, shown in the side panel's model view and on
// the settings page: detects Ollama / LM Studio, lists installed models with
// a one-click "Use", and downloads a recommended model with a progress bar.

import { DEFAULT_OLLAMA_CTX } from '../lib/providers.js';
import { LMSTUDIO_URL, OLLAMA_URL, RECOMMENDED_MODELS, detectLocal, formatBytes, pullModel } from '../lib/localSetup.js';
import { getModelConfig, saveModelConfig, setActiveMode } from '../lib/storage.js';
import { $, el, setStatus } from './dom.js';
import { icon } from './icons.js';

const els = {
  box: $('local-setup'),
  body: $('local-setup-body'),
  check: $('local-check-btn'),
  status: $('local-status'),
};

let pulling = null; // AbortController of the running download

function btn(text, onClick, { primary, small = true, iconName, title } = {}) {
  const b = el('button', { className: `btn${small ? ' btn-small' : ''}${primary ? ' btn-primary' : ''}`, type: 'button', ...(title ? { title } : {}) });
  if (iconName) b.append(icon(iconName, 12));
  b.append(text);
  b.addEventListener('click', onClick);
  return b;
}

async function useModel(type, model) {
  const prev = await getModelConfig('local', { allowLocked: true });
  await saveModelConfig('local', {
    type,
    baseUrl: type === 'ollama' ? OLLAMA_URL : LMSTUDIO_URL,
    model,
    apiKey: '',
    rememberKey: true,
    numCtx: (prev && prev.type === type && prev.numCtx) || DEFAULT_OLLAMA_CTX,
  });
  await setActiveMode('local');
  setStatus(els.status, `Using ${model} on this computer. You're ready to run tasks.`, 'ok');
  render();
}

function step(n, title, ...children) {
  return el('div', { className: 'setup-step' }, el('span', { className: 'n', text: String(n) }), el('div', {}, el('strong', { text: title }), ...children));
}

function code(text) {
  const pre = el('code', { className: 'copyable', text, title: 'Click to copy' });
  pre.addEventListener('click', () => navigator.clipboard.writeText(text).then(() => setStatus(els.status, 'Copied.', 'ok')).catch(() => {}));
  return pre;
}

function installHelp() {
  return el('div', { className: 'setup-steps' },
    step(1, 'Install Ollama', el('p', { className: 'note', text: 'Free, open source, runs models on your own computer. Get it from ollama.com/download, open it once, then come back here.' }),
      btn('Open ollama.com/download', () => chrome.tabs.create({ url: 'https://ollama.com/download' }), { iconName: 'globe' })),
    step(2, 'Check again', el('p', { className: 'note', text: 'Stelee looks for Ollama on localhost:11434 (and LM Studio on localhost:1234).' })));
}

function originHelp() {
  const mac = /Mac/i.test(navigator.platform);
  const win = /Win/i.test(navigator.platform);
  const cmd = win ? 'setx OLLAMA_ORIGINS "chrome-extension://*"' : mac ? 'launchctl setenv OLLAMA_ORIGINS "chrome-extension://*"' : 'sudo systemctl edit ollama  # add: Environment="OLLAMA_ORIGINS=chrome-extension://*"';
  return el('div', { className: 'setup-steps' },
    step(1, 'Let Stelee talk to Ollama', el('p', { className: 'note', text: 'Ollama is running but only answers apps it knows. Run this once in a terminal:' }), code(cmd)),
    step(2, 'Restart Ollama', el('p', { className: 'note', text: 'Quit Ollama (tray or menu bar icon) and open it again, then press Check again.' })));
}

function installedList(found, current) {
  const list = el('ul', { className: 'list setup-models' });
  const rows = [
    ...found.ollama.models.map((m) => ({ type: 'ollama', name: m.name, meta: `Ollama · ${formatBytes(m.size)}` })),
    ...found.lmstudio.models.map((id) => ({ type: 'lmstudio', name: id, meta: 'LM Studio' })),
  ];
  for (const r of rows.slice(0, 30)) {
    const inUse = current && current.type === r.type && current.model === r.name;
    list.append(el('li', {},
      el('div', { className: 'item-title' }, el('span', { className: 't', text: r.name }), inUse ? el('span', { className: 'badge done', text: 'in use' }) : null),
      el('div', { className: 'item-meta', text: r.meta }),
      inUse ? null : el('div', { className: 'item-actions' }, btn('Use', () => useModel(r.type, r.name), { iconName: 'check' }))));
  }
  return list;
}

function recommendations(found) {
  const have = new Set(found.ollama.models.map((m) => m.name));
  const wrap = el('div', { className: 'setup-recs' });
  for (const m of RECOMMENDED_MODELS) {
    const installed = have.has(m.id);
    const bar = el('div', { className: 'meter', hidden: '' }, el('span'));
    const line = el('div', { className: 'item-meta' });
    const card = el('div', { className: `rec${m.recommended ? ' rec-main' : ''}` },
      el('div', { className: 'item-title' }, el('span', { className: 't', text: `${m.title} · ${m.id}` }), m.recommended ? el('span', { className: 'badge', text: 'recommended' }) : null),
      el('div', { className: 'item-meta', text: `${m.size} download · needs about ${m.ram}` }),
      el('p', { className: 'note', text: m.blurb }), bar, line);
    const actions = el('div', { className: 'item-actions' });
    if (installed) {
      actions.append(btn('Use', () => useModel('ollama', m.id), { primary: m.recommended, iconName: 'check' }));
    } else {
      const get = btn(`Download ${m.size}`, async () => {
        if (pulling) return;
        pulling = new AbortController();
        get.disabled = true;
        bar.hidden = false;
        const cancel = btn('Cancel', () => pulling && pulling.abort());
        actions.append(cancel);
        try {
          await pullModel(m.id, {
            signal: pulling.signal,
            onProgress: (s) => {
              const pct = s.total ? Math.floor((s.completed / s.total) * 100) : 0;
              bar.style.setProperty('--fill', `${pct}%`);
              line.textContent = s.total ? `${pct}% · ${formatBytes(s.completed)} of ${formatBytes(s.total)}` : s.status;
            },
          });
          pulling = null;
          await useModel('ollama', m.id);
          return;
        } catch (err) {
          line.textContent = err.name === 'AbortError' ? 'Download cancelled. Ollama keeps the finished parts, so trying again resumes it.' : err.message;
        }
        pulling = null;
        get.disabled = false;
        cancel.remove();
      }, { primary: m.recommended, iconName: 'download', title: 'Ollama downloads the model from its library. Nothing about you is sent.' });
      actions.append(get);
    }
    card.append(actions);
    wrap.append(card);
  }
  return wrap;
}

async function render() {
  if (!els.box) return;
  els.check.disabled = true;
  if (!pulling) setStatus(els.status, 'Looking for local model apps…');
  try {
    const [found, current] = await Promise.all([detectLocal(), getModelConfig('local', { allowLocked: true })]);
    if (pulling) return; // keep the running download on screen
    els.body.textContent = '';
    if (found.ollama.state === 'missing' && found.lmstudio.state === 'missing') {
      els.body.append(installHelp());
      setStatus(els.status, 'No local model app found.');
      return;
    }
    if (found.ollama.state === 'forbidden') els.body.append(originHelp());
    const total = found.ollama.models.length + found.lmstudio.models.length;
    const parts = [];
    if (found.ollama.state === 'ready') parts.push(`Ollama${found.ollama.version ? ` ${found.ollama.version}` : ''}`);
    if (found.lmstudio.state === 'ready') parts.push('LM Studio');
    setStatus(els.status, parts.length ? `Found ${parts.join(' and ')} · ${total} model${total === 1 ? '' : 's'}` : '', 'ok');
    if (total) {
      els.body.append(el('div', { className: 'group-label', text: 'On this computer' }), installedList(found, current));
    }
    if (found.ollama.state === 'ready') {
      els.body.append(el('div', { className: 'group-label', text: total ? 'Get another' : 'Pick a model to download' }), recommendations(found));
    }
  } finally {
    els.check.disabled = false;
  }
}

export function refreshLocalSetup() {
  return render();
}

export function initLocalSetup() {
  if (!els.box) return;
  els.check.addEventListener('click', render);
  // Only probe localhost when the card is actually visible.
  const io = new IntersectionObserver((entries) => { if (entries.some((e) => e.isIntersecting)) { io.disconnect(); render(); } });
  io.observe(els.box);
}


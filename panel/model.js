// Model settings (side panel and settings page): local/cloud toggle,
// provider presets, test connection, key lock.

import { CLOUD_PROVIDERS, DEFAULT_OLLAMA_CTX, LOCAL_PROVIDERS, PROVIDER_PRESETS, listModels } from '../lib/providers.js';
import {
  disableKeyLock, enableKeyLock, getActiveMode, getModelConfig, isKeyLockEnabled, isUnlocked, lockKeys,
  saveModelConfig, setActiveMode, unlockKeys,
} from '../lib/storage.js';
import { $, flash, setStatus } from './dom.js';

const els = {
  pill: $('model-pill'),
  pillText: $('model-pill-text'),
  modeToggle: $('mode-toggle'),
  provider: $('provider-select'),
  baseUrl: $('base-url'),
  baseUrlField: $('baseurl-field'),
  apiKey: $('api-key'),
  apiKeyField: $('apikey-field'),
  rememberKey: $('remember-key'),
  toggleKey: $('toggle-key-visibility'),
  model: $('model-name'),
  modelList: $('model-list'),
  numCtx: $('num-ctx'),
  numCtxField: $('numctx-field'),
  save: $('save-model-btn'),
  test: $('test-model-btn'),
  status: $('model-status'),
  lockState: $('lock-state'),
  lockPass: $('lock-pass'),
  lockEnable: $('lock-enable-btn'),
  lockUnlock: $('lock-unlock-btn'),
  lockLock: $('lock-lock-btn'),
  lockDisable: $('lock-disable-btn'),
  lockStatus: $('lock-status'),
};

let mode = 'local';
let formLocked = false; // the stored key is encrypted and the form could not show it
const listeners = new Set();
export function onModelChange(fn) { listeners.add(fn); }

function populateProviders() {
  els.provider.textContent = '';
  for (const key of mode === 'local' ? LOCAL_PROVIDERS : CLOUD_PROVIDERS) {
    const opt = document.createElement('option');
    opt.value = key;
    opt.textContent = PROVIDER_PRESETS[key].label;
    els.provider.appendChild(opt);
  }
}

function applyPreset(key, { keepValues = false } = {}) {
  const preset = PROVIDER_PRESETS[key];
  if (!preset) return;
  if (!keepValues) {
    els.baseUrl.value = preset.baseUrl;
    els.model.value = preset.defaultModel || '';
    els.modelList.textContent = '';
  }
  els.baseUrl.placeholder = preset.baseUrl || 'https://your-server/v1';
  els.apiKeyField.hidden = !preset.needsKey && key !== 'custom';
  els.numCtxField.hidden = preset.kind !== 'ollama';
  if (!els.numCtx.value) els.numCtx.value = DEFAULT_OLLAMA_CTX;
}

function formConfig() {
  return {
    type: els.provider.value,
    baseUrl: els.baseUrl.value.trim(),
    model: els.model.value.trim(),
    apiKey: els.apiKey.value.trim(),
    rememberKey: els.rememberKey.checked,
    numCtx: Number(els.numCtx.value) || DEFAULT_OLLAMA_CTX,
  };
}

async function refreshPill() {
  const config = await getModelConfig(mode, { allowLocked: true });
  const label = mode === 'local' ? 'Local' : 'Cloud';
  const set = Boolean(config && config.model);
  for (const fn of listeners) fn(config);
  if (!els.pill) return; // the settings page has no header button
  els.pillText.textContent = set ? config.model : 'No model';
  els.pill.classList.toggle('unset', !set);
  els.pill.classList.toggle('locked', Boolean(set && config.locked));
  els.pill.title = set ? `${label} model: ${config.model}${config.locked ? ' (key locked)' : ''}. Open model settings` : 'No model set. Open model settings';
}

async function loadMode(newMode) {
  mode = newMode;
  for (const b of els.modeToggle.querySelectorAll('.seg-btn')) b.setAttribute('aria-checked', String(b.dataset.mode === mode));
  const setup = document.getElementById('local-setup');
  if (setup) setup.hidden = mode !== 'local';
  populateProviders();
  const config = await getModelConfig(mode, { allowLocked: true });
  formLocked = Boolean(config && config.locked);
  els.apiKey.placeholder = formLocked ? 'locked: unlock below to see or change it' : 'paste API key';
  if (config && PROVIDER_PRESETS[config.type]) {
    els.provider.value = config.type;
    applyPreset(config.type, { keepValues: true });
    els.baseUrl.value = config.baseUrl || PROVIDER_PRESETS[config.type].baseUrl;
    els.model.value = config.model || '';
    els.apiKey.value = config.apiKey || '';
    els.rememberKey.checked = config.rememberKey !== false;
    els.numCtx.value = config.numCtx || DEFAULT_OLLAMA_CTX;
  } else {
    applyPreset(els.provider.value);
    els.apiKey.value = '';
    els.rememberKey.checked = true;
  }
  setStatus(els.status, '');
  await refreshPill();
}

export async function initModelTab() {
  els.modeToggle.addEventListener('click', async (e) => {
    const btn = e.target.closest('.seg-btn');
    if (!btn || btn.dataset.mode === mode) return;
    await setActiveMode(btn.dataset.mode);
    await loadMode(btn.dataset.mode);
  });
  els.provider.addEventListener('change', () => applyPreset(els.provider.value));
  els.toggleKey.addEventListener('click', () => {
    const show = els.apiKey.type === 'password';
    els.apiKey.type = show ? 'text' : 'password';
    els.toggleKey.textContent = show ? 'Hide' : 'Show';
  });
  els.save.addEventListener('click', async () => {
    const config = formConfig();
    if (!config.model) { setStatus(els.status, 'Enter a model name (Test connection lists the available ones).', 'error'); return; }
    if (formLocked && !config.apiKey && els.apiKeyField.hidden === false) { setStatus(els.status, 'Your saved key is locked: unlock it below first, or paste the key again.', 'error'); return; }
    try {
      await saveModelConfig(mode, config);
    } catch (err) {
      setStatus(els.status, err.message, 'error');
      return;
    }
    await setActiveMode(mode);
    flash(els.status, 'Saved.');
    await refreshPill();
  });
  els.test.addEventListener('click', async () => {
    els.test.disabled = true;
    setStatus(els.status, 'Connecting…');
    try {
      const models = await listModels(formConfig());
      els.modelList.textContent = '';
      for (const m of models.slice(0, 300)) {
        const opt = document.createElement('option');
        opt.value = m;
        els.modelList.appendChild(opt);
      }
      const current = els.model.value.trim();
      const known = !current || models.includes(current);
      setStatus(els.status, `Connected: ${models.length} model${models.length === 1 ? '' : 's'} available${known ? '' : `, but "${current}" is not one of them`}.`, known ? 'ok' : 'error');
      if (!current && models.length) els.model.value = models[0];
    } catch (err) {
      setStatus(els.status, err.message, 'error');
    } finally {
      els.test.disabled = false;
    }
  });
  initKeyLock();
  // Follow saves made in another Stelee page (panel <-> settings page).
  chrome.storage.onChanged.addListener(async (changes, area) => {
    if (area !== 'local' || !Object.keys(changes).some((k) => k.startsWith('stelee:model-config:') || k === 'stelee:active-mode')) return;
    const form = els.modeToggle.closest('.box');
    if (form && form.contains(document.activeElement)) { refreshPill(); return; } // don't reset a form being edited
    await loadMode(await getActiveMode());
  });
  await loadMode(await getActiveMode());
}

// ----- key lock -----

async function renderLockState() {
  const on = await isKeyLockEnabled();
  const open = on && (await isUnlocked());
  els.lockState.textContent = !on ? 'Lock is off: remembered keys are stored as plain text in this browser profile.'
    : open ? 'Lock is on and unlocked for this browser session.' : 'Lock is on and locked: tasks will ask you to unlock.';
  els.lockEnable.hidden = on;
  els.lockUnlock.hidden = !on || open;
  els.lockLock.hidden = !open;
  els.lockDisable.hidden = !on;
}

function initKeyLock() {
  const act = (btn, fn, done) => btn.addEventListener('click', async () => {
    btn.disabled = true;
    try {
      await fn(els.lockPass.value);
      els.lockPass.value = '';
      flash(els.lockStatus, done);
      await loadMode(mode);
    } catch (err) {
      setStatus(els.lockStatus, err.message, 'error');
    } finally {
      btn.disabled = false;
      renderLockState();
    }
  });
  act(els.lockEnable, enableKeyLock, 'Lock on. Keys are encrypted.');
  act(els.lockUnlock, unlockKeys, 'Unlocked.');
  act(els.lockLock, () => lockKeys(), 'Locked.');
  act(els.lockDisable, disableKeyLock, 'Lock off.');
  els.lockPass.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    const btn = [els.lockUnlock, els.lockEnable].find((b) => !b.hidden);
    if (btn) btn.click();
  });
  chrome.storage.onChanged.addListener((changes, area) => { if (area === 'session') renderLockState(); });
  renderLockState();
}

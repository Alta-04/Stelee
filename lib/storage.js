// Persistent settings, shared by the side panel and the service worker.
//
// API keys: when "remember key" is off, the key lives in
// chrome.storage.session (memory only, cleared when the browser closes)
// instead of chrome.storage.local.

import { sanitizeRules } from './siteRules.js';

const KEYS = {
  model: (mode) => `stelee:model-config:${mode}`,
  sessionKey: (mode) => `stelee:api-key:${mode}`,
  activeMode: 'stelee:active-mode',
  profile: 'stelee:profile',
  agent: 'stelee:agent-settings',
  keyLock: 'stelee:key-lock',
  unlockedKey: 'stelee:unlocked-key', // session storage only
  tasks: 'stelee:saved-tasks',
  history: 'stelee:run-history',
  macros: 'stelee:macros',
  watchers: 'stelee:watchers',
  siteRules: 'stelee:site-rules',
  pending: 'stelee:pending-panel-action', // session storage: shortcut/omnibox/context-menu hand-off
};

const LEGACY = {
  'web-use:model-config:local': KEYS.model('local'),
  'web-use:model-config:cloud': KEYS.model('cloud'),
  'web-use:saved-profile': KEYS.profile,
};

export const DEFAULT_AGENT_SETTINGS = {
  maxSteps: 25,
  detail: 'compact', // 'compact' | 'lossless'
  vision: 'off', // 'off' | 'auto' (the model asks with the look tool) | 'always' (every step)
  approveEach: false, // ask before every action
  confirmRisky: true, // ask before submit/pay/delete-like clicks and scripts
  guardNavigation: true, // ask before opening sites the task didn't mention, or URLs carrying data
  allowScript: false, // expose the run_script tool at all
  allowDownloads: false, // block file downloads started during a run
  diffs: true, // send only page changes when staying on the same page
  redactProfile: true, // mask the user's own saved details wherever they appear
  groupTabs: true, // put the task's tabs in a "Stelee" tab group
  showCursor: true, // animated cursor + narration bubble on the page
  timeline: true, // small local thumbnails per step (never sent anywhere)
  tokenBudget: 0, // stop a run once it has used this many tokens (0 = no limit)
};

let migrated = null;
/** Moves values saved under the old "web-use:" keys. Safe to call repeatedly. */
export function migrateLegacyKeys() {
  if (!migrated) {
    migrated = (async () => {
      const old = await chrome.storage.local.get(Object.keys(LEGACY));
      const updates = {};
      for (const [oldKey, newKey] of Object.entries(LEGACY)) if (old[oldKey] !== undefined) updates[newKey] = old[oldKey];
      if (Object.keys(updates).length) {
        const existing = await chrome.storage.local.get(Object.keys(updates));
        for (const k of Object.keys(updates)) if (existing[k] !== undefined) delete updates[k]; // never overwrite newer data
        if (Object.keys(updates).length) await chrome.storage.local.set(updates);
        await chrome.storage.local.remove(Object.keys(old));
      }
    })();
  }
  return migrated;
}

export async function getActiveMode() {
  const d = await chrome.storage.local.get(KEYS.activeMode);
  return d[KEYS.activeMode] === 'cloud' ? 'cloud' : 'local';
}

export async function setActiveMode(mode) {
  await chrome.storage.local.set({ [KEYS.activeMode]: mode });
}

export class KeysLockedError extends Error {
  constructor() { super('Your API keys are locked. Unlock them with your passphrase in the Model tab.'); this.name = 'KeysLockedError'; }
}

export async function getModelConfig(mode, { allowLocked = false } = {}) {
  await migrateLegacyKeys();
  const local = (await chrome.storage.local.get(KEYS.model(mode)))[KEYS.model(mode)] || null;
  if (!local) return null;
  const config = { rememberKey: true, ...local };
  if (config.apiKeyEnc) {
    const key = await unlockedKey();
    if (key) config.apiKey = await decryptString(key, config.apiKeyEnc);
    else if (allowLocked) { config.apiKey = ''; config.locked = true; } else throw new KeysLockedError();
    delete config.apiKeyEnc;
  }
  if (!config.apiKey && !config.locked) {
    const s = await chrome.storage.session.get(KEYS.sessionKey(mode));
    config.apiKey = s[KEYS.sessionKey(mode)] || '';
  }
  return config;
}

export async function saveModelConfig(mode, config) {
  const { apiKey = '', rememberKey = true, locked: _locked, ...rest } = config;
  if (rememberKey) {
    let stored = { ...rest, rememberKey, apiKey };
    if (apiKey && (await isKeyLockEnabled())) {
      const key = await unlockedKey();
      if (!key) throw new KeysLockedError();
      stored = { ...rest, rememberKey, apiKey: '', apiKeyEnc: await encryptString(key, apiKey) };
    }
    await chrome.storage.local.set({ [KEYS.model(mode)]: stored });
    await chrome.storage.session.remove(KEYS.sessionKey(mode));
  } else {
    await chrome.storage.local.set({ [KEYS.model(mode)]: { ...rest, rememberKey, apiKey: '' } });
    await chrome.storage.session.set({ [KEYS.sessionKey(mode)]: apiKey });
  }
}

/** The model config for whichever mode (local/cloud) is currently selected. */
export async function getActiveModelConfig() {
  const mode = await getActiveMode();
  const config = await getModelConfig(mode);
  if (!config || !config.model) throw new Error('Set up and save a model first (Model tab).');
  return config;
}

export async function getProfile() {
  await migrateLegacyKeys();
  return (await chrome.storage.local.get(KEYS.profile))[KEYS.profile] || null;
}

export async function saveProfile(profile) {
  await chrome.storage.local.set({ [KEYS.profile]: profile });
}

export async function getAgentSettings() {
  const d = await chrome.storage.local.get(KEYS.agent);
  return { ...DEFAULT_AGENT_SETTINGS, ...(d[KEYS.agent] || {}) };
}

export async function saveAgentSettings(settings) {
  await chrome.storage.local.set({ [KEYS.agent]: { ...DEFAULT_AGENT_SETTINGS, ...settings } });
}

// ---------------------------------------------------------------------
// Optional passphrase lock for remembered API keys.
// AES-GCM with a PBKDF2-SHA-256 key. While unlocked, the derived key is kept
// in chrome.storage.session (memory only, extension pages + worker only).
// ---------------------------------------------------------------------

const PBKDF2_ITERATIONS = 310000;
const CHECK_TEXT = 'stelee-key-check';
const enc = new TextEncoder();
const dec = new TextDecoder();
const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function deriveKey(passphrase, salt) {
  const base = await crypto.subtle.importKey('raw', enc.encode(passphrase), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: PBKDF2_ITERATIONS, hash: 'SHA-256' },
    base, { name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt'],
  );
}

export async function encryptString(key, text) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(text));
  return { iv: b64(iv), data: b64(data) };
}

export async function decryptString(key, box) {
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(box.iv) }, key, unb64(box.data));
  return dec.decode(plain);
}

export async function isKeyLockEnabled() {
  return Boolean((await chrome.storage.local.get(KEYS.keyLock))[KEYS.keyLock]);
}

async function unlockedKey() {
  const jwk = (await chrome.storage.session.get(KEYS.unlockedKey))[KEYS.unlockedKey];
  if (!jwk) return null;
  return crypto.subtle.importKey('jwk', jwk, { name: 'AES-GCM' }, true, ['encrypt', 'decrypt']);
}

export async function isUnlocked() {
  return Boolean(await unlockedKey());
}

async function rememberUnlocked(key) {
  await chrome.storage.session.set({ [KEYS.unlockedKey]: await crypto.subtle.exportKey('jwk', key) });
}

async function forEachStoredConfig(fn) {
  for (const mode of ['local', 'cloud']) {
    const k = KEYS.model(mode);
    const cfg = (await chrome.storage.local.get(k))[k];
    if (cfg) {
      const next = await fn(cfg);
      if (next) await chrome.storage.local.set({ [k]: next });
    }
  }
}

/** Turns the lock on and encrypts any remembered keys. */
export async function enableKeyLock(passphrase) {
  if (!passphrase || passphrase.length < 8) throw new Error('Use a passphrase of at least 8 characters.');
  if (await isKeyLockEnabled()) throw new Error('The lock is already on.');
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await deriveKey(passphrase, salt);
  await chrome.storage.local.set({ [KEYS.keyLock]: { salt: b64(salt), iterations: PBKDF2_ITERATIONS, check: await encryptString(key, CHECK_TEXT) } });
  await rememberUnlocked(key);
  await forEachStoredConfig(async (cfg) => (cfg.apiKey ? { ...cfg, apiKey: '', apiKeyEnc: await encryptString(key, cfg.apiKey) } : null));
}

export async function unlockKeys(passphrase) {
  const lock = (await chrome.storage.local.get(KEYS.keyLock))[KEYS.keyLock];
  if (!lock) return true;
  const key = await deriveKey(passphrase, unb64(lock.salt));
  try {
    if ((await decryptString(key, lock.check)) !== CHECK_TEXT) throw new Error();
  } catch {
    throw new Error('Wrong passphrase.');
  }
  await rememberUnlocked(key);
  return true;
}

export async function lockKeys() {
  await chrome.storage.session.remove(KEYS.unlockedKey);
}

/** Turns the lock off (needs the passphrase) and stores keys unencrypted again. */
export async function disableKeyLock(passphrase) {
  await unlockKeys(passphrase);
  const key = await unlockedKey();
  await forEachStoredConfig(async (cfg) => {
    if (!cfg.apiKeyEnc) return null;
    const { apiKeyEnc, ...rest } = cfg;
    return { ...rest, apiKey: await decryptString(key, apiKeyEnc) };
  });
  await chrome.storage.local.remove(KEYS.keyLock);
  await lockKeys();
}

// ---------------------------------------------------------------------
// Saved tasks, run history, macros, watchers
// ---------------------------------------------------------------------

async function getList(key) {
  return (await chrome.storage.local.get(key))[key] || [];
}

async function setList(key, list) {
  await chrome.storage.local.set({ [key]: list });
}

export const newId = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

export const getSavedTasks = () => getList(KEYS.tasks);
export async function saveTask(task) {
  const list = (await getSavedTasks()).filter((t) => t.goal !== task.goal);
  list.unshift({ id: newId(), name: task.name || task.goal.slice(0, 60), goal: task.goal });
  await setList(KEYS.tasks, list.slice(0, 50));
}
export async function deleteTask(id) {
  await setList(KEYS.tasks, (await getSavedTasks()).filter((t) => t.id !== id));
}

export const getRunHistory = () => getList(KEYS.history);
export async function addRunHistory(entry) {
  const list = await getRunHistory();
  list.unshift({ id: newId(), ...entry });
  await setList(KEYS.history, list.slice(0, 30));
}
export async function clearRunHistory() {
  await setList(KEYS.history, []);
}

export const getMacros = () => getList(KEYS.macros);
export async function saveMacro(macro) {
  const list = await getMacros();
  const entry = { id: newId(), createdAt: new Date().toISOString(), ...macro };
  list.unshift(entry);
  await setList(KEYS.macros, list.slice(0, 50));
  return entry;
}
/** Changes fields of one recording (e.g. its schedule). Returns the updated entry or null. */
export async function updateMacro(id, patch) {
  const list = await getMacros();
  const i = list.findIndex((m) => m.id === id);
  if (i < 0) return null;
  list[i] = { ...list[i], ...patch };
  await setList(KEYS.macros, list);
  return list[i];
}
export async function deleteMacro(id) {
  await setList(KEYS.macros, (await getMacros()).filter((m) => m.id !== id));
}

export const getWatchers = () => getList(KEYS.watchers);
export async function saveWatchers(list) {
  await setList(KEYS.watchers, list);
}

export async function getSiteRules() {
  return sanitizeRules((await chrome.storage.local.get(KEYS.siteRules))[KEYS.siteRules]);
}
export async function saveSiteRules(rules) {
  await chrome.storage.local.set({ [KEYS.siteRules]: sanitizeRules(rules) });
}

/** Shortcut / omnibox / context-menu hand-off to the side panel. */
export async function setPendingPanelAction(action) {
  await chrome.storage.session.set({ [KEYS.pending]: { ...action, at: Date.now() } });
}
export async function takePendingPanelAction() {
  const v = (await chrome.storage.session.get(KEYS.pending))[KEYS.pending];
  if (v) await chrome.storage.session.remove(KEYS.pending);
  return v && Date.now() - v.at < 60000 ? v : null;
}

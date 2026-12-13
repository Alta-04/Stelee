// Backup, restore and delete-everything for the settings page.
//
// A backup never contains API keys, the key lock, or model connection
// settings. Import only accepts plain, validated data: a backup file from
// someone else can't point the agent at another server, enable scripts or
// downloads, or add page watchers.

import { DEFAULT_AGENT_SETTINGS, getAgentSettings, getMacros, getProfile, getRunHistory, getSavedTasks, getSiteRules, newId } from './storage.js';
import { sanitizeRules } from './siteRules.js';
import { PROFILE_FIELDS } from './profile.js';
import { getTool } from './agent/tools.js';

export const BACKUP_FORMAT = 'stelee-backup';
export const BACKUP_VERSION = 1;
const MAX_TASKS = 50;
const MAX_MACROS = 50;
const MAX_STEPS = 200;
// Settings an imported file may never switch on.
const NEVER_IMPORT_ON = ['allowScript', 'allowDownloads'];

const K = {
  agent: 'stelee:agent-settings',
  profile: 'stelee:profile',
  tasks: 'stelee:saved-tasks',
  macros: 'stelee:macros',
  sites: 'stelee:site-rules',
};

export async function exportData({ includeProfile = false } = {}) {
  const [settings, tasks, macros, history, profile, siteRules] = await Promise.all([
    getAgentSettings(), getSavedTasks(), getMacros(), getRunHistory(), includeProfile ? getProfile() : null, getSiteRules(),
  ]);
  const data = { agentSettings: settings, siteRules, tasks, recordings: macros, history };
  if (includeProfile && profile) data.profile = profile;
  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    exportedAt: new Date().toISOString(),
    note: 'Stelee backup. Contains no API keys or model settings.',
    data,
  };
}

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');

function cleanSettings(raw, current) {
  const out = {};
  const skipped = [];
  for (const [key, def] of Object.entries(DEFAULT_AGENT_SETTINGS)) {
    if (!(key in raw) || typeof raw[key] !== typeof def) continue;
    if (NEVER_IMPORT_ON.includes(key) && raw[key] === true && !current[key]) { skipped.push(key); continue; }
    out[key] = raw[key];
  }
  if ('maxSteps' in out) out.maxSteps = Math.max(1, Math.min(100, Math.round(out.maxSteps) || 25));
  if ('tokenBudget' in out) out.tokenBudget = Math.max(0, Math.min(100_000_000, Math.round(out.tokenBudget) || 0));
  if ('detail' in out && !['compact', 'lossless'].includes(out.detail)) delete out.detail;
  if ('vision' in out && !['off', 'auto', 'always'].includes(out.vision)) delete out.vision;
  return { settings: out, skipped };
}

function cleanTarget(t) {
  if (!isObj(t)) return undefined;
  const out = {};
  for (const [k, v] of Object.entries(t)) {
    if (typeof v === 'string') out[k] = v.slice(0, 300);
    else if (typeof v === 'number' || typeof v === 'boolean') out[k] = v;
  }
  return out;
}

function cleanStep(s) {
  if (!isObj(s) || typeof s.name !== 'string') return null;
  const tool = getTool(s.name);
  if (!tool || !tool.toAction || tool.gatedBy) return null; // unknown, non-action, or script steps
  const input = {};
  for (const [k, v] of Object.entries(isObj(s.input) ? s.input : {})) {
    if (!(k in tool.params) && k !== 'thought') continue;
    if (typeof v === 'string') input[k] = v.slice(0, 2000);
    else if (typeof v === 'number' || typeof v === 'boolean') input[k] = v;
  }
  return { name: s.name, input, target: cleanTarget(s.target), url: str(s.url, 2000) };
}

/**
 * Validates a parsed backup file and merges it into storage.
 * Returns counts of what was imported and what was refused.
 */
export async function importData(file) {
  if (!isObj(file) || file.format !== BACKUP_FORMAT || !isObj(file.data)) throw new Error('This is not a Stelee backup file.');
  if (Number(file.version) > BACKUP_VERSION) throw new Error('This backup was made by a newer version of Stelee.');
  const d = file.data;
  const result = { settings: false, tasks: 0, recordings: 0, recordingsRefused: 0, sites: 0, profile: false, skippedSettings: [] };
  const updates = {};

  if (isObj(d.agentSettings)) {
    const current = await getAgentSettings();
    const { settings, skipped } = cleanSettings(d.agentSettings, current);
    if (Object.keys(settings).length) {
      updates[K.agent] = { ...current, ...settings };
      result.settings = true;
    }
    result.skippedSettings = skipped;
  }

  if (Array.isArray(d.tasks)) {
    const existing = await getSavedTasks();
    const goals = new Set(existing.map((t) => t.goal));
    const added = [];
    for (const t of d.tasks.slice(0, MAX_TASKS)) {
      const goal = str(isObj(t) ? t.goal : '', 2000).trim();
      if (!goal || goals.has(goal)) continue;
      goals.add(goal);
      added.push({ id: newId(), name: str(t.name, 120) || goal.slice(0, 60), goal });
    }
    if (added.length) updates[K.tasks] = [...added, ...existing].slice(0, MAX_TASKS);
    result.tasks = added.length;
  }

  const recs = Array.isArray(d.recordings) ? d.recordings : Array.isArray(d.macros) ? d.macros : null;
  if (recs) {
    const added = [];
    for (const m of recs.slice(0, MAX_MACROS)) {
      if (!isObj(m) || !Array.isArray(m.steps) || !m.steps.length || m.steps.length > MAX_STEPS) { result.recordingsRefused++; continue; }
      const steps = m.steps.map(cleanStep);
      if (steps.some((s) => !s)) { result.recordingsRefused++; continue; } // never import a partial recording
      // Schedules are not imported: a file from elsewhere must not start running things on its own.
      const entry = { id: newId(), createdAt: str(m.createdAt, 40) || new Date().toISOString(), name: str(m.name, 120) || 'Imported recording', goal: str(m.goal, 2000), steps };
      if (/^https?:\/\//i.test(str(m.startUrl, 2000))) entry.startUrl = str(m.startUrl, 2000);
      if (m.taught === true) entry.taught = true;
      added.push(entry);
    }
    if (added.length) updates[K.macros] = [...added, ...(await getMacros())].slice(0, MAX_MACROS);
    result.recordings = added.length;
  }

  // Site rules only ever get stricter on import: lists are merged, nothing is removed.
  if (isObj(d.siteRules)) {
    const incoming = sanitizeRules(d.siteRules);
    const current = await getSiteRules();
    const merged = {
      mode: current.mode,
      blocked: [...new Set([...current.blocked, ...incoming.blocked])].slice(0, 500),
      allowed: [...new Set([...current.allowed, ...incoming.allowed])].slice(0, 500),
    };
    if (incoming.mode === 'allowlist' && merged.allowed.length) merged.mode = 'allowlist';
    result.sites = merged.blocked.length - current.blocked.length + merged.allowed.length - current.allowed.length;
    if (result.sites || merged.mode !== current.mode) updates[K.sites] = merged;
  }

  if (isObj(d.profile)) {
    const profile = { ...((await getProfile()) || {}) };
    let any = false;
    for (const f of PROFILE_FIELDS) {
      const v = str(d.profile[f.key], 500).trim();
      if (v) { profile[f.key] = v; any = true; }
    }
    if (any) { updates[K.profile] = profile; result.profile = true; }
  }

  if (Object.keys(updates).length) await chrome.storage.local.set(updates);
  return result;
}

/** Removes everything Stelee stores: settings, keys, saved info, history, watchers. */
export async function deleteAllData() {
  await chrome.storage.local.clear();
  await chrome.storage.session.clear();
  try {
    await chrome.alarms.clear('stelee-watch');
    await chrome.alarms.clear('stelee-schedule');
  } catch { /* no alarms permission in tests */ }
  try {
    for (const k of Object.keys(localStorage)) if (k.startsWith('stelee:')) localStorage.removeItem(k);
  } catch { /* no localStorage */ }
}

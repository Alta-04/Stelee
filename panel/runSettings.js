// The agent's run settings form, shared by the side panel and the settings
// page (both use the same element ids). Changes save immediately and every
// open page follows changes made in another.

import { getAgentSettings, saveAgentSettings } from '../lib/storage.js';

const AGENT_KEY = 'stelee:agent-settings';

// setting key -> [element id, kind]
export const SETTINGS = {
  maxSteps: ['set-maxsteps', 'number'],
  detail: ['set-detail', 'select'],
  vision: ['set-vision', 'select'],
  guardNavigation: ['set-guardnav', 'check'],
  confirmRisky: ['set-confirmrisky', 'check'],
  approveEach: ['set-approveeach', 'check'],
  allowDownloads: ['set-allowdownloads', 'check'],
  allowScript: ['set-allowscript', 'check'],
  redactProfile: ['set-redactprofile', 'check'],
  diffs: ['set-diffs', 'check'],
  showCursor: ['set-showcursor', 'check'],
  groupTabs: ['set-grouptabs', 'check'],
  timeline: ['set-timeline', 'check'],
  tokenBudget: ['set-tokenbudget', 'budget'],
};

const input = (id) => document.getElementById(id);

export function readSettings() {
  const out = {};
  for (const [key, [id, kind]] of Object.entries(SETTINGS)) {
    const el = input(id);
    if (kind === 'check') out[key] = el.checked;
    else if (kind === 'number') out[key] = Math.max(1, Math.min(100, Number(el.value) || 25));
    else if (kind === 'budget') out[key] = Math.max(0, Math.round(Number(el.value) || 0));
    else out[key] = el.value;
  }
  return out;
}

export function writeSettings(s) {
  for (const [key, [id, kind]] of Object.entries(SETTINGS)) {
    const el = input(id);
    let v = s[key];
    if (key === 'vision') v = v === true ? 'always' : v === false || v == null ? 'off' : v;
    if (kind === 'budget') {
      v = String(Math.max(0, Math.round(Number(v) || 0)));
      // A limit set elsewhere (e.g. an imported backup) that isn't one of the presets.
      if (![...el.options].some((o) => o.value === v)) el.append(new Option(`${Number(v).toLocaleString()} tokens`, v));
    }
    if (kind === 'check') el.checked = Boolean(v); else el.value = v;
  }
}

/** Fills the form, saves on every change, and follows changes from other pages. */
export async function bindRunSettings(onChange = () => {}) {
  writeSettings(await getAgentSettings());
  onChange();
  for (const [id] of Object.values(SETTINGS)) {
    input(id).addEventListener('change', async () => { await saveAgentSettings(readSettings()); onChange(); });
  }
  chrome.storage.onChanged.addListener(async (changes, area) => {
    if (area !== 'local' || !changes[AGENT_KEY]) return;
    const active = document.activeElement;
    if (active && Object.values(SETTINGS).some(([id]) => id === active.id) && active.type === 'number') return; // don't fight typing
    writeSettings(await getAgentSettings());
    onChange();
  });
}

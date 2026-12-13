// Per-site rules in the side panel: follows the active tab of this window,
// shows a notice when Stelee is off there, and offers one-click
// "Never on this site" / "Allow here".

import { getSiteRules, saveSiteRules } from '../lib/storage.js';
import { hostMatches, hostOfUrl, normalizePattern, siteDecision } from '../lib/siteRules.js';
import { $, panelWindowId } from './dom.js';

const RULES_KEY = 'stelee:site-rules';
const listeners = new Set();
let state = { url: '', host: '', blocked: null };

const els = {
  note: $('site-note'),
  noteText: $('site-note-text'),
  noteBtn: $('site-note-btn'),
  current: $('site-current'),
  blockBtn: $('site-block-btn'),
};

/** The current tab's site decision: { url, host, blocked: reason | null } */
export function currentSite() {
  return state;
}

/** Called with the new state whenever the tab or the rules change. */
export function onSiteChange(fn) {
  listeners.add(fn);
  fn(state);
}

async function activeUrl() {
  const windowId = await panelWindowId();
  const [tab] = await chrome.tabs.query(windowId == null ? { active: true, lastFocusedWindow: true } : { active: true, windowId });
  return (tab && tab.url) || '';
}

async function refresh() {
  const url = await activeUrl().catch(() => '');
  const rules = await getSiteRules();
  const d = siteDecision(rules, url);
  state = { url, host: hostOfUrl(url), blocked: d.ok ? null : d.reason, rules };
  render();
  for (const fn of listeners) fn(state);
}

function render() {
  const { host, blocked, rules } = state;
  els.current.textContent = host || 'No website open';
  els.blockBtn.disabled = !host;
  els.blockBtn.querySelector('span').textContent = blocked ? 'Allow here' : 'Never on this site';
  els.note.hidden = !blocked;
  if (blocked) {
    const explicit = rules && rules.blocked.some((p) => hostMatches(p, host));
    els.noteText.textContent = explicit
      ? `Stelee is off on ${host}. You blocked this site, so tasks, replays and Ask won't touch it.`
      : `Stelee is off on ${host}. You only allow listed sites, and this one isn't on the list.`;
  }
}

/** Blocks the current site, or lifts whatever rule is blocking it. */
async function toggleCurrent() {
  const { host, blocked } = state;
  if (!host) return;
  const rules = await getSiteRules();
  const base = host.replace(/^www\./, '');
  if (blocked) {
    rules.blocked = rules.blocked.filter((p) => !hostMatches(p, host));
    if (rules.mode === 'allowlist' && !rules.allowed.some((p) => hostMatches(p, host))) rules.allowed.push(normalizePattern(base));
  } else {
    rules.blocked.push(normalizePattern(base));
    rules.allowed = rules.allowed.filter((p) => p !== normalizePattern(base));
  }
  await saveSiteRules(rules);
}

export function initSites() {
  els.blockBtn.addEventListener('click', toggleCurrent);
  els.noteBtn.addEventListener('click', toggleCurrent);
  chrome.tabs.onActivated.addListener(refresh);
  chrome.tabs.onUpdated.addListener((tabId, info, tab) => { if (info.url && tab.active) refresh(); });
  chrome.windows.onFocusChanged.addListener(refresh);
  chrome.storage.onChanged.addListener((changes, area) => { if (area === 'local' && changes[RULES_KEY]) refresh(); });
  refresh();
}

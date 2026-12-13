// Side panel entry point: tabs, theme, module wiring, and hand-offs from
// keyboard shortcuts, the context menu and the omnibox.

import { migrateLegacyKeys, takePendingPanelAction } from './lib/storage.js';
import { focusTask, initAgentTab, replayMacro, runTask, setTaskText } from './panel/agent.js';
import { initAutofillTab } from './panel/autofill.js';
import { hydrateIcons, setIcon } from './panel/icons.js';
import { ask, capture, initInspectTab } from './panel/inspect.js';
import { initLibraryTab } from './panel/library.js';
import { initLocalSetup } from './panel/localSetup.js';
import { initModelTab, onModelChange } from './panel/model.js';
import { initRedactTab, run as runRedact } from './panel/redact.js';
import { initReadAloud, startReading } from './panel/read.js';
import { initSites } from './panel/sites.js';

const TAB_KEY = 'stelee:panel-tab';
const THEME_KEY = 'stelee:theme';
const PENDING_KEY = 'stelee:pending-panel-action';
const tabs = Array.from(document.querySelectorAll('.tab'));
const PANELS = ['agent', 'inspect', 'library', 'autofill', 'redact', 'model'];
const modelBtn = document.getElementById('model-pill');
let current = 'agent';
let beforeModel = 'agent';

hydrateIcons();

// ----- theme -----
const themeBtn = document.getElementById('theme-btn');
function applyTheme(theme, save) {
  document.documentElement.dataset.theme = theme;
  const next = theme === 'dark' ? 'light' : 'dark';
  setIcon(themeBtn, theme === 'dark' ? 'sun' : 'moon');
  themeBtn.setAttribute('aria-label', `Switch to ${next} theme`);
  themeBtn.title = `Switch to ${next} theme`;
  if (save) { try { localStorage.setItem(THEME_KEY, theme); } catch { /* storage unavailable */ } }
}
applyTheme(document.documentElement.dataset.theme || 'light', false);
themeBtn.addEventListener('click', () => applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark', true));
// Follow the system until the user picks a theme; other Stelee pages follow the pick.
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', (e) => {
  let saved = null;
  try { saved = localStorage.getItem(THEME_KEY); } catch { /* storage unavailable */ }
  if (!saved) applyTheme(e.matches ? 'dark' : 'light', false);
});
addEventListener('storage', (e) => {
  if (e.key !== THEME_KEY && e.key !== null) return;
  // The settings page can also pick "System" (no saved theme).
  applyTheme(e.newValue || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'), false);
});
for (const id of ['options-btn', 'options-link-btn']) document.getElementById(id).addEventListener('click', () => chrome.runtime.openOptionsPage());

// ----- tabs -----
function openTab(name) {
  if (!PANELS.includes(name)) name = 'agent';
  if (name === 'model' && current !== 'model') beforeModel = current;
  current = name;
  for (const t of tabs) {
    const selected = t.dataset.tab === name;
    t.setAttribute('aria-selected', String(selected));
    t.tabIndex = selected || (name === 'model' && t.dataset.tab === beforeModel) ? 0 : -1;
  }
  for (const p of PANELS) document.getElementById(`tab-${p}`).hidden = p !== name;
  modelBtn.setAttribute('aria-pressed', String(name === 'model'));
  window.scrollTo(0, 0);
  if (name !== 'model') { try { localStorage.setItem(TAB_KEY, name); } catch { /* storage unavailable */ } }
}

for (const t of tabs) t.addEventListener('click', () => openTab(t.dataset.tab));
document.querySelector('.tabs').addEventListener('keydown', (e) => {
  if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
  const i = Math.max(0, tabs.findIndex((t) => t.getAttribute('aria-selected') === 'true'));
  const next = tabs[(i + (e.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
  openTab(next.dataset.tab);
  next.focus();
});
modelBtn.addEventListener('click', () => openTab(current === 'model' ? beforeModel : 'model'));
document.getElementById('model-close-btn').addEventListener('click', () => openTab(beforeModel));
addEventListener('keydown', (e) => { if (e.key === 'Escape' && current === 'model') openTab(beforeModel); });

let initial = 'agent';
try { initial = localStorage.getItem(TAB_KEY) || initial; } catch { /* storage unavailable */ }
openTab(initial);

// ----- first run: no model yet -----
const setupCard = document.getElementById('setup-card');
onModelChange((config) => { setupCard.hidden = Boolean(config && config.model); });
for (const [id, mode] of [['setup-local-btn', 'local'], ['setup-cloud-btn', 'cloud']]) {
  document.getElementById(id).addEventListener('click', () => {
    openTab('model');
    document.querySelector(`.seg-btn[data-mode="${mode}"]`).click();
    if (mode === 'local') setTimeout(() => document.getElementById('local-setup').scrollIntoView({ block: 'start' }), 150); // after the mode switch shows it
    else document.getElementById('provider-select').focus();
  });
}

for (const s of document.querySelectorAll('.suggestion')) {
  s.addEventListener('click', () => { setTaskText(s.dataset.task); focusTask(); });
}

/**
 * Actions handed over by the service worker. A task from the omnibox is only
 * put in the box, never started automatically: the user presses Run.
 */
async function handlePending() {
  const a = await takePendingPanelAction();
  if (!a) return;
  if (a.type === 'capture') { openTab('inspect'); capture(); }
  else if (a.type === 'ask') { openTab('inspect'); ask(`Explain this selected text in the context of the page: "${a.text.slice(0, 200)}${a.text.length > 200 ? '…' : ''}"`, a.text); }
  else if (a.type === 'redact') { openTab('redact'); runRedact(); }
  else if (a.type === 'task') { openTab('agent'); setTaskText(a.goal || ''); focusTask(); }
  else if (a.type === 'focus-task') { openTab('agent'); focusTask(); }
  else if (a.type === 'read') { openTab('inspect'); startReading(); }
}

let agentBusy = false;
await migrateLegacyKeys().catch(() => {});
initSites();
initLocalSetup();
initReadAloud();
initInspectTab();
initRedactTab();
await Promise.all([
  initModelTab({ openTab }),
  initAgentTab({ onBusy: (busy) => { agentBusy = busy; document.getElementById('tabbtn-agent').classList.toggle('busy', busy); } }),
  initAutofillTab(),
  initLibraryTab({ runTask, replay: replayMacro, openTab, setTaskText, focusTask, isBusy: () => agentBusy }),
]);

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'session' && changes[PENDING_KEY] && changes[PENDING_KEY].newValue) handlePending();
});
handlePending();

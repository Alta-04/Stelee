// Settings page (chrome://extensions → Stelee → Extension options, or the
// gear in the side panel). Reuses the panel's model, run-settings and
// saved-info modules, and adds appearance, backup and data deletion.

import { deleteAllData, exportData, importData } from './lib/backup.js';
import { parsePatterns } from './lib/siteRules.js';
import { clearRunHistory, getMacros, getRunHistory, getSavedTasks, getSiteRules, getWatchers, migrateLegacyKeys, saveSiteRules } from './lib/storage.js';
import { download, el, flash, setStatus } from './panel/dom.js';
import { hydrateIcons } from './panel/icons.js';
import { initLocalSetup } from './panel/localSetup.js';
import { initModelTab } from './panel/model.js';
import { initProfileForm } from './panel/profileForm.js';
import { bindRunSettings } from './panel/runSettings.js';

const THEME_KEY = 'stelee:theme';
const $ = (id) => document.getElementById(id);

hydrateIcons();

// ----- version -----
const { version } = chrome.runtime.getManifest();
$('version').textContent = `v${version}`;
$('about-version').textContent = `Version ${version} · runs entirely in your browser`;

// ----- appearance -----
const systemDark = matchMedia('(prefers-color-scheme: dark)');
function savedTheme() {
  try { return localStorage.getItem(THEME_KEY); } catch { return null; }
}
function renderTheme() {
  const choice = savedTheme() || 'system';
  const theme = choice === 'system' ? (systemDark.matches ? 'dark' : 'light') : choice;
  document.documentElement.dataset.theme = theme;
  for (const b of document.querySelectorAll('#theme-toggle .seg-btn')) b.setAttribute('aria-checked', String(b.dataset.themeChoice === choice));
}
$('theme-toggle').addEventListener('click', (e) => {
  const b = e.target.closest('.seg-btn');
  if (!b) return;
  try {
    if (b.dataset.themeChoice === 'system') localStorage.removeItem(THEME_KEY);
    else localStorage.setItem(THEME_KEY, b.dataset.themeChoice);
  } catch { /* storage unavailable */ }
  renderTheme();
});
systemDark.addEventListener('change', renderTheme);
addEventListener('storage', (e) => { if (e.key === THEME_KEY || e.key === null) renderTheme(); });
renderTheme();

// ----- section nav: highlight the section in view -----
const navLinks = Array.from(document.querySelectorAll('.options-nav a'));
const observer = new IntersectionObserver((entries) => {
  for (const entry of entries) {
    if (!entry.isIntersecting) continue;
    for (const a of navLinks) a.classList.toggle('active', a.getAttribute('href') === `#${entry.target.id}`);
  }
}, { rootMargin: '-20% 0px -70% 0px' });
for (const s of document.querySelectorAll('.opt-section')) observer.observe(s);

// ----- data overview -----
function tile(n, k) {
  return el('div', { className: 'tile' }, el('span', { className: 'n', text: n }), el('span', { className: 'k', text: k }));
}
async function renderDataTiles() {
  const [tasks, macros, history, watchers, bytes] = await Promise.all([
    getSavedTasks(), getMacros(), getRunHistory(), getWatchers(), chrome.storage.local.getBytesInUse(null),
  ]);
  const size = bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
  $('data-tiles').replaceChildren(
    tile(String(tasks.length), 'saved tasks'),
    tile(String(macros.length), 'recordings'),
    tile(String(history.length), 'runs in history'),
    tile(size, `stored · ${watchers.length} watcher${watchers.length === 1 ? '' : 's'}`),
  );
}
chrome.storage.onChanged.addListener((_changes, area) => { if (area === 'local') renderDataTiles(); });

// ----- backup -----
$('export-btn').addEventListener('click', async () => {
  const backup = await exportData({ includeProfile: $('backup-profile').checked });
  download(`stelee-backup-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(backup, null, 2), 'application/json');
  flash($('backup-status'), 'Backup exported', 'ok', 2500);
});
$('import-btn').addEventListener('click', () => $('import-file').click());
$('import-file').addEventListener('change', async (e) => {
  const file = e.target.files && e.target.files[0];
  e.target.value = '';
  if (!file) return;
  const status = $('backup-status');
  try {
    if (file.size > 5 * 1024 * 1024) throw new Error('That file is too large to be a Stelee backup.');
    let parsed;
    try { parsed = JSON.parse(await file.text()); } catch { throw new Error('That file is not valid JSON.'); }
    const r = await importData(parsed);
    const parts = [];
    if (r.settings) parts.push('settings');
    if (r.tasks) parts.push(`${r.tasks} task${r.tasks === 1 ? '' : 's'}`);
    if (r.recordings) parts.push(`${r.recordings} recording${r.recordings === 1 ? '' : 's'}`);
    if (r.sites) parts.push(`${r.sites} site rule${r.sites === 1 ? '' : 's'}`);
    if (r.profile) parts.push('saved info');
    let msg = parts.length ? `Imported ${parts.join(', ')}` : 'Nothing new to import';
    if (r.recordingsRefused) msg += `; refused ${r.recordingsRefused} recording${r.recordingsRefused === 1 ? '' : 's'} with unsupported steps`;
    if (r.skippedSettings.length) msg += `; left ${r.skippedSettings.join(' and ')} off`;
    setStatus(status, `${msg}.`, 'ok');
  } catch (err) {
    setStatus(status, err.message, 'error');
  }
});

// ----- delete -----
/** A destructive button that needs a second click within 5 s. */
function confirmButton(button, confirmText, action) {
  const original = Array.from(button.childNodes).map((n) => n.cloneNode(true));
  let armed = null;
  const reset = () => { clearTimeout(armed); armed = null; button.replaceChildren(...original.map((n) => n.cloneNode(true))); button.classList.remove('btn-primary'); };
  button.addEventListener('click', async () => {
    if (!armed) {
      button.textContent = confirmText;
      button.classList.add('btn-primary');
      armed = setTimeout(reset, 5000);
      return;
    }
    reset();
    button.disabled = true;
    try { await action(); } finally { button.disabled = false; }
  });
  button.addEventListener('blur', () => { if (armed) reset(); });
}

confirmButton($('clear-history-btn'), 'Click again to clear', async () => {
  await clearRunHistory();
  flash($('data-status'), 'History cleared', 'ok', 2500);
});
confirmButton($('clear-profile-btn'), 'Click again to delete', async () => {
  await chrome.storage.local.remove('stelee:profile');
  flash($('data-status'), 'Saved info deleted', 'ok', 2500);
});
confirmButton($('delete-all-btn'), 'Click again: delete everything', async () => {
  await deleteAllData();
  location.hash = '';
  location.reload();
});

// ----- sites -----
let siteMode = 'all';
function renderSiteMode() {
  for (const b of document.querySelectorAll('#site-mode .seg-btn')) b.setAttribute('aria-checked', String(b.dataset.siteMode === siteMode));
  $('sites-allowed-field').classList.toggle('dim', siteMode !== 'allowlist');
}
async function loadSites() {
  const rules = await getSiteRules();
  siteMode = rules.mode;
  $('sites-blocked').value = rules.blocked.join('\n');
  $('sites-allowed').value = rules.allowed.join('\n');
  renderSiteMode();
}
$('site-mode').addEventListener('click', (e) => {
  const b = e.target.closest('.seg-btn');
  if (!b) return;
  siteMode = b.dataset.siteMode;
  renderSiteMode();
  setStatus($('sites-status'), 'Not saved yet.');
});
$('sites-save-btn').addEventListener('click', async () => {
  const blocked = parsePatterns($('sites-blocked').value);
  const allowed = parsePatterns($('sites-allowed').value);
  const lines = (id) => $(id).value.split(/[\n,]+/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  const ignored = [...lines('sites-blocked'), ...lines('sites-allowed')].filter((l) => !parsePatterns(l).length);
  if (siteMode === 'allowlist' && !allowed.length) {
    setStatus($('sites-status'), 'Add at least one allowed site, or the agent could not work anywhere.', 'error');
    return;
  }
  await saveSiteRules({ mode: siteMode, blocked, allowed });
  await loadSites();
  const saved = `Saved: ${blocked.length} blocked${siteMode === 'allowlist' ? `, ${allowed.length} allowed` : ''}.`;
  if (ignored.length) setStatus($('sites-status'), `${saved} Ignored (not a site): ${ignored.slice(0, 3).join(', ')}${ignored.length > 3 ? '…' : ''}`, 'error');
  else flash($('sites-status'), saved);
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes['stelee:site-rules']) return;
  const editing = ['sites-blocked', 'sites-allowed'].includes(document.activeElement && document.activeElement.id);
  if (!editing) loadSites();
});

// ----- shortcuts -----
async function renderShortcuts() {
  const names = { _execute_action: 'Open Stelee' };
  const list = $('shortcut-list');
  list.textContent = '';
  for (const c of await chrome.commands.getAll()) {
    list.append(el('kbd', { text: c.shortcut || 'not set' }), el('span', { text: names[c.name] || c.description || c.name }));
  }
  list.append(el('kbd', { text: 'st ␣ task' }), el('span', { text: 'Start a task from the address bar' }));
  list.append(el('kbd', { text: 'Right-click' }), el('span', { text: 'Ask about selected text, or redact a screenshot' }));
}
$('shortcuts-btn').addEventListener('click', () => chrome.tabs.create({ url: 'chrome://extensions/shortcuts' }));

await migrateLegacyKeys().catch(() => {});
initLocalSetup();
await Promise.all([
  initModelTab(),
  bindRunSettings(),
  initProfileForm({ container: $('profile-fields'), saveButton: $('pf-save-btn'), status: $('pf-status') }),
  renderDataTiles(),
  renderShortcuts(),
  loadSites(),
]);
if (location.hash) document.querySelector(location.hash)?.scrollIntoView();

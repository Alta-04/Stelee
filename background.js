// Stelee service worker.
//
//  - Page capture over the DevTools protocol (chrome.debugger) -> semantic tree,
//    including cross-site iframes (their own CDP sessions)
//  - The browser agent loop (lib/agent/runner.js) and macro replay
//    (lib/agent/replay.js), driven over a port from the side panel
//  - Page actions (click/type/select/hover/scroll/...) targeted by backendNodeId
//  - Dialogs, downloads, new tabs, tab groups during runs
//  - Autofill, live highlight, screenshot redaction, page watchers
//  - Per-site rules, scheduled recordings, Teach mode and Read aloud
//  - Keyboard shortcuts, context menu and omnibox hand-offs to the panel
//
// Everything that leaves for a model is redacted first (lib/redaction.js).

import './lib/rules.js';
import { CAPTURE_SNAPSHOT_PARAMS, VIEWPORT_EXPRESSION } from './lib/capture.js';
import { buildSemanticTree, frameKey, renderTree, PRESETS } from './lib/semanticTree.js';
import { redactNodes, redactText, redactUrl } from './lib/redaction.js';
import { captureAndRedactVisibleTab, redactImage, scanPageRegions } from './lib/screenshot.js';
import { AgentRunner, hostOf } from './lib/agent/runner.js';
import { ReplayRunner } from './lib/agent/replay.js';
import { KEY_NAMES } from './lib/agent/tools.js';
import { normalizeUrl } from './lib/agent/parse.js';
import { hasPlaceholders, knownValuesFromProfile, placeholderCatalog, resolvePlaceholders } from './lib/profile.js';
import {
  addRunHistory, getActiveModelConfig, getAgentSettings, getMacros, getProfile, getSiteRules, getWatchers,
  migrateLegacyKeys, newId, saveMacro, saveWatchers, setPendingPanelAction, updateMacro,
} from './lib/storage.js';
import { SiteBlockedError, siteDecision } from './lib/siteRules.js';
import { dueMacros, nextRunAt, sanitizeSchedule } from './lib/schedule.js';

const R = globalThis.SteleeRules;
const CDP_VERSION = '1.3';
const MARK_HOST_ID = '__stelee_marks';
const MAX_MARKS = 400;
const WATCH_ALARM = 'stelee-watch';
const SCHEDULE_ALARM = 'stelee-schedule';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Resolves to `fallback` if `promise` takes longer than `ms` (for cosmetic steps that must never block a run). */
function withTimeout(promise, ms, fallback = undefined) {
  let t;
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(t)),
    new Promise((r) => { t = setTimeout(() => r(fallback), ms); }),
  ]);
}

// Frames that are never shown to the agent: payment fields and CAPTCHAs.
const PAYMENT_FRAME = /(^|\.)(stripe\.com|stripe\.network|paypal\.com|paypalobjects\.com|braintreegateway\.com|braintree-api\.com|adyen\.com|adyenpayments\.com|razorpay\.com|checkout\.com|squareup\.com|klarna\.com|paytm\.com|payu\.in|cashfree\.com|authorize\.net|worldpay\.com|recurly\.com|chargebee\.com|juspay\.in)$/i;
const CAPTCHA_FRAME = /(^|\.)(hcaptcha\.com|challenges\.cloudflare\.com|arkoselabs\.com|funcaptcha\.com)$|^(www\.)?google\.com\/recaptcha|^(www\.)?recaptcha\.net/i;

function blockedFrameLabel(url) {
  let u;
  try { u = new URL(url); } catch { return null; }
  if (PAYMENT_FRAME.test(u.hostname)) return '[payment form: hidden from the agent; ask the user to fill it]';
  if (CAPTCHA_FRAME.test(u.hostname) || CAPTCHA_FRAME.test(`${u.hostname}${u.pathname}`)) return '[CAPTCHA: use ask_user so the user can solve it]';
  // Embedded content from a site on the user's block list (the cache is
  // loaded by the top-level site check that runs before every capture).
  if (siteRulesCache && siteRulesCache.blocked.length && siteDecision({ ...siteRulesCache, mode: 'all' }, url).ok === false) {
    return '[embedded content from a site the user blocked: hidden from the agent]';
  }
  return null;
}

// ---------------------------------------------------------------------
// Install-time setup: panel behaviour, context menu
// ---------------------------------------------------------------------

chrome.runtime.onInstalled.addListener(() => {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
  migrateLegacyKeys().catch(() => {});
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: 'stelee-ask-selection', title: 'Ask Stelee about “%s”', contexts: ['selection'] });
    chrome.contextMenus.create({ id: 'stelee-task-page', title: 'Run a Stelee task on this page…', contexts: ['page'] });
    chrome.contextMenus.create({ id: 'stelee-redact-shot', title: 'Redacted screenshot of this page', contexts: ['page'] });
  });
  syncWatchAlarm().catch(() => {});
  syncScheduleAlarm().catch(() => {});
});

// ---------------------------------------------------------------------
// Per-site rules (cached; refreshed when the user edits them)
// ---------------------------------------------------------------------

let siteRulesCache = null;
async function siteBlockReason(url) {
  if (!siteRulesCache) siteRulesCache = await getSiteRules();
  const d = siteDecision(siteRulesCache, url);
  return d.ok ? null : d.reason;
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes['stelee:site-rules']) siteRulesCache = null;
  if (changes['stelee:macros']) syncScheduleAlarm().catch(() => {});
});

// ---------------------------------------------------------------------
// Debugger plumbing
// ---------------------------------------------------------------------

function cdpCall(fn) {
  return new Promise((resolve, reject) => {
    fn((result) => {
      const err = chrome.runtime.lastError;
      if (err) reject(new Error(err.message)); else resolve(result);
    });
  });
}

function isRestrictedUrl(url) {
  return !url
    || /^(chrome|edge|brave|opera|vivaldi|about|chrome-extension|chrome-search|devtools|view-source|chrome-untrusted):/i.test(url)
    || /^https:\/\/(chromewebstore\.google\.com|chrome\.google\.com\/webstore|microsoftedge\.microsoft\.com\/addons)/i.test(url);
}

const liveSessions = new Map(); // tabId -> DebugSession (for routing CDP events)

class DebugSession {
  constructor(tabId) {
    this.tabId = tabId;
    this.attached = false;
    this.idMap = new Map(); // "session:backendNodeId" -> stable [#N] for the current document
    this.nextId = 0;
    this.docKey = null;
    this.elements = new Map(); // [#N] -> element info from the last capture
    this.children = new Map(); // CDP sessionId -> { sid, frameId, url, parentSid, ownerBid }
    this.notes = []; // dialog/download notes for the next action result
  }

  target(sid) {
    return sid ? { tabId: this.tabId, sessionId: sid } : { tabId: this.tabId };
  }

  async attach() {
    if (this.attached) return;
    const target = { tabId: this.tabId };
    try {
      await cdpCall((cb) => chrome.debugger.attach(target, CDP_VERSION, cb));
    } catch (err) {
      if (!/already attached/i.test(err.message)) throw err;
      // Most likely our own attachment from before a service-worker restart:
      // drop it and attach fresh. If someone else (DevTools) owns it, this fails again.
      await cdpCall((cb) => chrome.debugger.detach(target, cb)).catch(() => {});
      try {
        await cdpCall((cb) => chrome.debugger.attach(target, CDP_VERSION, cb));
      } catch {
        throw new Error('Another debugger (for example DevTools) is attached to this tab. Close it and try again.');
      }
    }
    this.attached = true;
    liveSessions.set(this.tabId, this);
    await this.send('Page.enable').catch(() => {});
    // Cross-site iframes run in other processes: attach to them as child sessions.
    await this.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }).catch(() => {});
    await sleep(120); // let attachedToTarget events for existing frames arrive
  }

  async detach() {
    if (liveSessions.get(this.tabId) === this) liveSessions.delete(this.tabId);
    if (!this.attached) return;
    this.attached = false;
    await cdpCall((cb) => chrome.debugger.detach({ tabId: this.tabId }, cb)).catch(() => {});
  }

  send(method, params = {}, sid = null) {
    if (!this.attached) return Promise.reject(new Error('The debugger is not attached to this tab.'));
    return cdpCall((cb) => chrome.debugger.sendCommand(this.target(sid), method, params, cb));
  }

  async evaluate(expression, { awaitPromise = false } = {}) {
    const res = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise });
    if (res.exceptionDetails) {
      const d = res.exceptionDetails;
      throw new Error((d.exception && d.exception.description) || d.text || 'Script error');
    }
    return res.result ? res.result.value : undefined;
  }

  async callOn(backendNodeId, fn, args = [], sid = null) {
    const { object } = await this.send('DOM.resolveNode', { backendNodeId }, sid);
    try {
      const res = await this.send('Runtime.callFunctionOn', {
        objectId: object.objectId, functionDeclaration: fn.toString(), arguments: args, returnByValue: true, awaitPromise: true,
      }, sid);
      if (res.exceptionDetails) throw new Error(res.exceptionDetails.text || 'Script error');
      return res.result ? res.result.value : undefined;
    } finally {
      this.send('Runtime.releaseObject', { objectId: object.objectId }, sid).catch(() => {});
    }
  }

  drainNotes() {
    const n = this.notes;
    this.notes = [];
    return n;
  }
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  const s = liveSessions.get(source.tabId);
  if (!s) return;
  const sid = source.sessionId || null;
  const p = params || {};
  switch (method) {
    case 'Target.attachedToTarget': {
      const info = p.targetInfo || {};
      if (info.type !== 'iframe') return;
      s.children.set(p.sessionId, { sid: p.sessionId, frameId: info.targetId, url: info.url || '', parentSid: sid, ownerBid: null });
      s.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, p.sessionId).catch(() => {});
      break;
    }
    case 'Target.detachedFromTarget':
      s.children.delete(p.sessionId);
      break;
    case 'Target.targetInfoChanged':
      for (const c of s.children.values()) if (p.targetInfo && c.frameId === p.targetInfo.targetId) c.url = p.targetInfo.url;
      break;
    case 'Page.javascriptDialogOpening':
      handleDialog(s, p);
      break;
    default:
      break;
  }
});

/** alert / beforeunload are accepted; confirm / prompt are put to the user. */
async function handleDialog(s, p) {
  const run = activeRun && activeRun.tabId === s.tabId ? activeRun : null;
  const message = redactText(String(p.message || '').slice(0, 300)).text;
  let accept = true;
  let note;
  if (p.type === 'alert') {
    note = `The page showed an alert: "${message}" (closed).`;
  } else if (p.type === 'beforeunload') {
    note = 'The page asked to confirm leaving; Stelee allowed it.';
  } else {
    accept = run ? await run.confirmFn({ step: run.step || 0, action: { name: 'page_dialog', input: { type: p.type, message } }, reason: `answers OK to the page's question "${message.slice(0, 140)}"` }) : false;
    note = `The page asked "${message}" and the user chose ${accept ? 'OK' : 'Cancel'}.`;
  }
  await s.send('Page.handleJavaScriptDialog', { accept, ...(p.type === 'prompt' && accept ? { promptText: p.defaultPrompt || '' } : {}) }).catch(() => {});
  s.notes.push(note);
  if (run) run.post({ type: 'warning', text: note });
}

// The agent's long-lived session (one at a time). Manual captures use a
// temporary session unless they target the agent's tab.
let session = null;
let activeRun = null;

async function ensureSession(tabId) {
  if (session && session.tabId !== tabId) await teardownSession();
  if (!session) session = new DebugSession(tabId);
  if (!session.attached) await session.attach();
  return session;
}

async function teardownSession() {
  const s = session;
  session = null;
  if (!s) return;
  if (s.attached) {
    await unmarkPage(s);
  }
  await s.detach();
}

chrome.debugger.onDetach.addListener((source, reason) => {
  const s = liveSessions.get(source.tabId);
  if (s) { s.attached = false; liveSessions.delete(source.tabId); }
  if (!session || source.tabId !== session.tabId) return;
  session.attached = false;
  if (reason === 'canceled_by_user' && activeRun) {
    abortRun('You dismissed the "is debugging this browser" bar, so the task was stopped.');
  }
  // 'target_closed' also fires when the tab navigates to a page the debugger
  // can't stay on; the next capture re-attaches when possible.
});

chrome.tabs.onCreated.addListener((tab) => {
  if (activeRun && tab.openerTabId === activeRun.tabId && !activeRun.creatingTab) activeRun.pendingNewTabs.push(tab.id);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if (session && session.tabId === tabId) { session.attached = false; liveSessions.delete(tabId); session = null; }
  const run = activeRun;
  if (!run || !run.tabs.includes(tabId)) return;
  run.tabs = run.tabs.filter((t) => t !== tabId);
  if (run.tabId !== tabId) return;
  if (run.tabs.length) {
    run.tabId = run.tabs[run.tabs.length - 1];
    run.post({ type: 'warning', text: 'The task tab was closed; continuing in its other tab.' });
  } else {
    abortRun('The task tab was closed.');
  }
});

// Downloads during a task: cancelled and removed unless the user allowed them.
// (The debugger's download commands are not available to extensions.)
function originOf(url) {
  try { return new URL(url).origin; } catch { return null; }
}

chrome.downloads.onCreated.addListener(async (item) => {
  const run = activeRun;
  if (!run || run.settings.allowDownloads) return;
  const origins = new Set();
  for (const id of run.tabs) {
    const t = await chrome.tabs.get(id).catch(() => null);
    if (t && originOf(t.url)) origins.add(originOf(t.url));
  }
  const from = originOf(item.referrer) || originOf(item.url);
  if (!from || !origins.has(from)) return; // not started by the task's tabs
  try { await chrome.downloads.cancel(item.id); } catch { /* already finished */ }
  const [now] = await chrome.downloads.search({ id: item.id }).catch(() => []);
  if (now && now.state === 'complete') await chrome.downloads.removeFile(item.id).catch(() => {});
  await chrome.downloads.erase({ id: item.id }).catch(() => {});
  const name = redactText(String(item.filename || item.finalUrl || item.url).split(/[/\\]/).pop().slice(0, 80) || 'file').text;
  const note = `A download ("${name}") was blocked: downloads are off during tasks.`;
  if (session && session.tabId === run.tabId) session.notes.push(note);
  run.post({ type: 'warning', text: note });
});

// ---------------------------------------------------------------------
// Navigation waiting
// ---------------------------------------------------------------------

/**
 * Start watching BEFORE triggering an action, then settle(): waits for a
 * full navigation (loading -> complete) or an SPA URL change, or returns
 * after `startMs` if nothing happened.
 */
function watchTab(tabId) {
  const state = { loading: false, complete: false, urlChanged: false };
  let onComplete;
  const completed = new Promise((r) => { onComplete = r; });
  const listener = (id, info) => {
    if (id !== tabId) return;
    if (info.status === 'loading') state.loading = true;
    if (info.url) state.urlChanged = true;
    if (info.status === 'complete' && state.loading) { state.complete = true; onComplete(); }
  };
  chrome.tabs.onUpdated.addListener(listener);
  return {
    async settle({ startMs = 1200, maxMs = 20000 } = {}) {
      try {
        const t0 = Date.now();
        while (Date.now() - t0 < startMs && !state.loading && !state.urlChanged) await sleep(100);
        if (state.loading && !state.complete) await Promise.race([completed, sleep(maxMs)]);
        if (state.loading || state.urlChanged) await sleep(600); // let client-side rendering catch up
        return state;
      } finally {
        chrome.tabs.onUpdated.removeListener(listener);
      }
    },
    cancel() { chrome.tabs.onUpdated.removeListener(listener); },
  };
}

async function waitForLoad(tabId, maxMs = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < maxMs) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) return false;
    if (tab.status === 'complete' && tab.url && tab.url !== 'about:blank') { await sleep(500); return true; }
    await sleep(200);
  }
  return true;
}

async function navigationNote(tabId, state, fallback) {
  if (!state.loading && !state.urlChanged) return fallback;
  const tab = await chrome.tabs.get(tabId);
  return `${state.loading ? 'Page loaded' : 'URL changed'}: ${redactUrl(tab.url).url}`;
}

// ---------------------------------------------------------------------
// Known values (the user's own details) for redaction
// ---------------------------------------------------------------------

async function currentKnownValues(settings) {
  const s = settings || (await getAgentSettings());
  if (s.redactProfile === false) return [];
  return knownValuesFromProfile(await getProfile());
}

async function applyKnownValues(settings) {
  const known = await currentKnownValues(settings);
  R.setKnownValues(known);
  return known;
}

// ---------------------------------------------------------------------
// Capture
// ---------------------------------------------------------------------

/** Snapshots of cross-site iframes, keyed for buildSemanticTree's externalFrames. */
async function captureChildFrames(sess) {
  const frames = new Map();
  if (!siteRulesCache) siteRulesCache = await getSiteRules(); // blockedFrameLabel reads it
  await Promise.all([...sess.children.values()].map(async (c) => {
    try {
      if (!c.ownerBid) {
        const owner = await sess.send('DOM.getFrameOwner', { frameId: c.frameId }, c.parentSid);
        c.ownerBid = owner.backendNodeId;
      }
      const blocked = blockedFrameLabel(c.url);
      if (blocked) {
        frames.set(frameKey(c.parentSid, c.ownerBid), { blocked });
        return;
      }
      const [snapshot, ax] = await Promise.all([
        sess.send('DOMSnapshot.captureSnapshot', CAPTURE_SNAPSHOT_PARAMS, c.sid),
        sess.send('Accessibility.getFullAXTree', {}, c.sid).then((r) => r.nodes).catch(() => []),
      ]);
      frames.set(frameKey(c.parentSid, c.ownerBid), { sessionId: c.sid, snapshot, ax, url: c.url });
    } catch { /* frame navigated away or closed mid-capture */ }
  }));
  return frames;
}

async function captureTree(sess, options, { stableIds = false } = {}) {
  const [snapshot, mainAx, viewportJson, externalFrames] = await Promise.all([
    sess.send('DOMSnapshot.captureSnapshot', CAPTURE_SNAPSHOT_PARAMS),
    sess.send('Accessibility.getFullAXTree', {}),
    sess.evaluate(VIEWPORT_EXPRESSION),
    captureChildFrames(sess),
  ]);
  const frameIds = (snapshot.documents || []).slice(1).map((d) => snapshot.strings[d.frameId]).filter(Boolean);
  const frameAx = await Promise.all(frameIds.map((frameId) => sess.send('Accessibility.getFullAXTree', { frameId }).then((r) => r.nodes).catch(() => [])));

  let vp;
  try { vp = JSON.parse(viewportJson); } catch { vp = { sx: 0, sy: 0, vw: 1280, vh: 800 }; }
  const viewport = { vw: vp.vw, vh: vp.vh, scrollX: vp.sx, scrollY: vp.sy };

  const docUrl = snapshot.documents && snapshot.documents[0] ? snapshot.strings[snapshot.documents[0].documentURL] || '' : '';
  let assignId;
  if (stableIds) {
    const docKey = docUrl.split('#')[0];
    if (sess.docKey !== docKey) { sess.idMap.clear(); sess.nextId = 0; sess.docKey = docKey; }
    assignId = (bid, sid) => {
      const key = `${sid || 'top'}:${bid}`;
      if (!sess.idMap.has(key)) sess.idMap.set(key, sess.nextId++);
      return sess.idMap.get(key);
    };
  }

  const built = buildSemanticTree(snapshot, [...mainAx.nodes, ...frameAx.flat()], viewport, { ...options, assignId, externalFrames });
  const findings = redactNodes(built.root);
  const tree = renderTree(built.root, options);

  const elements = new Map();
  for (const n of built.interactive) {
    elements.set(n.interactiveId, {
      id: n.interactiveId,
      backendNodeId: n.backendNodeId,
      sessionId: n.sessionId || null,
      name: n.name,
      role: n.role,
      tag: n.tag,
      inputType: n.tag === 'input' ? String(n.attributes.type || 'text').toLowerCase() : '',
      buttonType: n.tag === 'button' ? String(n.attributes.type || 'submit').toLowerCase() : '',
      href: n.absHref,
      fieldType: n.fieldType || null,
      fieldRisk: n.fieldRisk || null,
      box: n.boundingBox,
      inViewport: n.inViewport,
    });
  }
  return { tree, built, findings, viewport, docUrl, elements };
}

const MARK_SCRIPT = `(function (boxes, hostId) {
  var old = document.getElementById(hostId);
  if (old) old.remove();
  if (!boxes.length) return 0;
  var host = document.createElement('div');
  host.id = hostId;
  host.style.cssText = 'position:absolute;left:0;top:0;width:0;height:0;z-index:2147483646;pointer-events:none;';
  var root = host.attachShadow({ mode: 'closed' });
  boxes.forEach(function (b) {
    var color = 'hsl(' + ((b.id * 47) % 360) + ',85%,42%)';
    var d = document.createElement('div');
    d.style.cssText = 'position:absolute;left:' + b.left + 'px;top:' + b.top + 'px;width:' + b.width + 'px;height:' + b.height + 'px;outline:2px solid ' + color + ';box-sizing:border-box;';
    var s = document.createElement('span');
    s.textContent = b.id;
    s.style.cssText = 'position:absolute;top:-16px;left:-2px;background:' + color + ';color:#fff;padding:0 4px;font:600 11px/16px monospace;white-space:nowrap;';
    d.appendChild(s);
    root.appendChild(d);
  });
  document.documentElement.appendChild(host);
  return boxes.length;
})`;

async function markPage(sess, interactive) {
  const boxes = interactive
    .filter((n) => n.inViewport && n.boundingBox && n.boundingBox.width > 0)
    .slice(0, MAX_MARKS)
    .map((n) => ({ id: n.interactiveId, ...n.boundingBox }));
  try {
    await sess.evaluate(`${MARK_SCRIPT}(${JSON.stringify(boxes)}, ${JSON.stringify(MARK_HOST_ID)})`);
  } catch { /* page mid-navigation: the next capture redraws */ }
}

async function unmarkPage(sess) {
  try { await sess.evaluate(`(function(){var h=document.getElementById(${JSON.stringify(MARK_HOST_ID)}); if (h) h.remove();})()`); } catch { /* ignore */ }
}

// ---------------------------------------------------------------------
// Page tools in the isolated world (overlay, watchers, autofill...)
// ---------------------------------------------------------------------

const PAGE_SCRIPTS = ['lib/rules.js', 'lib/page/pageTools.js', 'lib/page/interact.js'];
async function injectPageTools(tabId) {
  await chrome.scripting.executeScript({ target: { tabId }, files: PAGE_SCRIPTS });
}

async function runPageTool(tabId, fn, args = []) {
  await injectPageTools(tabId);
  const [res] = await chrome.scripting.executeScript({ target: { tabId }, func: fn, args });
  return res ? res.result : undefined;
}

async function cursorTo(run, pt, click) {
  if (!run || !run.settings.showCursor) return;
  try { await withTimeout(runPageTool(run.tabId, (x, y, c) => globalThis.SteleePage.moveCursor(x, y, c), [pt.x, pt.y, Boolean(click)]), 1500); } catch { /* cosmetic */ }
}

async function narrate(run, text) {
  if (!run || !run.settings.showCursor) return;
  try { await withTimeout(runPageTool(run.tabId, (t) => globalThis.SteleePage.narrate(t), [String(text || '')]), 1000); } catch { /* cosmetic */ }
}

async function removeOverlay(tabId) {
  try {
    await chrome.scripting.executeScript({ target: { tabId }, func: () => globalThis.SteleePage && globalThis.SteleePage.removeOverlay() });
  } catch { /* tab gone */ }
}

// ---------------------------------------------------------------------
// Actions (all element actions go through backendNodeId)
// ---------------------------------------------------------------------

const KEY_DEFS = {
  Enter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 },
  Escape: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 },
  Delete: { key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 },
  Space: { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' },
  PageDown: { key: 'PageDown', code: 'PageDown', windowsVirtualKeyCode: 34 },
  PageUp: { key: 'PageUp', code: 'PageUp', windowsVirtualKeyCode: 33 },
  Home: { key: 'Home', code: 'Home', windowsVirtualKeyCode: 36 },
  End: { key: 'End', code: 'End', windowsVirtualKeyCode: 35 },
};

async function pressKey(sess, name) {
  const def = KEY_DEFS[name];
  if (!def) throw new Error(`Unsupported key "${name}". Use one of: ${KEY_NAMES.join(', ')}.`);
  await sess.send('Input.dispatchKeyEvent', { type: def.text ? 'keyDown' : 'rawKeyDown', ...def });
  await sess.send('Input.dispatchKeyEvent', { type: 'keyUp', ...def });
}

async function viewportSize(sess) {
  const m = await sess.send('Page.getLayoutMetrics');
  const v = m.cssLayoutViewport || m.layoutViewport;
  return { w: v.clientWidth, h: v.clientHeight };
}

class ElementError extends Error {}

/** Top-left of a cross-site frame's content box, in main-viewport CSS px. */
async function frameOrigin(sess, sid, depth = 0) {
  const c = sess.children.get(sid);
  if (!c || depth > 8) throw new ElementError('That element was inside a frame that has closed.');
  if (!c.ownerBid) c.ownerBid = (await sess.send('DOM.getFrameOwner', { frameId: c.frameId }, c.parentSid)).backendNodeId;
  const parent = c.parentSid ? await frameOrigin(sess, c.parentSid, depth + 1) : { x: 0, y: 0 };
  const { model } = await sess.send('DOM.getBoxModel', { backendNodeId: c.ownerBid }, c.parentSid);
  return { x: parent.x + model.content[0], y: parent.y + model.content[1] };
}

/** Scrolls the element into view and returns a clickable point in viewport CSS px. */
async function elementPoint(sess, el) {
  const sid = el.sessionId || null;
  await sess.send('DOM.scrollIntoViewIfNeeded', { backendNodeId: el.backendNodeId }, sid).catch(() => {});
  let quads;
  try {
    ({ quads } = await sess.send('DOM.getContentQuads', { backendNodeId: el.backendNodeId }, sid));
  } catch (err) {
    if (/No node|not found|does not belong/i.test(err.message)) throw new ElementError(`Element [#${el.id}] is no longer on the page (it changed). Use the indexes in the new tree.`);
    throw new ElementError(`Element [#${el.id}] is not visible right now (${err.message}).`);
  }
  const origin = sid ? await frameOrigin(sess, sid) : { x: 0, y: 0 };
  const { w, h } = await viewportSize(sess);
  for (const q of quads || []) {
    const xs = [q[0], q[2], q[4], q[6]].map((v) => v + origin.x);
    const ys = [q[1], q[3], q[5], q[7]].map((v) => v + origin.y);
    const left = Math.max(0, Math.min(...xs));
    const right = Math.min(w, Math.max(...xs));
    const top = Math.max(0, Math.min(...ys));
    const bottom = Math.min(h, Math.max(...ys));
    if (right - left >= 1 && bottom - top >= 1) return { x: (left + right) / 2, y: (top + bottom) / 2 };
  }
  throw new ElementError(`Element [#${el.id}] has no visible area on screen.`);
}

async function isHitTarget(sess, el, pt) {
  if (el.sessionId) return { ok: true }; // inside a cross-site frame: the main page only sees the <iframe>
  try {
    // Like a real click, skip pointer-events:none layers (including our own overlays).
    const hit = await sess.send('DOM.getNodeForLocation', { x: Math.round(pt.x), y: Math.round(pt.y) });
    if (hit.backendNodeId === el.backendNodeId) return { ok: true };
    const { object } = await sess.send('DOM.resolveNode', { backendNodeId: hit.backendNodeId });
    try {
      const inside = await sess.callOn(el.backendNodeId, function (h) {
        let n = h;
        while (n) { if (n === this) return true; n = n.parentNode || n.host; }
        return false;
      }, [{ objectId: object.objectId }]);
      if (inside) return { ok: true };
      const desc = await sess.send('DOM.describeNode', { backendNodeId: hit.backendNodeId }).catch(() => null);
      return { ok: false, by: desc && desc.node ? desc.node.localName || desc.node.nodeName : 'another element' };
    } finally {
      sess.send('Runtime.releaseObject', { objectId: object.objectId }).catch(() => {});
    }
  } catch {
    return { ok: true }; // can't tell, so just click
  }
}

async function mouseClick(sess, pt) {
  await sess.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y });
  await sleep(40);
  await sess.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', buttons: 1, clickCount: 1 });
  await sleep(80);
  await sess.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', buttons: 0, clickCount: 1 });
}

async function navigateTo(sess, tabId, url, note) {
  const watch = watchTab(tabId);
  if (sess && sess.attached) await unmarkPage(sess);
  await chrome.tabs.update(tabId, { url });
  const st = await watch.settle({ startMs: 5000 });
  return { ok: true, note: await navigationNote(tabId, st, note || `Navigating to ${redactUrl(url).url}`), host: hostOf(url) };
}

/** Clicks via a real mouse event, or a programmatic click when something covers the element. */
async function clickElement(run, sess, el) {
  const tabId = run.tabId;
  const pt = await elementPoint(sess, el);
  const hit = await isHitTarget(sess, el, pt);
  await cursorTo(run, pt, true);
  const watch = watchTab(tabId);
  let how = '';
  if (hit.ok) {
    await mouseClick(sess, pt);
  } else if (el.href && /^https?:/i.test(el.href)) {
    watch.cancel();
    return navigateTo(sess, tabId, el.href, `Element [#${el.id}] was covered by <${hit.by}>, so its link was opened directly.`);
  } else {
    await sess.callOn(el.backendNodeId, function () { this.click(); }, [], el.sessionId);
    how = ` (it was covered by <${hit.by}>, so a programmatic click was used)`;
  }
  const st = await watch.settle({ startMs: 1200 });
  return { ok: true, note: await navigationNote(tabId, st, `Clicked [#${el.id}]${how}. The URL did not change; check the new tree for the effect.`) };
}

async function focusElement(run, sess, el) {
  try {
    const pt = await elementPoint(sess, el);
    const hit = await isHitTarget(sess, el, pt);
    await cursorTo(run, pt, true);
    if (hit.ok) await mouseClick(sess, pt); else await sess.send('DOM.focus', { backendNodeId: el.backendNodeId }, el.sessionId);
  } catch (err) {
    if (!(err instanceof ElementError)) throw err;
    await sess.send('DOM.focus', { backendNodeId: el.backendNodeId }, el.sessionId).catch(() => { throw err; });
  }
}

async function typeIntoElement(run, sess, el, { text, clear, submit }) {
  if (el.fieldRisk === 'HIGH_RISK') {
    return { ok: false, error: `Typing into [#${el.id}] is blocked: it is a ${el.fieldType} field (passwords, card numbers, OTPs and ID numbers must be entered by the user; use ask_user).` };
  }
  // Secret placeholders: {{profile.email}} becomes the real value only here, on the device.
  let realText = text;
  let usedPlaceholders = [];
  if (hasPlaceholders(text)) {
    try {
      const r = resolvePlaceholders(text, await getProfile());
      realText = r.text;
      usedPlaceholders = r.used;
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }
  await focusElement(run, sess, el);
  const sid = el.sessionId;
  if (clear) {
    // Select the existing content and delete it with a real key press, so
    // frameworks (React, Vue...) see a genuine input event.
    await sess.callOn(el.backendNodeId, function () {
      const editable = this.matches && (this.matches('input,textarea') || this.isContentEditable) ? this : document.activeElement;
      if (!editable) return;
      editable.focus();
      if (typeof editable.select === 'function') { try { editable.select(); return; } catch { /* fall through */ } }
      const r = document.createRange();
      r.selectNodeContents(editable);
      const s = getSelection();
      s.removeAllRanges();
      s.addRange(r);
    }, [], sid);
    await pressKey(sess, 'Backspace');
  }
  await sess.send('Input.insertText', { text: realText });
  const readBack = await sess.callOn(el.backendNodeId, function () {
    const e = this.matches && (this.matches('input,textarea,select') || this.isContentEditable) ? this : document.activeElement;
    if (!e) return null;
    return { value: e.isContentEditable ? e.textContent : e.value, type: (e.getAttribute && e.getAttribute('type')) || '' };
  }, [], sid).catch(() => null);
  let note = usedPlaceholders.length
    ? `Typed ${text} into [#${el.id}] (the saved value was filled in on the user's device; you can't see it).`
    : `Typed ${realText.length} characters into [#${el.id}].`;
  if (readBack && readBack.value != null && !usedPlaceholders.length) {
    if (el.fieldRisk === 'SENSITIVE' || String(readBack.type).toLowerCase() === 'password') note += ` (value hidden: ${el.fieldType || 'sensitive'} field)`;
    else note += ` The field now contains ${JSON.stringify(redactText(String(readBack.value).slice(0, 200)).text)}.`;
  }
  if (submit) {
    const watch = watchTab(run.tabId);
    await pressKey(sess, 'Enter');
    const st = await watch.settle({ startMs: 1500 });
    note += ` Pressed Enter. ${await navigationNote(run.tabId, st, 'The URL did not change.')}`;
  }
  return { ok: true, note };
}

async function selectOption(run, sess, el, option) {
  const pt = await elementPoint(sess, el).catch(() => null);
  if (pt) await cursorTo(run, pt, true);
  const res = await sess.callOn(el.backendNodeId, function (wanted) {
    if (!(this instanceof HTMLSelectElement)) return { notSelect: true };
    const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();
    const w = norm(wanted);
    const opts = Array.from(this.options);
    const match = opts.find((o) => norm(o.text) === w) || opts.find((o) => norm(o.value) === w)
      || opts.find((o) => norm(o.text).startsWith(w)) || opts.find((o) => norm(o.text).includes(w));
    if (!match) return { notFound: true, options: opts.slice(0, 40).map((o) => o.text.trim()) };
    if (match.disabled) return { disabled: true, text: match.text.trim() };
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
    setter.call(this, match.value);
    this.dispatchEvent(new Event('input', { bubbles: true }));
    this.dispatchEvent(new Event('change', { bubbles: true }));
    return { chosen: match.text.trim() };
  }, [{ value: option }], el.sessionId);
  if (!res) return { ok: false, error: 'Could not read the dropdown.' };
  if (res.notSelect) return { ok: false, error: `[#${el.id}] is not a native dropdown. Click it to open the list, then click the option.` };
  if (res.notFound) return { ok: false, error: `No option like "${option}" in [#${el.id}]. Options: ${res.options.join(' | ')}` };
  if (res.disabled) return { ok: false, error: `The option "${res.text}" is disabled.` };
  await sleep(300);
  return { ok: true, note: `Selected "${redactText(res.chosen).text}" in [#${el.id}].` };
}

async function hoverElement(run, sess, el) {
  const pt = await elementPoint(sess, el);
  await cursorTo(run, pt, false);
  await sess.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y });
  await sleep(700);
  return { ok: true, note: `Hovering over [#${el.id}]. Check the new tree for menus that opened.` };
}

async function scrollPage(sess, el, direction) {
  const { w, h } = await viewportSize(sess);
  const pt = el ? await elementPoint(sess, el) : { x: w / 2, y: h / 2 };
  const before = await sess.evaluate('JSON.stringify([scrollX, scrollY])');
  const dy = (direction === 'up' ? -1 : 1) * Math.round(h * 0.8);
  await sess.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: pt.x, y: pt.y, deltaX: 0, deltaY: dy });
  await sleep(450);
  const pos = JSON.parse(await sess.evaluate('JSON.stringify({x: scrollX, y: scrollY, max: Math.max(1, document.documentElement.scrollHeight - innerHeight)})'));
  if (!el && JSON.stringify([pos.x, pos.y]) === before) {
    // Nothing under the viewport centre took the wheel event; scroll the window directly.
    await sess.evaluate(`window.scrollBy(0, ${dy})`);
    await sleep(300);
    Object.assign(pos, JSON.parse(await sess.evaluate('JSON.stringify({y: scrollY})')));
  }
  const pct = Math.min(100, Math.round((pos.y / pos.max) * 100));
  return { ok: true, note: `Scrolled ${direction}${el ? ` inside the area of [#${el.id}]` : ''}. Page position: ${pct}% (y=${Math.round(pos.y)}).` };
}

// ----- tabs during a run -----

async function addRunTab(run, tabId) {
  if (!run.tabs.includes(tabId)) run.tabs.push(tabId);
  if (run.groupId != null) {
    // Only tabs already in the group's window: grouping would move a popup's tab across windows.
    const t = await chrome.tabs.get(tabId).catch(() => null);
    if (t && t.windowId === run.groupWindowId) {
      try { await chrome.tabs.group({ groupId: run.groupId, tabIds: [tabId] }); } catch { /* tab closed */ }
    }
  }
}

async function switchRunTab(run, tabId) {
  run.tabId = tabId;
  await chrome.tabs.update(tabId, { active: true }).catch(() => {});
  await addRunTab(run, tabId);
}

/** After an action: if it opened a new tab, continue there. */
async function followNewTab(run, result) {
  if (!run.pendingNewTabs.length || !result.ok) return result;
  const tabId = run.pendingNewTabs.pop();
  run.pendingNewTabs = [];
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) return result;
  await switchRunTab(run, tabId);
  await waitForLoad(tabId);
  const now = await chrome.tabs.get(tabId).catch(() => tab);
  return { ...result, note: `${result.note} It opened a new tab, so the task continues there (tab ${run.tabs.indexOf(tabId) + 1}): ${redactUrl(now.url || now.pendingUrl || '').url}`, host: hostOf(now.url || '') };
}

async function tabsForPrompt(run) {
  const out = [];
  for (const id of [...run.tabs]) {
    const t = await chrome.tabs.get(id).catch(() => null);
    if (!t) { run.tabs = run.tabs.filter((x) => x !== id); continue; }
    out.push({ n: out.length + 1, title: redactText(t.title || '').text, url: redactUrl(t.url || '').url, current: id === run.tabId });
  }
  return out;
}

async function executeAction(run, action) {
  try {
    if (action.narration) await narrate(run, action.narration);
    if (action.action === 'navigate') {
      const url = normalizeUrl(action.url);
      if (!url) return { ok: false, error: `Refusing to navigate to ${JSON.stringify(action.url)}: only http(s) URLs are allowed.` };
      const blocked = await siteBlockReason(url);
      if (blocked) return { ok: false, error: `Not opened: ${blocked}. The user does not allow Stelee there; find another way or finish.` };
      return await navigateTo(session && session.tabId === run.tabId ? session : null, run.tabId, url);
    }
    if (action.action === 'wait') {
      const s = Math.max(0.5, Math.min(10, Number(action.seconds) || 2));
      await sleep(s * 1000);
      return { ok: true, note: `Waited ${s}s.` };
    }
    if (action.action === 'newTab') {
      const url = normalizeUrl(action.url);
      if (!url) return { ok: false, error: 'new_tab only accepts http(s) URLs.' };
      const blockedTab = await siteBlockReason(url);
      if (blockedTab) return { ok: false, error: `Not opened: ${blockedTab}. The user does not allow Stelee there; find another way or finish.` };
      const current = await chrome.tabs.get(run.tabId);
      run.creatingTab = true;
      let tab;
      try { tab = await chrome.tabs.create({ windowId: current.windowId, url, active: true }); } finally { run.creatingTab = false; }
      await switchRunTab(run, tab.id);
      await waitForLoad(tab.id);
      return { ok: true, note: `Opened tab ${run.tabs.indexOf(tab.id) + 1}: ${redactUrl(url).url}`, host: hostOf(url) };
    }
    if (action.action === 'switchTab') {
      const tabs = await tabsForPrompt(run);
      const t = tabs.find((x) => x.n === action.tab);
      if (!t) return { ok: false, error: `There is no tab ${action.tab}. Open tabs: ${tabs.map((x) => x.n).join(', ')}.` };
      await switchRunTab(run, run.tabs[t.n - 1]);
      return { ok: true, note: `Switched to tab ${t.n}: ${t.url}` };
    }

    const tab = await chrome.tabs.get(run.tabId);
    if (isRestrictedUrl(tab.url)) return { ok: false, error: 'This is a browser-internal page that cannot be automated. Use goto to open a website first.' };
    const sess = await ensureSession(run.tabId, run);
    const el = action.id != null ? sess.elements.get(Number(action.id)) : null;
    if (['click', 'type', 'openLink', 'select', 'hover'].includes(action.action) && !el) {
      return { ok: false, error: `No element [#${action.id}] in the latest capture.` };
    }

    let result;
    switch (action.action) {
      case 'click':
        result = await followNewTab(run, await clickElement(run, sess, el));
        break;
      case 'type':
        result = await followNewTab(run, await typeIntoElement(run, sess, el, action));
        break;
      case 'select':
        result = await selectOption(run, sess, el, action.option);
        break;
      case 'hover':
        result = await hoverElement(run, sess, el);
        break;
      case 'openLink': {
        if (!el.href || !/^https?:/i.test(el.href)) return { ok: false, error: `[#${el.id}] is not a web link. Use click instead.` };
        const linkBlocked = await siteBlockReason(el.href);
        if (linkBlocked) return { ok: false, error: `Not opened: ${linkBlocked}. The user does not allow Stelee there.` };
        result = await navigateTo(sess, run.tabId, el.href);
        break;
      }
      case 'key': {
        const times = Math.max(1, Math.min(10, Number(action.times) || 1));
        const watch = watchTab(run.tabId);
        for (let i = 0; i < times; i++) await pressKey(sess, action.key);
        const st = await watch.settle({ startMs: action.key === 'Enter' ? 1500 : 300 });
        result = await followNewTab(run, { ok: true, note: await navigationNote(run.tabId, st, `Pressed ${action.key}${times > 1 ? ` ×${times}` : ''}.`) });
        break;
      }
      case 'scroll':
        result = await scrollPage(sess, el, action.direction);
        break;
      case 'back':
      case 'forward': {
        const watch = watchTab(run.tabId);
        await sess.evaluate(action.action === 'back' ? 'history.back()' : 'history.forward()');
        const st = await watch.settle({ startMs: 2500 });
        result = { ok: true, note: await navigationNote(run.tabId, st, `There was no page to go ${action.action} to.`) };
        break;
      }
      case 'scrape': {
        const raw = await sess.evaluate('(function(){var t=(document.body&&document.body.innerText)||"";return t.replace(/\\n{3,}/g,"\\n\\n").trim().slice(0,20000);})()');
        const { text, findings } = redactText(raw || '');
        result = { ok: true, text, note: `Read ${text.length} characters of page text${findings.length ? ` (${findings.length} sensitive values redacted)` : ''}.` };
        break;
      }
      case 'seek': {
        const secs = Math.max(0, Number(action.seconds) || 0);
        const res = await sess.evaluate(`(function(){
          var vids = Array.from(document.querySelectorAll('video')).filter(function(v){ var r = v.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
          vids.sort(function(a,b){ var ra=a.getBoundingClientRect(), rb=b.getBoundingClientRect(); return rb.width*rb.height - ra.width*ra.height; });
          var v = vids[0]; if (!v) return null;
          v.currentTime = ${secs};
          if (v.paused) v.play().catch(function(){});
          return { duration: v.duration || 0 };
        })()`);
        if (!res) return { ok: false, error: 'No visible <video> on this page. Open the video page first.' };
        result = { ok: true, note: `Video jumped to ${secs}s${res.duration ? ` of ${Math.round(res.duration)}s` : ''} and is playing.` };
        break;
      }
      case 'script': {
        const code = String(action.code || '');
        const wrapped = `(async () => { try { const __r = await (${code}\n); return { ok: true, value: typeof __r === 'string' ? __r : JSON.stringify(__r) }; } catch (e) { return { ok: false, error: String((e && e.message) || e) }; } })()`;
        let val;
        try { val = await sess.evaluate(wrapped, { awaitPromise: true }); } catch (err) { return { ok: false, error: `Script did not compile: ${err.message}. Write a single expression, e.g. (() => { ... })()` }; }
        if (!val) return { ok: false, error: 'Script produced no result.' };
        if (!val.ok) return { ok: false, error: `Script threw: ${val.error}` };
        const { text } = redactText(String(val.value ?? '(undefined)').slice(0, 4000));
        result = { ok: true, note: 'Script ran.', text };
        break;
      }
      default:
        return { ok: false, error: `Unknown action "${action.action}".` };
    }
    const notes = session && session.tabId === run.tabId ? session.drainNotes() : [];
    if (notes.length) result = { ...result, note: `${result.note || ''} ${notes.join(' ')}`.trim() };
    return result;
  } catch (err) {
    if (err instanceof ElementError) return { ok: false, error: err.message };
    return { ok: false, error: err.message || String(err) };
  }
}

// ---------------------------------------------------------------------
// Agent runs and replays (driven over a port so closing the panel stops them)
// ---------------------------------------------------------------------

function agentOptions(settings) {
  return settings.detail === 'lossless' ? { ...PRESETS.lossless, viewportOnly: true, attrMode: 'safe' } : { ...PRESETS.compact };
}

async function captureThumb(run) {
  if (!run.settings.timeline || !session || session.tabId !== run.tabId || !session.attached) return;
  try {
    const m = await session.send('Page.getLayoutMetrics');
    const v = m.cssVisualViewport || m.visualViewport;
    // Hidden tabs are not painted, so this can stall: never let it hold up the run.
    const shot = await withTimeout(session.send('Page.captureScreenshot', {
      format: 'jpeg', quality: 45,
      clip: { x: v.pageX, y: v.pageY, width: v.clientWidth, height: v.clientHeight, scale: 240 / v.clientWidth },
    }), 1500, null);
    if (!shot) return;
    // Local only: shown in the panel timeline, never sent to a model or exported.
    run.post({ type: 'thumb', step: run.step, dataUrl: `data:image/jpeg;base64,${shot.data}` });
  } catch { /* cosmetic */ }
}

function makeAgentBrowser(run) {
  return {
    async capture() {
      const tab = await chrome.tabs.get(run.tabId);
      // A click or redirect may have landed on a site the user blocked: stop before reading it.
      const blocked = await siteBlockReason(tab.url);
      if (blocked) throw new SiteBlockedError(blocked);
      const tabs = await tabsForPrompt(run);
      if (isRestrictedUrl(tab.url)) {
        return { tree: '', url: tab.url || '', stats: { interactive: 0 }, elements: new Map(), redactions: [], tabs };
      }
      const sess = await ensureSession(run.tabId, run);
      await unmarkPage(sess);
      const cap = await captureTree(sess, agentOptions(run.settings), { stableIds: true });
      sess.elements = cap.elements;
      await markPage(sess, cap.built.interactive);
      run.pageKey = `${tab.url}|${cap.viewport.scrollX},${cap.viewport.scrollY}|${cap.tree}`;
      return {
        tree: cap.tree,
        url: redactUrl(tab.url).url,
        stats: cap.built.stats,
        elements: cap.elements,
        redactions: cap.findings.map(({ type, risk, preview }) => ({ type, risk, preview })),
        tabs,
      };
    },
    async execute(action) {
      const result = await executeAction(run, action);
      await captureThumb(run);
      return result;
    },
    async screenshot() {
      // Same page, same scroll, same tree as the last screenshot: reuse it (skips OCR + face detection).
      if (run.lastShot && run.lastShot.key === run.pageKey) return run.lastShot.dataUrl;
      const sess = await ensureSession(run.tabId, run);
      const [scan, shot] = await Promise.all([
        scanPageRegions(run.tabId, { known: run.known }),
        sess.send('Page.captureScreenshot', { format: 'jpeg', quality: 80 }),
      ]);
      const res = await redactImage(`data:image/jpeg;base64,${shot.data}`, scan, { outputFormat: 'jpeg', maxWidth: 1280, targeted: true, known: run.known });
      run.post({ type: 'screenshot', step: run.step, dataUrl: res.redactedDataUrl, faces: res.faces.length, masked: res.flaggedText.length });
      run.lastShot = { key: run.pageKey, dataUrl: res.redactedDataUrl };
      return res.redactedDataUrl;
    },
  };
}

function abortRun(reason) {
  if (!activeRun) return;
  activeRun.post({ type: 'warning', text: reason });
  for (const resolve of activeRun.pending.values()) resolve(null);
  activeRun.pending.clear();
  activeRun.controller.abort();
}

async function activeTabIn(windowId) {
  const query = windowId ? { active: true, windowId } : { active: true, lastFocusedWindow: true };
  const [tab] = await chrome.tabs.query(query);
  if (!tab || tab.id == null) throw new Error('No active tab found.');
  return tab;
}

let runReserved = false; // set while a run is being prepared, so two can't start at once

async function startRun(port, msg) {
  const post = (ev) => { try { port.postMessage(ev); } catch { /* panel closed */ } };
  if (activeRun || runReserved || teach) {
    post({ type: 'error', text: teach ? 'Finish or cancel Teach mode first.' : activeRun && activeRun.kind === 'scheduled' ? 'A scheduled recording is replaying in the background. Try again in a moment.' : 'A task is already running.' });
    post({ type: 'ended' });
    return;
  }
  runReserved = true;
  const isReplay = msg.type === 'replay';
  let tab;
  let config = null;
  let macro = null;
  try {
    tab = await activeTabIn(msg.windowId);
    const blocked = await siteBlockReason(tab.url);
    if (blocked) throw new SiteBlockedError(blocked);
    if (isReplay) {
      macro = (await getMacros()).find((m) => m.id === msg.macroId);
      if (!macro) throw new Error('That recording no longer exists.');
    } else {
      config = await getActiveModelConfig();
    }
  } catch (err) {
    runReserved = false;
    post({ type: 'final', status: 'error', message: err.message });
    post({ type: 'ended' });
    return;
  }
  const settings = { ...(await getAgentSettings()), ...(msg.settings || {}) };
  await executeRun({ tab, kind: isReplay ? 'replay' : 'agent', goal: msg.goal, macro, config, settings, port, post });
}

/**
 * Runs an agent task or replays a recording on `tab`. Used by the side panel
 * (approvals and questions go to the panel) and by scheduled recordings
 * (no panel: pass confirm/ask, which decline).
 * -> the final event { status, message, ... }
 */
async function executeRun({ tab, kind, goal, macro, config, settings, port = null, post, confirm = null, ask = null, timeoutMs = 0 }) {
  const isReplay = kind !== 'agent';
  const controller = new AbortController();
  const timer = timeoutMs ? setTimeout(() => { if (activeRun && activeRun.controller === controller) abortRun(`Stopped after ${Math.round(timeoutMs / 60000)} minutes.`); }, timeoutMs) : null;
  const run = {
    tabId: tab.id, tabs: [tab.id], pendingNewTabs: [], creatingTab: false, groupId: null,
    controller, port, post: null, settings, pending: new Map(), nextRequest: 1, step: 0, final: null, kind,
  };
  const startedAt = new Date().toISOString();
  let stepCount = 0;
  run.post = (ev) => {
    if (ev.type === 'step') { run.step = ev.step; stepCount = ev.step; }
    if (ev.type === 'final') run.final = ev;
    post(ev);
  };
  // confirm/ask round-trips to the panel
  const requestPanel = (what, payload) => new Promise((resolve) => {
    if (controller.signal.aborted) { resolve(null); return; }
    const id = run.nextRequest++;
    run.pending.set(id, resolve);
    run.post({ type: what, id, ...payload });
  });
  run.confirmFn = confirm || ((req) => requestPanel('confirm', req).then((v) => Boolean(v)));
  const askFn = ask || ((req) => requestPanel('ask', req));
  activeRun = run;
  runReserved = false;

  const label = kind === 'scheduled' ? `Scheduled: ${macro.name}` : isReplay ? `Replay: ${macro.name}` : String(goal || '').slice(0, 300);
  try {
    run.known = await applyKnownValues(settings);
    if (settings.groupTabs && tab.groupId === -1 && chrome.tabGroups) {
      try {
        // Without windowId the group is created in the *focused* window, which would move the tab.
        run.groupId = await chrome.tabs.group({ tabIds: [tab.id], createProperties: { windowId: tab.windowId } });
        run.groupWindowId = tab.windowId;
        await chrome.tabGroups.update(run.groupId, { title: 'Stelee', color: 'purple' });
      } catch { run.groupId = null; }
    }
    run.post({ type: 'started', tabId: tab.id, url: redactUrl(tab.url || '').url, model: isReplay ? `replay · ${macro.name}` : `${config.type} · ${config.model}`, replay: isReplay });

    const browser = makeAgentBrowser(run);
    const runner = isReplay
      ? new ReplayRunner({ steps: macro.steps, settings, browser, emit: run.post, confirm: run.confirmFn, signal: controller.signal })
      : new AgentRunner({
        goal: String(goal || '').slice(0, 4000),
        settings,
        config,
        browser,
        emit: run.post,
        signal: controller.signal,
        confirm: run.confirmFn,
        ask: askFn,
        placeholders: placeholderCatalog(await getProfile()),
        startUrl: tab.url || '',
      });
    await runner.run();
  } catch (err) {
    if (!run.final) run.post({ type: 'final', status: 'error', message: err.message || String(err) });
  } finally {
    const tabsToTidy = [...run.tabs];
    await teardownSession();
    for (const id of tabsToTidy) await removeOverlay(id);
    if (run.groupId != null) { try { await chrome.tabs.ungroup(tabsToTidy); } catch { /* tabs gone */ } }
    if (timer) clearTimeout(timer);
    if (activeRun === run) activeRun = null;
    const f = run.final || { status: 'error', message: 'The run ended unexpectedly.' };
    await addRunHistory({
      kind,
      goal: label,
      status: f.status,
      message: String(f.message || '').slice(0, 500),
      model: isReplay ? 'replay' : `${config.type} · ${config.model}`,
      startedAt,
      finishedAt: new Date().toISOString(),
      steps: stepCount,
      usage: f.usage || null,
      dataRows: f.data ? f.data.length : 0,
      recording: !isReplay && f.status === 'done' ? f.recording || [] : [],
      startUrl: tab.url || '',
    }).catch(() => {});
    run.post({ type: 'ended' });
  }
  return run.final || { status: 'error', message: 'The run ended unexpectedly.' };
}

/**
 * Only our own extension pages (side panel, or the same page opened in a tab)
 * may drive the agent. Content scripts and web pages report their page URL,
 * so they never match the extension origin.
 */
function fromExtensionPage(sender) {
  return Boolean(sender) && sender.id === chrome.runtime.id && typeof sender.url === 'string'
    && sender.url.startsWith(chrome.runtime.getURL('')) && (!sender.origin || sender.origin === new URL(chrome.runtime.getURL('')).origin);
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name === 'teach' && fromExtensionPage(port.sender)) { connectTeach(port); return; }
  if (port.name !== 'agent' || !fromExtensionPage(port.sender)) return;
  port.onMessage.addListener((msg) => {
    if (!msg) return;
    if (msg.type === 'start' || msg.type === 'replay') startRun(port, msg);
    else if (msg.type === 'stop' && activeRun && activeRun.port === port) abortRun('Stopped by you.');
    else if ((msg.type === 'confirm-result' || msg.type === 'ask-result') && activeRun && activeRun.port === port) {
      const resolve = activeRun.pending.get(msg.id);
      if (resolve) {
        activeRun.pending.delete(msg.id);
        resolve(msg.type === 'confirm-result' ? Boolean(msg.approved) : (msg.answer == null ? null : String(msg.answer)));
      }
    }
    // 'ping' messages only keep the service worker awake.
  });
  port.onDisconnect.addListener(() => {
    if (activeRun && activeRun.port === port) abortRun('The side panel was closed, so the task was stopped.');
  });
});

// ---------------------------------------------------------------------
// Watchers: re-check an element on a page and notify when it changes
// ---------------------------------------------------------------------

async function syncWatchAlarm() {
  const list = await getWatchers();
  if (list.length) await chrome.alarms.create(WATCH_ALARM, { periodInMinutes: 1 });
  else await chrome.alarms.clear(WATCH_ALARM);
}

/** Computes a CSS path for an element (runs on the element via CDP). */
function cssPathOfThis() {
  const parts = [];
  let cur = this;
  while (cur && cur.nodeType === 1 && cur !== document.documentElement) {
    if (cur.id && /^[A-Za-z][\w-]*$/.test(cur.id) && document.querySelectorAll(`#${cur.id}`).length === 1) { parts.unshift(`#${cur.id}`); break; }
    let sel = cur.tagName.toLowerCase();
    const parent = cur.parentElement;
    if (parent) {
      const same = Array.from(parent.children).filter((c) => c.tagName === cur.tagName);
      if (same.length > 1) sel += `:nth-of-type(${same.indexOf(cur) + 1})`;
    }
    parts.unshift(sel);
    cur = parent;
  }
  return { selector: parts.join(' > '), text: String(this.innerText || this.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 2000) };
}

async function readWatchedInBackground(w) {
  const tab = await chrome.tabs.create({ url: w.url, active: false });
  try {
    await waitForLoad(tab.id, 25000);
    await sleep(1500); // client-side rendering
    return await runPageTool(tab.id, (sel) => globalThis.SteleePage.readWatched(sel), [w.selector || null]);
  } finally {
    chrome.tabs.remove(tab.id).catch(() => {});
  }
}

async function checkWatchers({ force = false, onlyId = null } = {}) {
  const list = await getWatchers();
  const now = Date.now();
  let changed = 0;
  for (const w of list) {
    if (onlyId && w.id !== onlyId) continue;
    if (!force && now - (w.lastChecked || 0) < (w.intervalMin || 30) * 60000) continue;
    try {
      const res = await readWatchedInBackground(w);
      w.lastChecked = Date.now();
      if (!res || !res.found) { w.status = 'element not found'; continue; }
      w.status = 'ok';
      if (res.text !== w.lastValue) {
        const before = w.lastValue;
        w.lastValue = res.text;
        w.lastChange = Date.now();
        changed++;
        chrome.notifications.create(`stelee-watch-${w.id}-${Date.now()}`, {
          type: 'basic',
          iconUrl: 'icons/icon128.png',
          title: `Changed: ${w.label}`,
          message: `${String(before || '').slice(0, 90)} → ${res.text.slice(0, 90)}`,
          priority: 1,
        });
      }
    } catch (err) {
      w.status = `check failed: ${err.message}`;
      w.lastChecked = Date.now();
    }
  }
  await saveWatchers(list);
  return changed;
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === WATCH_ALARM) checkWatchers().catch(() => {});
  else if (alarm.name === SCHEDULE_ALARM) runDueSchedules().catch(() => {});
});

chrome.notifications.onClicked.addListener(async (id) => {
  const watch = /^stelee-watch-(.+)-\d+$/.exec(id);
  if (watch) {
    const w = (await getWatchers()).find((x) => x.id === watch[1]);
    if (w) chrome.tabs.create({ url: w.url });
    return;
  }
  const sched = /^stelee-sched-(.+)-\d+$/.exec(id);
  if (sched) {
    const m = (await getMacros()).find((x) => x.id === sched[1]);
    const url = m && startUrlOf(m);
    if (url) chrome.tabs.create({ url });
  }
});

// ---------------------------------------------------------------------
// Scheduled recordings: replayed in a background tab, no model involved
// ---------------------------------------------------------------------

async function syncScheduleAlarm() {
  const any = (await getMacros()).some((m) => m.schedule && sanitizeSchedule(m.schedule));
  if (any) await chrome.alarms.create(SCHEDULE_ALARM, { periodInMinutes: 1 });
  else await chrome.alarms.clear(SCHEDULE_ALARM);
}

function startUrlOf(macro) {
  if (macro.startUrl && /^https?:/i.test(macro.startUrl)) return macro.startUrl;
  const go = macro.steps.find((st) => st.name === 'goto' && st.input && st.input.url);
  if (go) return normalizeUrl(go.input.url);
  const first = macro.steps.find((st) => st.url && /^https?:/i.test(st.url) && !/REDACTED/.test(st.url));
  return first ? first.url : null;
}

let schedulesRunning = false;
async function runDueSchedules() {
  if (schedulesRunning || activeRun || runReserved || teach) return; // never interrupt you; try again next minute
  schedulesRunning = true;
  try {
    for (const m of dueMacros(await getMacros())) {
      if (activeRun || runReserved || teach) break;
      await runScheduled(m);
    }
  } finally {
    schedulesRunning = false;
  }
}

const SCHEDULE_TIMEOUT_MS = 10 * 60 * 1000;
const STATUS_LABEL = { done: 'Done', failed: 'Failed', stopped: 'Needs you', max_steps: 'Step limit', error: 'Error', budget: 'Token limit' };

async function runScheduled(macro, { manual = false } = {}) {
  const now = Date.now();
  // Reschedule first, so a crash mid-run can't make it fire again every minute.
  if (macro.schedule && !manual) await updateMacro(macro.id, { schedule: { ...macro.schedule, nextRunAt: nextRunAt(macro.schedule, now) } });
  const record = async (status, message) => {
    const fresh = (await getMacros()).find((x) => x.id === macro.id);
    if (fresh && fresh.schedule) await updateMacro(macro.id, { schedule: { ...fresh.schedule, lastRunAt: now, lastStatus: status, lastMessage: String(message || '').slice(0, 300) } });
    chrome.notifications.create(`stelee-sched-${macro.id}-${Date.now()}`, {
      type: 'basic', iconUrl: 'icons/icon128.png', priority: status === 'done' ? 0 : 1,
      title: `${STATUS_LABEL[status] || status}: ${macro.name}`.slice(0, 80),
      message: String(message || '').slice(0, 180),
    });
    return { status, message };
  };
  const url = startUrlOf(macro);
  if (!url) return record('failed', "This recording doesn't say which page to open first, so it can't run on its own. Teach it again, starting on the right page.");
  const blocked = await siteBlockReason(url);
  if (blocked) return record('failed', `${blocked}.`);
  if (activeRun || runReserved || teach) return record('failed', 'Skipped: another task was running.');

  runReserved = true;
  let tab = null;
  let approval = null;
  try {
    tab = await chrome.tabs.create({ url, active: false });
    await waitForLoad(tab.id, 25000);
    await sleep(800); // client-side rendering
    // Your safety settings apply unchanged ("ask before every action" means a
    // scheduled replay stops at its first step and asks you to replay it).
    const settings = { ...(await getAgentSettings()), showCursor: false, timeline: false, groupTabs: false };
    const final = await executeRun({
      tab: await chrome.tabs.get(tab.id),
      kind: 'scheduled',
      macro,
      settings,
      timeoutMs: SCHEDULE_TIMEOUT_MS,
      post: () => {},
      // Nobody is watching: anything that needs approval stops the replay.
      confirm: async (req) => { approval = req; return false; },
      ask: async () => null,
    });
    let title = '';
    try { title = (await chrome.tabs.get(tab.id)).title || ''; } catch { /* tab gone */ }
    const message = approval
      ? `Step ${approval.step} needs your approval (${approval.reason}). Replay it from the Library to approve.`
      : final.status === 'done' ? `Replayed ${macro.steps.length} steps.${title ? ` Ended on "${title.slice(0, 80)}".` : ''}`
        : final.status === 'stopped' ? `It took longer than ${SCHEDULE_TIMEOUT_MS / 60000} minutes, so it was stopped.` : final.message;
    return await record(approval ? 'stopped' : final.status, message);
  } catch (err) {
    runReserved = false;
    return record('error', err.message || String(err));
  } finally {
    if (tab) chrome.tabs.remove(tab.id).catch(() => {});
  }
}

// ---------------------------------------------------------------------
// Teach mode: you do the task, Stelee records the steps as a recording
// ---------------------------------------------------------------------

let teach = null; // { tabId, port, steps, lastEventAt, lastUrl, placeholders }

function teachLabel(st) {
  const t = st.target && st.target.name ? `"${st.target.name.slice(0, 50)}"` : '';
  if (st.name === 'goto') return `Open ${st.input.url}`;
  if (st.name === 'click') return `Click ${t || 'an element'}`;
  if (st.name === 'type') return `Type ${/^\{\{profile\./.test(st.input.text) ? st.input.text : `"${st.input.text.slice(0, 40)}"`} into ${t || 'a field'}${st.input.submit ? ', then Enter' : ''}`;
  if (st.name === 'select_option') return `Choose "${st.input.option}" in ${t || 'a dropdown'}`;
  if (st.name === 'press_key') return `Press ${st.input.key}`;
  return st.name;
}

function teachPost(ev) {
  if (!teach) return;
  try { teach.port.postMessage(ev); } catch { /* panel closed */ }
}

function teachSync() {
  teachPost({ type: 'teach-steps', steps: teach.steps.map((st, i) => ({ i, label: teachLabel(st) })) });
}

async function injectTeach(tabId) {
  await injectPageTools(tabId);
  await chrome.scripting.executeScript({ target: { tabId }, func: () => globalThis.SteleeTeach.start() });
}

function cleanTarget(t) {
  const s = (v, n) => String(v || '').slice(0, n);
  return t ? { name: s(t.name, 120), role: s(t.role, 40), tag: s(t.tag, 20), href: /^https?:/i.test(t.href || '') ? s(t.href, 2000) : '' } : null;
}

function handleTeachEvent(ev, url) {
  if (!teach || !ev) return;
  teach.lastEventAt = Date.now();
  const target = cleanTarget(ev.target);
  const last = teach.steps[teach.steps.length - 1];
  const sameTarget = (st) => st && st.target && target && st.target.name === target.name && st.target.tag === target.tag;
  if (ev.kind === 'click' && target) {
    teach.steps.push({ name: 'click', input: { index: 0 }, target, url });
  } else if (ev.kind === 'type' && target) {
    if (ev.sensitive) {
      teachPost({ type: 'teach-note', text: `Not recorded: what you typed into ${target.name ? `"${target.name}"` : 'a sensitive field'}. Passwords, codes and card numbers are never saved, so log in yourself before replaying.` });
      return;
    }
    const raw = String(ev.text || '');
    const text = teach.placeholders.get(raw.trim().toLowerCase()) || raw;
    if (last && last.name === 'type' && sameTarget(last)) last.input.text = text; // corrected what was typed
    else teach.steps.push({ name: 'type', input: { index: 0, text, clear: true }, target, url });
  } else if (ev.kind === 'select' && target) {
    if (last && last.name === 'select_option' && sameTarget(last)) last.input.option = String(ev.option || '');
    else teach.steps.push({ name: 'select_option', input: { index: 0, option: String(ev.option || '').slice(0, 200) }, target, url });
  } else if (ev.kind === 'key' && ev.key === 'Enter') {
    if (last && last.name === 'type' && sameTarget(last)) last.input.submit = true;
    else teach.steps.push({ name: 'press_key', input: { key: 'Enter' }, url });
  } else {
    return;
  }
  if (teach.steps.length > 200) teach.steps.length = 200;
  teachSync();
}

function onTeachTabUpdated(tabId, info, tab) {
  if (!teach || tabId !== teach.tabId) return;
  if (info.url && info.url !== teach.lastUrl) {
    // A navigation you didn't cause by clicking (typed URL, bookmark, back): record it as "open".
    if (Date.now() - teach.lastEventAt > 2500 && /^https?:/i.test(info.url)) {
      teach.steps.push({ name: 'goto', input: { url: info.url }, url: info.url });
      teachSync();
    }
    teach.lastUrl = info.url;
  }
  if (info.status === 'complete' && !isRestrictedUrl(tab.url)) {
    siteBlockReason(tab.url).then((blocked) => {
      if (blocked) { teachPost({ type: 'teach-note', text: `Not recording on this page: ${blocked}.` }); return; }
      injectTeach(tabId).catch(() => {});
    });
  }
}

function onTeachTabRemoved(tabId) {
  if (teach && tabId === teach.tabId) {
    teachPost({ type: 'teach-note', text: 'The tab was closed. Save what was recorded, or cancel.' });
    teach.closed = true;
  }
}

async function stopTeach() {
  if (!teach) return;
  const t = teach;
  teach = null;
  chrome.tabs.onUpdated.removeListener(onTeachTabUpdated);
  chrome.tabs.onRemoved.removeListener(onTeachTabRemoved);
  if (!t.closed) {
    try { await chrome.scripting.executeScript({ target: { tabId: t.tabId }, func: () => globalThis.SteleeTeach && globalThis.SteleeTeach.stop() }); } catch { /* page gone */ }
  }
}

function connectTeach(port) {
  port.onMessage.addListener(async (msg) => {
    if (!msg) return;
    const post = (ev) => { try { port.postMessage(ev); } catch { /* closed */ } };
    if (msg.type === 'start') {
      if (teach || activeRun || runReserved) { post({ type: 'teach-error', text: teach ? 'Teach mode is already on.' : 'Wait for the running task to finish.' }); return; }
      try {
        const tab = await activeTabIn(msg.windowId);
        if (isRestrictedUrl(tab.url) || !/^https?:/i.test(tab.url || '')) throw new Error('Open the website where the task starts, then press Teach.');
        const blocked = await siteBlockReason(tab.url);
        if (blocked) throw new SiteBlockedError(blocked);
        const profile = (await getProfile()) || {};
        const placeholders = new Map();
        for (const [key, value] of Object.entries(profile)) {
          if (typeof value === 'string' && value.trim().length >= 3) placeholders.set(value.trim().toLowerCase(), `{{profile.${key}}}`);
        }
        teach = { tabId: tab.id, port, steps: [{ name: 'goto', input: { url: tab.url }, url: tab.url }], lastEventAt: 0, lastUrl: tab.url, placeholders, startUrl: tab.url };
        chrome.tabs.onUpdated.addListener(onTeachTabUpdated);
        chrome.tabs.onRemoved.addListener(onTeachTabRemoved);
        await injectTeach(tab.id);
        post({ type: 'teach-started', host: hostOf(tab.url) });
        teachSync();
      } catch (err) {
        await stopTeach();
        post({ type: 'teach-error', text: err.message });
      }
    } else if (msg.type === 'remove' && teach && teach.port === port) {
      const i = Number(msg.index);
      if (i > 0 && i < teach.steps.length) { teach.steps.splice(i, 1); teachSync(); }
    } else if (msg.type === 'save' && teach && teach.port === port) {
      const steps = teach.steps;
      const startUrl = teach.startUrl;
      await stopTeach();
      if (steps.length < 2) { post({ type: 'teach-error', text: 'Nothing was recorded besides opening the page.' }); post({ type: 'teach-ended' }); return; }
      const name = String(msg.name || '').trim().slice(0, 80) || `Taught on ${hostOf(startUrl)}`;
      const macro = await saveMacro({ name, goal: name, steps, startUrl, taught: true });
      post({ type: 'teach-saved', id: macro.id, name, count: steps.length });
      post({ type: 'teach-ended' });
    } else if (msg.type === 'cancel' && teach && teach.port === port) {
      await stopTeach();
      post({ type: 'teach-ended' });
    }
  });
  port.onDisconnect.addListener(() => { if (teach && teach.port === port) stopTeach(); });
}

// ---------------------------------------------------------------------
// Shortcuts, context menu and omnibox -> side panel
// ---------------------------------------------------------------------

async function openPanelWith(windowId, action) {
  await setPendingPanelAction(action);
  try { await chrome.sidePanel.open({ windowId }); } catch { /* needs a user gesture; the panel picks the action up when opened */ }
}

chrome.commands.onCommand.addListener((command, tab) => {
  const windowId = tab ? tab.windowId : chrome.windows.WINDOW_ID_CURRENT;
  if (command === 'capture-tree') openPanelWith(windowId, { type: 'capture' });
  else if (command === 'new-task') openPanelWith(windowId, { type: 'focus-task' });
  else if (command === 'read-page') openPanelWith(windowId, { type: 'read' });
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (!tab) return;
  if (info.menuItemId === 'stelee-ask-selection') openPanelWith(tab.windowId, { type: 'ask', text: String(info.selectionText || '').slice(0, 2000) });
  else if (info.menuItemId === 'stelee-task-page') openPanelWith(tab.windowId, { type: 'focus-task' });
  else if (info.menuItemId === 'stelee-redact-shot') openPanelWith(tab.windowId, { type: 'redact' });
});

chrome.omnibox.setDefaultSuggestion({ description: 'Run a Stelee task: %s' });
chrome.omnibox.onInputEntered.addListener(async (text) => {
  const win = await chrome.windows.getLastFocused().catch(() => null);
  if (win) openPanelWith(win.id, { type: 'task', goal: String(text || '').slice(0, 2000) });
});

// ---------------------------------------------------------------------
// One-shot requests from the side panel
// ---------------------------------------------------------------------

const lastAutofillScan = new Map(); // tabId -> fields from the last scan
let lastManualCapture = null; // { tabId, url, elements } for "watch this element"

async function usableTab(msg) {
  const tab = await activeTabIn(msg.windowId);
  if (isRestrictedUrl(tab.url)) throw new Error('This page is browser-internal and cannot be used. Open a regular website first.');
  return tab;
}

const handlers = {
  async CAPTURE_TREE(msg) {
    const tab = await usableTab(msg);
    await applyKnownValues();
    const options = msg.options || PRESETS.lossless;
    const reuse = session && session.tabId === tab.id && session.attached;
    const sess = reuse ? session : new DebugSession(tab.id);
    try {
      if (!reuse) await sess.attach();
      const cap = await captureTree(sess, options);
      lastManualCapture = { tabId: tab.id, url: tab.url, elements: cap.elements };
      return {
        ok: true,
        siteBlocked: await siteBlockReason(tab.url),
        tree: cap.tree,
        stats: { ...cap.built.stats, url: redactUrl(tab.url).url, chars: cap.tree.length },
        redactions: cap.findings.map(({ type, risk, preview, where }) => ({ type, risk, preview, where })),
      };
    } finally {
      if (!reuse) await sess.detach();
    }
  },

  async REDACT_DEMO_TOGGLE(msg) {
    const tab = await usableTab(msg);
    return runPageTool(tab.id, (enable) => globalThis.SteleePage.toggleHighlight(enable), [Boolean(msg.enable)]);
  },

  async AUTOFILL_SCAN(msg) {
    const tab = await usableTab(msg);
    const fields = await runPageTool(tab.id, () => globalThis.SteleePage.scanFields());
    lastAutofillScan.set(tab.id, fields || []);
    return { ok: true, fields: fields || [], siteBlocked: await siteBlockReason(tab.url) };
  },

  async AUTOFILL_FILL(msg) {
    const tab = await usableTab(msg);
    const scan = lastAutofillScan.get(tab.id);
    if (!scan) throw new Error('Scan the page before filling it.');
    // Defense in depth: only indexes from our own scan, never a high-risk one.
    const allowed = new Map(scan.map((f) => [String(f.index), f]));
    const fillMap = {};
    for (const [idx, value] of Object.entries(msg.fillMap || {})) {
      const f = allowed.get(String(idx));
      if (f && f.risk !== R.RISK.HIGH_RISK) fillMap[idx] = value;
    }
    const result = await runPageTool(tab.id, (map) => globalThis.SteleePage.fillFields(map), [fillMap]);
    return { ok: true, ...result };
  },

  async SCREENSHOT_REDACT_CAPTURE(msg) {
    const tab = await usableTab(msg);
    const known = await applyKnownValues();
    const result = await captureAndRedactVisibleTab(tab, { targeted: Boolean(msg.targeted), known });
    return { ok: true, ...result };
  },

  async RUN_STATUS() {
    return { ok: true, running: Boolean(activeRun) };
  },

  async WATCH_ADD(msg) {
    const tab = await usableTab(msg);
    let selector = null;
    let text = '';
    let label = String(msg.label || '').trim();
    if (msg.elementId != null && msg.elementId !== '') {
      if (!lastManualCapture || lastManualCapture.tabId !== tab.id) throw new Error('Capture this page first, then pick an element by its [#N].');
      const el = lastManualCapture.elements.get(Number(String(msg.elementId).replace(/^#/, '')));
      if (!el) throw new Error(`No element [#${msg.elementId}] in the last capture.`);
      if (el.sessionId) throw new Error('Elements inside embedded cross-site frames cannot be watched.');
      const sess = new DebugSession(tab.id);
      try {
        await sess.attach();
        ({ selector, text } = await sess.callOn(el.backendNodeId, cssPathOfThis));
      } catch (err) {
        throw new Error(`Could not locate that element anymore (${err.message}). Capture again.`);
      } finally {
        await sess.detach();
      }
      if (!label) label = el.name ? el.name.slice(0, 60) : `[#${el.id}]`;
    } else {
      const res = await runPageTool(tab.id, () => globalThis.SteleePage.readWatched(null));
      text = res ? res.text : '';
      if (!label) label = tab.title ? tab.title.slice(0, 60) : 'Page';
    }
    const list = await getWatchers();
    list.push({
      id: newId(), url: tab.url, selector, label, intervalMin: Math.max(5, Math.min(1440, Number(msg.intervalMin) || 30)),
      lastValue: text, lastChecked: Date.now(), lastChange: null, status: 'ok',
    });
    await saveWatchers(list);
    await syncWatchAlarm();
    return { ok: true, count: list.length };
  },

  async WATCH_REMOVE(msg) {
    await saveWatchers((await getWatchers()).filter((w) => w.id !== msg.id));
    await syncWatchAlarm();
    return { ok: true };
  },

  async SCHEDULE_RUN_NOW(msg) {
    const macro = (await getMacros()).find((m) => m.id === msg.id);
    if (!macro) throw new Error('That recording no longer exists.');
    if (activeRun || runReserved || teach) throw new Error('Wait for the running task to finish.');
    const result = await runScheduled(macro, { manual: true });
    return { ok: true, ...result };
  },

  // Read aloud: local only, nothing is sent to a model.
  async READ_OUTLINE(msg) {
    const tab = await usableTab(msg);
    await injectPageTools(tab.id);
    const [res] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => globalThis.SteleeRead.outline() });
    return { ok: true, tabId: tab.id, ...(res && res.result) };
  },

  async READ_FOCUS(msg) {
    const tab = await usableTab(msg);
    const [res] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: (i) => (globalThis.SteleeRead ? globalThis.SteleeRead.focus(i) : { ok: false, stale: true }), args: [Number(msg.index)] });
    return { ok: true, ...(res && res.result) };
  },

  async READ_ACTIVATE(msg) {
    const tab = await usableTab(msg);
    const [res] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: (i) => (globalThis.SteleeRead ? globalThis.SteleeRead.activate(i) : { ok: false, stale: true }), args: [Number(msg.index)] });
    return { ok: true, ...(res && res.result) };
  },

  async READ_CLEAR(msg) {
    const tab = await activeTabIn(msg.windowId).catch(() => null);
    if (tab && !isRestrictedUrl(tab.url)) {
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => globalThis.SteleeRead && globalThis.SteleeRead.clear() }).catch(() => {});
    }
    return { ok: true };
  },

  async WATCH_CHECK_NOW(msg) {
    const changed = await checkWatchers({ force: true, onlyId: msg.id || null });
    return { ok: true, changed };
  },
};

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // Teach mode events come from our recorder in the tab being taught, and only from it.
  if (msg && msg.type === 'TEACH_EVENT') {
    if (teach && sender.id === chrome.runtime.id && sender.tab && sender.tab.id === teach.tabId && sender.frameId === 0) handleTeachEvent(msg.event, sender.tab.url);
    return false;
  }
  // Only answer our own extension pages; messages for the offscreen document are left to it.
  if (!msg || msg.target === 'offscreen' || !Object.prototype.hasOwnProperty.call(handlers, msg.type)) return false;
  if (!fromExtensionPage(sender)) return false;
  handlers[msg.type](msg).then(
    (result) => sendResponse(result),
    (err) => sendResponse({ ok: false, error: err.message || String(err) }),
  );
  return true;
});


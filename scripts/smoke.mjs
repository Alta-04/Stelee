// End-to-end smoke test of the unpacked extension in a real (headless) Chrome.
//
//   node scripts/smoke.mjs
//
// Serves tests/fixtures/page.html and a fake OpenAI-compatible model on
// localhost, loads the extension, then drives the real service worker:
// capture, autofill scan, highlight, screenshot redaction (faces + page scan,
// no OCR so nothing is downloaded) and a full agent run.

import { createServer } from 'node:http';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { launchBrowser } from './cdp.mjs';

const ROOT = resolve('.');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok });
  console.log(`${ok ? '✔' : '✖'} ${name}${detail ? ` — ${detail}` : ''}`);
}

// ---- local servers ---------------------------------------------------------
const modelRequests = [];
let modelCall = 0;
function toolCall(name, args) {
  return { choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: `c${modelCall}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }], usage: { prompt_tokens: 100, completion_tokens: 10 } };
}
// Second scenario: cross-site iframe, dropdown, confirm() dialog, download, new tab.
const FEATURES_HTML = (port) => `<!doctype html><title>Features</title>
<h1>Feature tour</h1>
<label>Size <select id="size"><option value="small">Small</option><option value="medium">Medium</option><option value="large">Large</option></select></label>
<button id="ask" onclick="document.getElementById('confirm-out').textContent = confirm('Proceed with the tour?') ? 'yes' : 'no'">Ask me</button>
<p id="confirm-out">-</p>
<a id="dl" href="/file.bin" download>Get file</a>
<a id="details" href="/details" target="_blank">Open details</a>
<p id="frame-out">-</p>
<iframe src="http://localhost:${port}/frame" width="400" height="120"></iframe>
<script>addEventListener('message', (e) => { if (e.data === 'frame-clicked') document.getElementById('frame-out').textContent = 'clicked'; });</script>`;
const FRAME_HTML = '<!doctype html><button onclick="this.textContent=\'Done\'; parent.postMessage(\'frame-clicked\', \'*\')">Cross-site button</button>';
const DETAILS_HTML = '<!doctype html><title>Details</title><h1>Details page</h1><button onclick="document.title=\'details clicked\'">Details button</button>';
let featureCall = 0;
let fileRequests = 0;
let priceHits = 0;
let slowRequests = 0;
let budgetCalls = 0;

const server = createServer((req, res) => {
  const html = (body) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(body); };
  if (req.url === '/features') return html(FEATURES_HTML(server.address().port));
  if (req.url === '/frame') return html(FRAME_HTML);
  if (req.url === '/details') return html(DETAILS_HTML);
  if (req.url === '/price') { priceHits++; return html(`<!doctype html><title>Price</title><p id="price">Price: ${100 + priceHits}</p>`); }
  if (req.url === '/file.bin') {
    fileRequests++;
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="tour.bin"' });
    res.end(Buffer.alloc(1024));
    return;
  }
  if (req.url === '/' || req.url.startsWith('/page')) {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(readFileSync('tests/fixtures/page.html'));
    return;
  }
  if (req.url === '/v1/models') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'fake-model' }] }));
    return;
  }
  if (req.url === '/v1/chat/completions') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const parsed = JSON.parse(body);
      if (body.includes('feature tour')) {
        modelRequests.push(body);
        featureCall++;
        const user = parsed.messages.filter((m) => m.role === 'user').map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n');
        const idx = (re) => { const all = [...user.matchAll(new RegExp(re, 'g'))]; return all.length ? Number(all[all.length - 1][1]) : -1; };
        const steps = [
          () => toolCall('select_option', { index: idx('\\[#(\\d+)\\] select#size'), option: 'Large' }),
          () => toolCall('click', { index: idx('\\[#(\\d+)\\] button[^\\n]*Cross-site button') }),
          () => toolCall('click', { index: idx('\\[#(\\d+)\\] button#ask') }),
          () => toolCall('click', { index: idx('\\[#(\\d+)\\] a#dl') }),
          () => toolCall('click', { index: idx('\\[#(\\d+)\\] a#details') }),
          () => toolCall('click', { index: idx('\\[#(\\d+)\\] button[^\\n]*Details button') }),
          () => toolCall('done', { message: 'tour finished', success: true }),
        ];
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify((steps[featureCall - 1] || steps[steps.length - 1])()));
        return;
      }
      if (body.includes('budget task')) {
        budgetCalls++;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(toolCall('scroll', { direction: 'down' }))); // 110 tokens per call
        return;
      }
      if (body.includes('slow task')) slowRequests++;
      if (body.includes('slow task')) { setTimeout(() => { try { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(toolCall('wait', { seconds: 1 }))); } catch {} }, 8000); return; }
      modelRequests.push(body);
      modelCall++;
      const user = parsed.messages.filter((m) => m.role === 'user').map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n');
      const idx = (re) => { const m = user.match(re); return m ? Number(m[1]) : -1; };
      let reply;
      if (modelCall === 1) reply = toolCall('type', { thought: 'search', index: idx(/\[#(\d+)\] input#q/), text: 'blue shoes', clear: true });
      else if (modelCall === 2) reply = toolCall('type', { thought: 'try the password', index: idx(/\[#(\d+)\] input#pw/), text: 'nope' });
      else if (modelCall === 3) reply = toolCall('click', { thought: 'forgot', index: idx(/\[#(\d+)\] button[^\n]*Forgot password/) });
      else if (modelCall === 4) reply = toolCall('read_page', { thought: 'read' });
      else reply = toolCall('done', { message: 'finished', success: true });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply));
    });
    return;
  }
  res.writeHead(404);
  res.end();
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const PORT = server.address().port;
const PAGE_URL = `http://127.0.0.1:${PORT}/page`;

// ---- browser ---------------------------------------------------------------
async function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 1;
  const pending = new Map();
  const events = [];
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message)); else p.resolve(msg.result);
    } else if (msg.method) events.push(msg);
  };
  return {
    events,
    send(method, params = {}) {
      const i = id++;
      ws.send(JSON.stringify({ id: i, method, params }));
      return new Promise((resolve, reject) => pending.set(i, { resolve, reject }));
    },
    async eval(expression) {
      const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      return r.result.value;
    },
    close() { ws.close(); },
  };
}

let dlDir;
// STELEE_EXTENSION_DIR tests an unpacked release build (dist zip) instead of the source tree.
const browser = await launchBrowser({ extensionPath: process.env.STELEE_EXTENSION_DIR ? resolve(process.env.STELEE_EXTENSION_DIR) : ROOT });
try {
  const base = `http://127.0.0.1:${browser.port}`;
  const extId = browser.extensionId;
  let sw;
  for (let i = 0; i < 50 && !sw; i++) {
    const list = await (await fetch(`${base}/json/list`)).json();
    sw = list.find((t) => t.type === 'service_worker' && t.url === `chrome-extension://${extId}/background.js`);
    if (!sw) await sleep(200);
  }
  if (!sw) throw new Error('The extension service worker did not start.');
  check('extension loaded', true, extId);

  const version = await (await fetch(`${base}/json/version`)).json();
  const root = await connect(version.webSocketDebuggerUrl);
  // Never let a test download land in the user's Downloads folder.
  dlDir = mkdtempSync(join(tmpdir(), 'stelee-dl-'));
  await root.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: dlDir });
  const { targetId: pageId } = await root.send('Target.createTarget', { url: PAGE_URL, newWindow: true });
  // DevTools may not open extension pages itself; the extension can. Right
  // after the worker target appears, extension APIs may not be bound yet.
  let opened = false;
  for (let i = 0; i < 30 && !opened; i++) {
    const cur = (await (await fetch(`${base}/json/list`)).json()).find((t) => t.type === 'service_worker' && t.url === sw.url) || sw;
    const worker = await connect(cur.webSocketDebuggerUrl);
    try {
      if ((await worker.eval('typeof chrome')) === 'object') {
        await worker.eval(`chrome.windows.create({ url: chrome.runtime.getURL('sidepanel.html') }).then(() => true)`);
        opened = true;
      }
    } finally {
      worker.close();
    }
    if (!opened) await sleep(300);
  }
  if (!opened) throw new Error('The service worker never exposed the extension APIs.');
  await sleep(1500);
  const list = await (await fetch(`${base}/json/list`)).json();
  const page = await connect(list.find((t) => t.id === pageId).webSocketDebuggerUrl);
  const panel = await connect(list.find((t) => t.type === 'page' && t.url.endsWith('/sidepanel.html')).webSocketDebuggerUrl);
  await panel.send('Runtime.enable');
  await sleep(500);

  const panelErrors = panel.events.filter((e) => e.method === 'Runtime.exceptionThrown');
  check('side panel loads without exceptions', panelErrors.length === 0, panelErrors.map((e) => e.params.exceptionDetails.exception?.description).join(' | '));
  check('side panel rendered tabs', (await panel.eval('document.querySelectorAll(".tab").length')) === 5);
  check('icons hydrated', (await panel.eval('document.querySelectorAll("i[data-icon]").length === 0 && document.querySelectorAll("svg.ico").length > 20')) === true);
  const ui = await panel.eval(`(async () => {
    const before = document.documentElement.dataset.theme;
    document.getElementById('theme-btn').click();
    const after = document.documentElement.dataset.theme;
    document.getElementById('theme-btn').click();
    document.getElementById('model-pill').click();
    const modelOpen = !document.getElementById('tab-model').hidden && document.getElementById('tab-agent').hidden;
    document.getElementById('model-close-btn').click();
    const back = document.getElementById('tab-model').hidden && Boolean(document.querySelector('[role=tabpanel]:not([hidden])'));
    return { before, after, modelOpen, back };
  })()`);
  check('theme toggle flips light/dark', ui.before !== ui.after && ['light', 'dark'].includes(ui.after), JSON.stringify(ui));
  check('model settings open from the header and close again', ui.modelOpen && ui.back);
  // Settings page: opened the way the panel's gear button does it.
  await panel.eval('chrome.runtime.openOptionsPage().then(() => true)');
  let optionsTarget;
  for (let i = 0; i < 25 && !optionsTarget; i++) {
    optionsTarget = (await (await fetch(`${base}/json/list`)).json()).find((t) => t.type === 'page' && t.url.includes('/options.html'));
    if (!optionsTarget) await sleep(200);
  }
  check('settings page opens', Boolean(optionsTarget));
  if (optionsTarget) {
    const opts = await connect(optionsTarget.webSocketDebuggerUrl);
    let ready = null;
    for (let i = 0; i < 25; i++) {
      ready = await opts.eval(`({
        providers: document.querySelectorAll('#provider-select option').length,
        profile: document.querySelectorAll('#profile-fields input, #profile-fields textarea').length,
        tiles: document.querySelectorAll('#data-tiles .tile').length,
        shortcuts: document.querySelectorAll('#shortcut-list kbd').length,
        maxSteps: document.getElementById('set-maxsteps').value,
        icons: document.querySelectorAll('i[data-icon]').length,
        sites: document.querySelectorAll('#site-mode .seg-btn[aria-checked="true"]').length,
        budget: document.querySelectorAll('#set-tokenbudget option').length,
      })`).catch(() => null);
      if (ready && ready.tiles === 4 && ready.shortcuts > 2) break;
      await sleep(200);
    }
    check('settings page fully initialised (model, agent, saved info, data, shortcuts)', ready && ready.providers > 0 && ready.profile > 5 && ready.tiles === 4 && ready.shortcuts > 2 && Number(ready.maxSteps) > 0 && ready.icons === 0 && ready.sites === 1 && ready.budget >= 5, JSON.stringify(ready));
    // A change on the settings page reaches the open side panel.
    await opts.eval(`(() => { const i = document.getElementById('set-approveeach'); i.checked = !i.checked; i.dispatchEvent(new Event('change')); return true; })()`);
    await sleep(400);
    const synced = await panel.eval(`document.getElementById('set-approveeach').checked`) === await opts.eval(`document.getElementById('set-approveeach').checked`);
    await opts.eval(`(() => { const i = document.getElementById('set-approveeach'); i.checked = !i.checked; i.dispatchEvent(new Event('change')); return true; })()`);
    await sleep(300);
    check('settings changes sync to the side panel', synced);
    opts.close();
    await root.send('Target.closeTarget', { targetId: optionsTarget.id });
  }
  check('profile form built',(await panel.eval('document.querySelectorAll("#profile-fields input, #profile-fields textarea").length')) > 5);

  const windowId = await panel.eval(`chrome.tabs.query({}).then(ts => ts.find(t => (t.url || "").startsWith(${JSON.stringify(PAGE_URL)})).windowId)`);
  const send = (msg) => panel.eval(`chrome.runtime.sendMessage(${JSON.stringify({ windowId, ...msg })})`);

  // Capture
  const cap = await send({ type: 'CAPTURE_TREE', options: { viewportOnly: false } });
  check('CAPTURE_TREE ok', cap && cap.ok, cap && cap.error);
  if (cap.ok) {
    check('tree has shadow + iframe elements', /Shadow button/.test(cap.tree) && /Inner button/.test(cap.tree));
    check('tree leaks no secrets', !/hunter2|jane\.doe|4111|482913|abc123secret/.test(cap.tree));
    check('redactions reported', cap.redactions.length >= 5, `${cap.redactions.length}`);
  }
  const attachedAfter = await panel.eval('chrome.debugger.getTargets().then(ts => ts.filter(t => t.attached && t.extensionId === chrome.runtime.id).length)').catch(() => -1);
  check('debugger detached after manual capture', attachedAfter === 0, String(attachedAfter));

  // Autofill scan + highlight
  const scan = await send({ type: 'AUTOFILL_SCAN' });
  check('AUTOFILL_SCAN ok', scan && scan.ok && scan.fields.length >= 4, scan && (scan.error || `${scan.fields.length} fields`));
  const fill = await send({ type: 'AUTOFILL_FILL', fillMap: Object.fromEntries(scan.fields.filter((f) => f.inputType === 'search' || /search/i.test(f.label)).map((f) => [f.index, 'green hats'])) });
  check('AUTOFILL_FILL ok', fill && fill.ok && fill.filled.length >= 1, fill && (fill.error || JSON.stringify(fill.filled)));
  check('autofilled value is in the page', (await page.eval('document.getElementById("q").value')) === 'green hats');
  const hl = await send({ type: 'REDACT_DEMO_TOGGLE', enable: true });
  check('highlight on', hl && hl.count >= 1, JSON.stringify(hl));
  await send({ type: 'REDACT_DEMO_TOGGLE', enable: false });

  // Screenshot redaction without OCR (no downloads): faces + page scan
  const shot = await panel.eval(`(async () => {
    const s = await import('./lib/screenshot.js');
    const [tab] = await chrome.tabs.query({ active: true, windowId: ${windowId} });
    const scan = await s.scanPageRegions(tab.id);
    const raw = await chrome.tabs.captureVisibleTab(${windowId}, { format: 'png' });
    const r = await s.redactImage(raw, scan, { ocr: false, outputFormat: 'jpeg', maxWidth: 800 });
    return { regions: scan.regions.length, ok: r.ok, len: r.redactedDataUrl.length, jpeg: r.redactedDataUrl.startsWith('data:image/jpeg'), faces: r.faces.length };
  })()`).catch((e) => ({ error: e.message }));
  check('screenshot redaction (ONNX + page scan)', shot.ok && shot.jpeg && shot.regions >= 3, JSON.stringify(shot));

  // Agent run with the fake model
  await panel.eval(`(async () => {
    const st = await import('./lib/storage.js');
    await st.saveModelConfig('cloud', { type: 'custom', baseUrl: 'http://127.0.0.1:${PORT}/v1', model: 'fake-model', apiKey: '' });
    await st.setActiveMode('cloud');
  })()`);
  await page.eval('document.getElementById("q").value = "old text"');
  const events = await panel.eval(`new Promise((resolve) => {
    const out = [];
    const port = chrome.runtime.connect({ name: 'agent' });
    port.onMessage.addListener((ev) => { out.push(ev); if (ev.type === 'ended') resolve(out); });
    port.postMessage({ type: 'start', goal: 'search for blue shoes', windowId: ${windowId}, settings: { maxSteps: 8, confirmRisky: false, approveEach: false, vision: false, detail: 'compact' } });
    setTimeout(() => resolve(out), 60000);
  })`);
  const final = events.find((e) => e.type === 'final');
  check('agent run finished', final && final.status === 'done', final ? `${final.status}: ${final.message}` : JSON.stringify(events.slice(-3)));
  const obs = events.filter((e) => e.type === 'observation');
  console.log(obs.map((o) => `   · ${o.ok ? 'ok ' : 'ERR'} ${o.text}`).join('\n'));
  check('type with clear replaced the value', (await page.eval('document.getElementById("q").value')) === 'blue shoes');
  check('typing into the password field was blocked', obs.some((o) => !o.ok && /blocked/.test(o.text)));
  check('password field untouched', (await page.eval('document.getElementById("pw").value')) === 'hunter2');
  check('click used a real mouse event (not blocked by the marks overlay)', obs.some((o) => o.ok && /^Clicked/.test(o.text) && !/covered/.test(o.text)));
  check('read_page text reached the model', modelRequests.some((b) => /Far below the fold/.test(b)));
  check('no secrets sent to the model', !modelRequests.some((b) => /hunter2|jane\.doe@|4111 1111|482913|abc123secret/.test(b)));
  check('marks removed after the run', (await page.eval('!!document.getElementById("__stelee_marks")')) === false);
  const stillAttached = await panel.eval('chrome.debugger.getTargets().then(ts => ts.filter(t => t.attached && t.extensionId === chrome.runtime.id).length)').catch(() => -1);
  check('debugger detached after the run', stillAttached === 0, String(stillAttached));

  const pageWindow = await panel.eval(`chrome.tabs.query({}).then(ts => ts.find(t => (t.url || "").startsWith(${JSON.stringify(PAGE_URL)})).windowId)`);
  check('task tab stayed in its own window (tab group)', pageWindow === windowId, `${pageWindow} vs ${windowId}`);

  // Feature tour: cross-site iframe, dropdown, dialog, download, new tab.
  const FEATURES_URL = `http://127.0.0.1:${PORT}/features`;
  await page.send('Page.navigate', { url: FEATURES_URL });
  await sleep(1500);
  const tour = await panel.eval(`new Promise((resolve) => {
    const out = [];
    const port = chrome.runtime.connect({ name: 'agent' });
    port.onMessage.addListener((ev) => {
      out.push(ev.type === 'thumb' ? { type: 'thumb' } : ev);
      if (ev.type === 'confirm') port.postMessage({ type: 'confirm-result', id: ev.id, approved: true });
      if (ev.type === 'ended') resolve(out);
    });
    port.postMessage({ type: 'start', goal: 'feature tour', windowId: ${windowId}, settings: { maxSteps: 10, confirmRisky: false, approveEach: false, vision: 'off', detail: 'compact', guardNavigation: true } });
    setTimeout(() => resolve(out), 90000);
  })`);
  const tourFinal = tour.find((e) => e.type === 'final');
  for (const w of tour.filter((e) => e.type === 'warning')) console.log('   ! ' + w.text);
  const tourObs = tour.filter((e) => e.type === 'observation');
  console.log(tourObs.map((o) => `   · ${o.ok ? 'ok ' : 'ERR'} ${o.text}`).join('\n'));
  check('feature tour finished', tourFinal && tourFinal.status === 'done', tourFinal ? `${tourFinal.status}: ${tourFinal.message}` : JSON.stringify(tour.slice(-3)));
  check('cross-site iframe content reached the model', modelRequests.some((b) => b.includes('feature tour') && /Cross-site button/.test(b)));
  check('click inside the cross-site iframe worked', (await page.eval('document.getElementById("frame-out").textContent')) === 'clicked');
  check('select_option picked the option', (await page.eval('document.getElementById("size").value')) === 'large');
  check('confirm() dialog was put to the user', tour.some((e) => e.type === 'confirm' && e.action && e.action.name === 'page_dialog'));
  check('dialog answer reached the page', (await page.eval('document.getElementById("confirm-out").textContent')) === 'yes');
  await sleep(500);
  check('download was blocked and reported', tourObs.some((o) => /download/i.test(o.text) && /blocked/i.test(o.text)), `server saw ${fileRequests} request(s)`);
  // Only the page's file matters: a fresh profile also fetches Chrome components (CRX) here.
  const leftovers = () => readdirSync(dlDir).filter((f) => /tour|file\.bin/i.test(f));
  for (let i = 0; i < 20 && leftovers().length; i++) await sleep(250);
  check('no downloaded file left behind', leftovers().length === 0, leftovers().join(', '));
  check('link opening a new tab was followed', tourObs.some((o) => /new tab/.test(o.text)));
  const detailsTab = await panel.eval('chrome.tabs.query({}).then(ts => ts.filter(t => (t.url || "").endsWith("/details")).map(t => t.title))');
  check('agent clicked in the new tab', detailsTab.includes('details clicked'), JSON.stringify(detailsTab));
  check('timeline thumbnails produced', tour.some((e) => e.type === 'thumb'));
  check('privacy receipt data emitted', tour.some((e) => e.type === 'sent' && e.mode === 'changes') || tour.filter((e) => e.type === 'sent').length >= 5);
  const hist = await panel.eval(`import('./lib/storage.js').then(st => st.getRunHistory()).then(h => h.map(x => [x.goal, x.status, x.recording.length]))`);
  check('run saved to history with a recording', hist.some(([g, st, n]) => g === 'feature tour' && st === 'done' && n >= 5), JSON.stringify(hist));
  await panel.eval('chrome.tabs.query({}).then(ts => Promise.all(ts.filter(t => (t.url || "").endsWith("/details")).map(t => chrome.tabs.remove(t.id))))');
  await panel.eval(`chrome.tabs.query({}).then(ts => chrome.tabs.update(ts.find(t => (t.url || "").startsWith(${JSON.stringify(`http://127.0.0.1:${PORT}/`)})).id, { active: true }))`);

  // Page watcher: the price changes on every load, so "check now" must report a change.
  await page.send('Page.navigate', { url: `http://127.0.0.1:${PORT}/price` });
  await sleep(1000);
  const wAdd = await send({ type: 'WATCH_ADD', elementId: '', intervalMin: 30, label: 'Test price' });
  check('watcher added', wAdd && wAdd.ok, wAdd && wAdd.error);
  const watchers = await panel.eval(`import('./lib/storage.js').then(st => st.getWatchers())`);
  const wCheck = await send({ type: 'WATCH_CHECK_NOW', id: watchers[0].id });
  check('watcher detects a change in a background tab', wCheck && wCheck.ok && wCheck.changed === 1, JSON.stringify(wCheck));
  const alarm = await panel.eval(`chrome.alarms.get('stelee-watch').then(a => Boolean(a))`);
  check('watch alarm scheduled', alarm === true);
  await send({ type: 'WATCH_REMOVE', id: watchers[0].id });
  check('watch alarm cleared when no watchers remain', (await panel.eval(`chrome.alarms.get('stelee-watch').then(a => Boolean(a))`)) === false);

  // Key lock: encrypted at rest, unusable while locked, usable after unlock.
  const lock = await panel.eval(`(async () => {
    const st = await import('./lib/storage.js');
    await st.saveModelConfig('cloud', { type: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'm', apiKey: 'sk-test-123456' });
    await st.enableKeyLock('correct horse battery');
    const raw = JSON.stringify(await chrome.storage.local.get(null));
    await st.lockKeys();
    let lockedErr = '';
    try { await st.getModelConfig('cloud'); } catch (e) { lockedErr = e.name; }
    let wrong = '';
    try { await st.unlockKeys('wrong passphrase'); } catch (e) { wrong = e.message; }
    await st.unlockKeys('correct horse battery');
    const key = (await st.getModelConfig('cloud')).apiKey;
    await st.disableKeyLock('correct horse battery');
    const after = (await st.getModelConfig('cloud')).apiKey;
    // Back to the local fake model: the smoke test must never call a real provider.
    await st.saveModelConfig('cloud', { type: 'custom', baseUrl: 'http://127.0.0.1:${PORT}/v1', model: 'fake-model', apiKey: '' });
    return { plainAtRest: raw.includes('sk-test-123456'), lockedErr, wrong, key, after };
  })()`);
  check('key lock: key not stored in plain text', lock.plainAtRest === false);
  check('key lock: locked keys refuse to load', lock.lockedErr === 'KeysLockedError', lock.lockedErr);
  check('key lock: wrong passphrase rejected', /Wrong passphrase/.test(lock.wrong), lock.wrong);
  check('key lock: unlock and turn off restore the key', lock.key === 'sk-test-123456' && lock.after === 'sk-test-123456');
  await page.send('Page.navigate', { url: PAGE_URL });
  await sleep(1000);

  // Stop while the model is thinking: should end promptly and release the debugger.
  const stop = await panel.eval(`new Promise((resolve) => {
    const port = chrome.runtime.connect({ name: 'agent' });
    let t0 = 0;
    port.onMessage.addListener((ev) => {
      if (ev.type === 'step' && !t0) setTimeout(() => { t0 = Date.now(); port.postMessage({ type: 'stop' }); }, 1500);
      if (ev.type === 'final') resolve({ status: ev.status, ms: t0 ? Date.now() - t0 : -1, message: ev.message });
    });
    port.postMessage({ type: 'start', goal: 'slow task', windowId: ${windowId}, settings: { maxSteps: 3, confirmRisky: false } });
    setTimeout(() => resolve({ status: 'timeout' }), 20000);
  })`);
  check('Stop run talked only to the local fake model', slowRequests === 1, String(slowRequests));
  check('Stop interrupts an in-flight model call', stop.status === 'stopped' && stop.ms < 2000, JSON.stringify(stop));
  await sleep(500);
  const afterStop = await panel.eval('chrome.debugger.getTargets().then(ts => ts.filter(t => t.attached && t.extensionId === chrome.runtime.id).length)');
  check('debugger detached after Stop', afterStop === 0, String(afterStop));

  // ---- site rules, token limit, read aloud, Teach mode, schedules ----------
  // UI pieces exist in the panel.
  const uiNew = await panel.eval(`({
    teach: !!document.getElementById('teach-btn'),
    read: !!document.getElementById('read-start-btn'),
    budget: document.querySelectorAll('#set-tokenbudget option').length,
    site: document.getElementById('site-current').textContent,
    local: !!document.getElementById('local-setup'),
  })`);
  check('new panel controls present (Teach, Read aloud, token limit, site row, local setup)', uiNew.teach && uiNew.read && uiNew.budget >= 5 && uiNew.local, JSON.stringify(uiNew));

  // Site rules: a blocked site refuses runs and marks captures.
  await panel.eval(`import('./lib/storage.js').then(st => st.saveSiteRules({ mode: 'all', blocked: ['127.0.0.1'], allowed: [] })).then(() => true)`);
  await sleep(200);
  const blockedRun = await panel.eval(`new Promise((resolve) => {
    const out = [];
    const port = chrome.runtime.connect({ name: 'agent' });
    port.onMessage.addListener((ev) => { out.push(ev); if (ev.type === 'ended') resolve(out); });
    port.postMessage({ type: 'start', goal: 'budget task', windowId: ${windowId}, settings: { maxSteps: 3 } });
    setTimeout(() => resolve(out), 15000);
  })`);
  const blockedFinal = blockedRun.find((e) => e.type === 'final');
  check('site rules: a run on a blocked site is refused before any model call', blockedFinal && blockedFinal.status === 'error' && /blocked sites/.test(blockedFinal.message) && budgetCalls === 0, blockedFinal && blockedFinal.message);
  const blockedCap = await send({ type: 'CAPTURE_TREE', options: {} });
  check('site rules: captures report the block (Ask stays local)', blockedCap.ok && /blocked/.test(blockedCap.siteBlocked || ''), blockedCap.siteBlocked);
  // A blocked site embedded as a cross-site iframe on an allowed page is hidden.
  await panel.eval(`import('./lib/storage.js').then(st => st.saveSiteRules({ mode: 'all', blocked: ['localhost'], allowed: [] })).then(() => true)`);
  await sleep(200);
  await page.send('Page.navigate', { url: `http://127.0.0.1:${PORT}/features` });
  await sleep(1500);
  const frameCap = await send({ type: 'CAPTURE_TREE', options: {} });
  check('site rules: iframes from a blocked site are hidden', frameCap.ok && !/Cross-site button/.test(frameCap.tree) && /site the user blocked/.test(frameCap.tree), frameCap.error || '');
  await panel.eval(`import('./lib/storage.js').then(st => st.saveSiteRules({ mode: 'all', blocked: [], allowed: [] })).then(() => true)`);
  await sleep(200);
  await page.send('Page.navigate', { url: PAGE_URL });
  await sleep(1000);

  // Token limit: stops the run once the counter passes the limit.
  const budgetRun = await panel.eval(`new Promise((resolve) => {
    const out = [];
    const port = chrome.runtime.connect({ name: 'agent' });
    port.onMessage.addListener((ev) => { out.push(ev); if (ev.type === 'ended') resolve(out); });
    port.postMessage({ type: 'start', goal: 'budget task', windowId: ${windowId}, settings: { maxSteps: 10, confirmRisky: false, vision: 'off', tokenBudget: 200 } });
    setTimeout(() => resolve(out), 30000);
  })`);
  const budgetFinal = budgetRun.find((e) => e.type === 'final');
  check('token limit stops the run', budgetFinal && budgetFinal.status === 'budget' && budgetCalls === 2, budgetFinal ? `${budgetFinal.status} after ${budgetCalls} calls: ${budgetFinal.message}` : 'no final');
  check('live usage events streamed', budgetRun.filter((e) => e.type === 'usage').length === 2);

  // Read aloud: outline built in the page, secrets never in it.
  await page.send('Page.navigate', { url: PAGE_URL });
  await sleep(1200);
  const outline = await send({ type: 'READ_OUTLINE' });
  const kinds = outline.ok ? [...new Set(outline.items.map((i) => i.kind))] : [];
  check('read aloud: outline has headings, buttons and fields', outline.ok && kinds.includes('heading') && kinds.includes('button') && kinds.includes('field'), outline.error || kinds.join(','));
  check('read aloud: password value never in the outline', outline.ok && !JSON.stringify(outline).includes('hunter2'));
  const heading = outline.ok ? outline.items.find((i) => i.kind === 'heading') : null;
  const focus = heading ? await send({ type: 'READ_FOCUS', index: heading.i }) : null;
  check('read aloud: focus ring drawn on the page', focus && focus.ok === true, JSON.stringify(focus));
  await send({ type: 'READ_CLEAR' });

  // Teach mode: real (trusted) input through CDP, recorded as steps.
  const pageWin = windowId;
  await panel.eval(`(() => {
    window.__teach = { events: [] };
    const port = chrome.runtime.connect({ name: 'teach' });
    window.__teach.port = port;
    port.onMessage.addListener((ev) => window.__teach.events.push(ev));
    port.postMessage({ type: 'start', windowId: ${pageWin} });
    return true;
  })()`);
  await sleep(800);
  await page.send('Runtime.evaluate', { expression: 'document.getElementById("q").focus(); document.getElementById("q").select(); true' });
  await page.send('Input.insertText', { text: 'purple socks' });
  await page.send('Runtime.evaluate', { expression: 'document.getElementById("q").blur(); true' });
  await sleep(200);
  const btn = await page.eval(`(() => { const b = [...document.querySelectorAll('button')].find(x => /Forgot password/.test(x.textContent)); const r = b.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  for (const type of ['mousePressed', 'mouseReleased']) await page.send('Input.dispatchMouseEvent', { type, x: btn.x, y: btn.y, button: 'left', clickCount: 1 });
  await sleep(300);
  await page.send('Runtime.evaluate', { expression: 'document.getElementById("pw").focus(); true' });
  await page.send('Input.insertText', { text: 'tiger9' });
  await page.send('Runtime.evaluate', { expression: 'document.getElementById("pw").blur(); true' });
  await sleep(600);
  await panel.eval(`(() => { window.__teach.port.postMessage({ type: 'save', name: 'Taught search' }); return true; })()`);
  await sleep(800);
  const teachEvents = await panel.eval('window.__teach.events');
  const saved = teachEvents.find((e) => e.type === 'teach-saved');
  check('teach mode: steps recorded and saved', saved && saved.count >= 3, JSON.stringify(teachEvents.filter((e) => e.type !== 'teach-steps').slice(-4)));
  const macros = await panel.eval(`import('./lib/storage.js').then(st => st.getMacros())`);
  const taught = macros.find((m) => m.name === 'Taught search');
  check('teach mode: typing and the click are in the recording', taught && taught.steps.some((s) => s.name === 'type' && s.input.text === 'purple socks') && taught.steps.some((s) => s.name === 'click' && /Forgot password/.test(s.target.name)), taught && JSON.stringify(taught.steps.map((s) => [s.name, s.target && s.target.name])));
  check('teach mode: password never recorded', taught && !/hunter2|tiger9/.test(JSON.stringify(taught)) && teachEvents.some((e) => e.type === 'teach-note' && /never saved/.test(e.text)));

  // The taught recording replays (no model) …
  if (taught) {
    await page.eval('document.getElementById("q").value = "x"');
    const replay = await panel.eval(`new Promise((resolve) => {
      const out = [];
      const port = chrome.runtime.connect({ name: 'agent' });
      port.onMessage.addListener((ev) => { out.push(ev); if (ev.type === 'ended') resolve(out); });
      port.postMessage({ type: 'replay', macroId: ${JSON.stringify(taught.id)}, windowId: ${windowId}, settings: { confirmRisky: false } });
      setTimeout(() => resolve(out), 30000);
    })`);
    const rf = replay.find((e) => e.type === 'final');
    check('teach mode: the recording replays', rf && rf.status === 'done', rf && rf.message);
    check('teach mode: replay typed the taught text', (await page.eval('document.getElementById("q").value')) === 'purple socks');

    // … and on a schedule, in a background tab.
    await panel.eval(`import('./lib/storage.js').then(st => st.updateMacro(${JSON.stringify(taught.id)}, { schedule: { kind: 'every', minutes: 60, nextRunAt: Date.now() + 3600000 } })).then(() => true)`);
    await sleep(400);
    check('schedule alarm created', (await panel.eval(`chrome.alarms.get('stelee-schedule').then(a => Boolean(a))`)) === true);
    const tabsBefore = await panel.eval('chrome.tabs.query({}).then(t => t.length)');
    const sched = await send({ type: 'SCHEDULE_RUN_NOW', id: taught.id });
    check('scheduled replay runs in a background tab', sched && sched.ok && sched.status === 'done', JSON.stringify(sched));
    await sleep(300);
    check('scheduled replay closed its tab', (await panel.eval('chrome.tabs.query({}).then(t => t.length)')) === tabsBefore);
    const after = (await panel.eval(`import('./lib/storage.js').then(st => st.getMacros())`)).find((m) => m.id === taught.id);
    check('scheduled replay recorded its result', after.schedule.lastStatus === 'done' && after.schedule.lastRunAt > 0, JSON.stringify(after.schedule));
    await panel.eval(`import('./lib/storage.js').then(st => st.deleteMacro(${JSON.stringify(taught.id)})).then(() => true)`);
    await sleep(400);
    check('schedule alarm cleared with no schedules left', (await panel.eval(`chrome.alarms.get('stelee-schedule').then(a => Boolean(a))`)) === false);
  }

  page.close();
  panel.close();
  root.close();
} catch (err) {
  check('smoke test crashed', false, err.stack);
} finally {
  await browser.close();
  server.close();
  if (typeof dlDir === 'string') { try { rmSync(dlDir, { recursive: true, force: true }); } catch { /* locked */ } }
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} checks passed.`);
process.exit(failed ? 1 : 0);

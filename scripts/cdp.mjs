// Minimal headless-browser driver over the Chrome DevTools Protocol, used by
// the dev scripts and tests. No dependencies: it uses Node's built-in
// WebSocket (Node 22+) and spawns a locally installed Chrome or Edge.

import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CANDIDATES = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].filter(Boolean);

export function findBrowser() {
  return CANDIDATES.find((p) => existsSync(p)) || null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Launches a headless browser with a remote-debugging port. With
 * `extensionPath`, the unpacked extension is loaded through the CDP
 * `Extensions.loadUnpacked` command over a debugging pipe (Chrome 137+ no
 * longer honours --load-extension); the result then has `extensionId`.
 */
export async function launchBrowser({ extraArgs = [], headless = true, extensionPath = null } = {}) {
  const exe = findBrowser();
  if (!exe) throw new Error('No Chrome/Edge found. Set CHROME_PATH.');
  const userDataDir = mkdtempSync(join(tmpdir(), 'stelee-cdp-'));
  // CI Linux runners (Ubuntu 24.04+) block the user namespaces Chrome's
  // sandbox needs, so Chrome exits at once there. The test browser only
  // visits local fixtures, so in CI on Linux it runs without the sandbox.
  const ciLinux = process.platform === 'linux' && Boolean(process.env.CI || process.env.STELEE_NO_SANDBOX);
  const args = [
    ...(headless ? ['--headless=new'] : []),
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--window-size=1280,800',
    ...(ciLinux ? ['--no-sandbox', '--disable-dev-shm-usage'] : []),
    ...(extensionPath ? ['--remote-debugging-pipe', '--enable-unsafe-extension-debugging'] : []),
    ...extraArgs,
    'about:blank',
  ];
  // fd 3 = commands to the browser, fd 4 = replies (NUL-separated JSON).
  // stderr is kept (last few KB) so a failed start says why.
  const proc = spawn(exe, args, { stdio: extensionPath ? ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] : ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  proc.stderr.on('data', (chunk) => { stderr = (stderr + chunk.toString('utf8')).slice(-4000); });
  let exitCode = null;
  proc.on('exit', (code, signal) => { exitCode = code ?? signal; });
  const portFile = join(userDataDir, 'DevToolsActivePort');
  for (let i = 0; i < 300 && !existsSync(portFile) && exitCode === null; i++) await sleep(100);
  if (!existsSync(portFile)) {
    proc.kill();
    const why = stderr.trim().split('\n').slice(-15).join('\n');
    throw new Error(`Browser did not start (${exitCode === null ? 'timed out after 30 s' : `exited with ${exitCode}`}): ${exe}${why ? `\n--- browser output ---\n${why}` : ''}`);
  }
  let port = '';
  for (let i = 0; i < 20 && !port; i++) {
    port = readFileSync(portFile, 'utf8').split('\n')[0].trim();
    if (!port) await sleep(100);
  }
  let extensionId = null;
  if (extensionPath) {
    const [toBrowser, fromBrowser] = [proc.stdio[3], proc.stdio[4]];
    const reply = new Promise((resolve, reject) => {
      let buf = '';
      fromBrowser.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let i;
        while ((i = buf.indexOf('\0')) >= 0) {
          const msg = JSON.parse(buf.slice(0, i));
          buf = buf.slice(i + 1);
          if (msg.id === 1) (msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result));
        }
      });
    });
    toBrowser.write(`${JSON.stringify({ id: 1, method: 'Extensions.loadUnpacked', params: { path: extensionPath } })}\0`);
    try {
      ({ id: extensionId } = await reply);
    } catch (err) {
      proc.kill();
      throw new Error(`Could not load the extension: ${err.message}`);
    }
  }
  return {
    port,
    extensionId,
    async close() {
      proc.kill();
      await sleep(300);
      try { rmSync(userDataDir, { recursive: true, force: true }); } catch { /* locked on Windows sometimes */ }
    },
  };
}

export async function connectToPage(port) {
  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const page = list.find((t) => t.type === 'page');
  if (!page) throw new Error('No page target.');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let nextId = 1;
  const pending = new Map();
  const listeners = new Set();
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message)); else resolve(msg.result);
    } else if (msg.method) {
      for (const l of listeners) l(msg);
    }
  };
  return {
    send(method, params = {}) {
      const id = nextId++;
      ws.send(JSON.stringify({ id, method, params }));
      return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
    },
    on(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    close() { ws.close(); },
  };
}

export async function navigate(cdp, url) {
  await cdp.send('Page.enable');
  const loaded = new Promise((res) => {
    const off = cdp.on((m) => { if (m.method === 'Page.loadEventFired') { off(); res(); } });
  });
  await cdp.send('Page.navigate', { url });
  await loaded;
  await sleep(200);
}

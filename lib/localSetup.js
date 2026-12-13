// One-click local setup: find Ollama / LM Studio on this computer, list the
// models already there, and download a recommended one with progress.
// Only talks to localhost.

export const OLLAMA_URL = 'http://localhost:11434';
export const LMSTUDIO_URL = 'http://localhost:1234/v1';

// Small enough for ordinary laptops, and able to follow Stelee's tool format.
export const RECOMMENDED_MODELS = [
  { id: 'qwen3.5:9b', title: 'Balanced', size: '6.1 GB', ram: '16 GB RAM', blurb: 'Best all-rounder for agent tasks.', recommended: true },
  { id: 'llama3.2:3b', title: 'Light', size: '2.0 GB', ram: '8 GB RAM', blurb: 'Fast on older or smaller machines; fine for simple tasks.' },
  { id: 'qwen2.5vl:7b', title: 'Vision', size: '6.0 GB', ram: '16 GB RAM', blurb: 'Can also look at (redacted) screenshots.' },
];

async function getJson(fetchFn, url, ms = 2500) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    const res = await fetchFn(url, { signal: ctrl.signal });
    if (res.status === 403) return { forbidden: true };
    if (!res.ok) return { error: `HTTP ${res.status}` };
    return { data: await res.json() };
  } catch {
    return { down: true };
  } finally {
    clearTimeout(t);
  }
}

/**
 * -> { ollama: { state: 'ready'|'forbidden'|'missing', version?, models: [{name, size}] },
 *      lmstudio: { state: 'ready'|'missing', models: [id] } }
 */
export async function detectLocal(fetchFn = fetch) {
  const [ver, tags, lm] = await Promise.all([
    getJson(fetchFn, `${OLLAMA_URL}/api/version`),
    getJson(fetchFn, `${OLLAMA_URL}/api/tags`),
    getJson(fetchFn, `${LMSTUDIO_URL}/models`),
  ]);
  const ollama = { state: 'missing', models: [] };
  if (tags.forbidden || ver.forbidden) ollama.state = 'forbidden';
  else if (tags.data) {
    ollama.state = 'ready';
    ollama.version = ver.data && ver.data.version;
    ollama.models = (tags.data.models || []).map((m) => ({ name: m.name || m.model, size: m.size || 0 })).filter((m) => m.name);
  }
  const lmstudio = { state: 'missing', models: [] };
  if (lm.data && Array.isArray(lm.data.data)) {
    lmstudio.state = 'ready';
    lmstudio.models = lm.data.data.map((m) => m.id).filter((id) => id && !/embed/i.test(id));
  }
  return { ollama, lmstudio };
}

/** Folds one line of Ollama's /api/pull stream into a progress state. */
export function foldPullLine(state, line) {
  let msg;
  try { msg = JSON.parse(line); } catch { return state; }
  if (msg.error) return { ...state, error: String(msg.error) };
  const next = { ...state, status: msg.status || state.status, layers: { ...state.layers } };
  if (msg.digest && msg.total) next.layers[msg.digest] = { total: msg.total, completed: msg.completed || 0 };
  const layers = Object.values(next.layers);
  next.total = layers.reduce((a, l) => a + l.total, 0);
  next.completed = layers.reduce((a, l) => a + Math.min(l.completed, l.total), 0);
  if (msg.status === 'success') next.done = true;
  return next;
}

export function newPullState() {
  return { status: 'starting', layers: {}, total: 0, completed: 0, done: false, error: null };
}

/** Downloads a model through Ollama, calling onProgress(state) as it goes. */
export async function pullModel(model, { onProgress = () => {}, signal, fetchFn = fetch } = {}) {
  const res = await fetchFn(`${OLLAMA_URL}/api/pull`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model, stream: true }), signal,
  });
  if (res.status === 403) throw new Error('Ollama refused the request from the extension. See the steps above to allow it.');
  if (!res.ok || !res.body) throw new Error(`Ollama could not start the download (HTTP ${res.status}).`);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let state = newPullState();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      state = foldPullLine(state, line);
      if (state.error) throw new Error(state.error);
      onProgress(state);
    }
  }
  if (buf.trim()) state = foldPullLine(state, buf);
  if (state.error) throw new Error(state.error);
  if (!state.done) throw new Error('The download stopped before it finished.');
  onProgress(state);
  return state;
}

export function formatBytes(n) {
  if (!n) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  return `${(n / 1024 ** i).toFixed(i >= 3 ? 1 : 0)} ${units[i]}`;
}

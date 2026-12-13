// Small DOM + messaging helpers shared by the side-panel modules.

export const $ = (id) => document.getElementById(id);

export function setStatus(el, text, kind = '') {
  el.textContent = text || '';
  el.className = `status${kind ? ` ${kind}` : ''}`;
}

export function flash(el, text, kind = 'ok', ms = 1800) {
  setStatus(el, text, kind);
  setTimeout(() => { if (el.textContent === text) setStatus(el, ''); }, ms);
}

let windowIdPromise = null;
/** The window this side panel belongs to, so actions target its active tab. */
export function panelWindowId() {
  if (!windowIdPromise) windowIdPromise = chrome.windows.getCurrent().then((w) => w.id).catch(() => null);
  return windowIdPromise;
}

/** Sends a request to the service worker; throws on { ok: false }. */
export async function request(type, payload = {}) {
  const windowId = await panelWindowId();
  const res = await chrome.runtime.sendMessage({ type, windowId, ...payload });
  if (!res) throw new Error('The extension background did not respond. Try reloading the extension.');
  if (res.ok === false) throw new Error(res.error || 'Request failed.');
  return res;
}

export function download(filename, text, mime = 'text/plain') {
  const url = URL.createObjectURL(new Blob([text], { type: mime }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'className') node.className = v;
    else if (k === 'text') node.textContent = v;
    else node.setAttribute(k, v);
  }
  for (const c of children) if (c != null) node.append(c);
  return node;
}

export function formatTokens(n) {
  return n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k` : String(n || 0);
}

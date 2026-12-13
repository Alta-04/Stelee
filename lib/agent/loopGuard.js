// Stuck-agent detector, adapted from Web-Use's LoopGuard
// (https://github.com/Jeomon/Web-Use, Copyright (c) 2025 CursorTouch, MIT
// License; see THIRD_PARTY_NOTICES.md). Watches for:
//   - the same tool+arguments repeated in a recent window
//   - the page (url + content fingerprint) not changing for several steps
//   - returning to a page state already seen (A -> B -> A cycles)
//   - retrying the exact action that just failed
// and produces escalating warnings that are fed back into the next prompt.

export function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16);
}

function stableStringify(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(typeof v === 'string' ? v.trim().toLowerCase() : v);
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(v[k])}`).join(',')}}`;
}

const REPEAT_NUDGES = [
  [8, (n) => `You repeated the same action ${n} times. Stop and use a completely different strategy.`],
  [5, (n) => `You repeated the same action ${n} times. If you are stuck, try a different approach.`],
  [3, (n) => `You repeated the same action ${n} times. Make sure it is actually making progress.`],
];
const WINDOW = 15;

export class LoopGuard {
  constructor() { this.reset(); }

  reset() {
    this.actions = [];
    this.lastPage = null;
    this.stagnant = 0;
    this.visits = new Map();
    this.cycleWarning = '';
    this.lastKey = null;
    this.lastFailed = false;
    this.retryWarning = '';
  }

  recordAction(tool, input, ok) {
    if (tool === 'done' || tool === 'wait') return;
    const key = fnv1a(`${tool}:${stableStringify(input || {})}`);
    this.actions.push(key);
    if (this.actions.length > WINDOW) this.actions.shift();
    this.retryWarning = !ok && this.lastKey === key && this.lastFailed
      ? `You retried "${tool}" with the same arguments after it failed. It will fail again: change the arguments or use another tool.`
      : '';
    this.lastKey = key;
    this.lastFailed = !ok;
  }

  recordPage(url, content) {
    const page = `${url}|${fnv1a(content || '')}`;
    this.stagnant = this.lastPage === page ? this.stagnant + 1 : 0;
    this.lastPage = page;
    const n = (this.visits.get(page) || 0) + 1;
    this.visits.set(page, n);
    this.cycleWarning = n === 2
      ? 'You are back on a page state you already visited; you may be going in circles.'
      : n >= 3 ? `You have returned to this exact page state ${n} times. You are looping: reconsider the whole approach.` : '';
  }

  check() {
    const warnings = [];
    if (this.actions.length) {
      const counts = new Map();
      for (const k of this.actions) counts.set(k, (counts.get(k) || 0) + 1);
      const top = Math.max(...counts.values());
      const nudge = REPEAT_NUDGES.find(([t]) => top >= t);
      if (nudge) warnings.push(nudge[1](top));
    }
    if (this.stagnant >= 3) warnings.push(`The page has not changed for ${this.stagnant} steps; your actions may have no effect.`);
    if (this.cycleWarning) warnings.push(this.cycleWarning);
    if (this.retryWarning) warnings.push(this.retryWarning);
    return warnings;
  }
}

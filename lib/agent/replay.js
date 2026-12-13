// Replays a recorded run ("macro") without a model.
//
// Each recorded step remembers the element it acted on by name/role/tag/href,
// not by its [#N] index (indexes differ between visits). On replay the
// element is found again in the fresh capture; if it can't be found the
// replay stops and says which step broke.
//
// Same injected interfaces as AgentRunner: browser.capture/execute, emit,
// confirm, signal.

import { getTool } from './tools.js';
import { AbortedError, riskOf } from './runner.js';

const RETRY_WAIT_MS = 1500;

function norm(s) {
  return String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();
}

/** -> [#N] of the best match for a recorded target, or null */
export function findTarget(target, elements) {
  if (!target || !elements) return null;
  const name = norm(target.name);
  let best = null;
  let bestScore = 0;
  for (const [id, el] of elements) {
    let score = 0;
    const elName = norm(el.name);
    if (name && elName === name) score += 10;
    else if (name && name.length >= 3 && (elName.includes(name) || name.includes(elName)) && elName.length >= 3) score += 4;
    else if (name) continue; // a named target must match by name
    if (target.role && el.role === target.role) score += 2;
    if (target.tag && el.tag === target.tag) score += 2;
    if (target.href && el.href && el.href.split('#')[0] === target.href.split('#')[0]) score += 5;
    if (score > bestScore) { best = id; bestScore = score; }
  }
  return bestScore >= 4 ? best : null;
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(new AbortedError());
    const t = setTimeout(resolve, ms);
    if (signal) signal.addEventListener('abort', () => { clearTimeout(t); reject(new AbortedError()); }, { once: true });
  });
}

export class ReplayRunner {
  constructor({ steps, settings = {}, browser, emit = () => {}, confirm = async () => true, signal, wait = sleep }) {
    this.steps = steps || [];
    this.settings = settings;
    this.browser = browser;
    this.emit = emit;
    this.confirm = confirm;
    this.signal = signal;
    this.wait = wait;
  }

  checkAbort() {
    if (this.signal && this.signal.aborted) throw new AbortedError();
  }

  async run() {
    const total = this.steps.length;
    try {
      for (let i = 0; i < total; i++) {
        this.checkAbort();
        const rec = this.steps[i];
        const tool = getTool(rec.name);
        if (!tool || !tool.toAction) continue;
        if (tool.gatedBy && !this.settings[tool.gatedBy]) {
          return this.finish('failed', `Step ${i + 1} uses ${rec.name}, which is turned off in your settings, so the replay stopped.`);
        }
        this.emit({ type: 'step', step: i + 1, maxSteps: total });
        const input = { ...rec.input };

        let cap = await this.browser.capture();
        this.checkAbort();
        this.emit({ type: 'capture', url: cap.url, stats: cap.stats, redactions: cap.redactions || [] });
        if ('index' in tool.params && rec.target) {
          let id = findTarget(rec.target, cap.elements);
          if (id == null) {
            await this.wait(RETRY_WAIT_MS, this.signal); // the page may still be rendering
            cap = await this.browser.capture();
            id = findTarget(rec.target, cap.elements);
          }
          if (id == null) {
            return this.finish('failed', `Step ${i + 1}: could not find "${rec.target.name || rec.target.tag}" on the page. The site may have changed; run the task with the agent instead.`);
          }
          input.index = id;
        }
        this.emit({ type: 'decision', step: i + 1, thought: 'Replaying a recorded step.', action: { name: rec.name, input } });

        const risk = riskOf({ name: rec.name, input }, cap.elements, {});
        if (this.settings.approveEach || (risk && this.settings.confirmRisky !== false)) {
          const ok = await this.confirm({ step: i + 1, action: { name: rec.name, input }, reason: risk || 'approve every action is on' });
          this.checkAbort();
          if (!ok) return this.finish('stopped', `You declined step ${i + 1}, so the replay stopped.`);
        }

        const result = await this.browser.execute(tool.toAction(input));
        this.checkAbort();
        this.emit({ type: 'observation', ok: result.ok, text: result.ok ? result.note || 'Done.' : result.error, detail: result.text || '' });
        if (!result.ok) return this.finish('failed', `Step ${i + 1} (${rec.name}) failed: ${result.error}`);
      }
      return this.finish('done', `Replayed ${total} step(s).`);
    } catch (err) {
      if (err instanceof AbortedError) return this.finish('stopped', 'Stopped.');
      return this.finish('error', err.message || String(err));
    }
  }

  finish(status, message) {
    const out = { status, message, usage: { input: 0, output: 0, cached: 0, calls: 0 } };
    this.emit({ type: 'final', ...out });
    return out;
  }
}

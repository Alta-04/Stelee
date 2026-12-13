// The agent loop with a fake browser and a scripted model.

import test from 'node:test';
import assert from 'node:assert/strict';
import { AgentRunner } from '../lib/agent/runner.js';

const SETTINGS = { maxSteps: 10, confirmRisky: true, approveEach: false, vision: false, allowScript: false };
const CONFIG = { type: 'anthropic', model: 'm', apiKey: 'k' }; // native tools

function fakeBrowser(pages) {
  let i = 0;
  const executed = [];
  return {
    executed,
    async capture() {
      const p = pages[Math.min(i, pages.length - 1)];
      return { tree: p.tree, url: p.url, stats: { interactive: p.elements.size }, elements: p.elements, redactions: [] };
    },
    async execute(action) {
      executed.push(action);
      i++;
      if (action.action === 'scrape') return { ok: true, note: 'Read page.', text: 'THE ARTICLE BODY' };
      return { ok: true, note: `did ${action.action}` };
    },
    async screenshot() { throw new Error('no'); },
  };
}

function scriptedModel(calls) {
  const prompts = [];
  let n = 0;
  const fn = async (params) => {
    prompts.push(params);
    const next = calls[n++];
    if (next instanceof Error) throw next;
    return { toolCall: next, text: '', usage: { input: 10, output: 2, cached: 0 } };
  };
  fn.prompts = prompts;
  return fn;
}

const page = (url, entries = []) => ({ url, tree: `tree of ${url}`, elements: new Map(entries) });

test('read_page text reaches the next prompt (regression: scrape output was dropped)', async () => {
  const browser = fakeBrowser([page('a', [[1, { name: 'x' }]]), page('a', [[1, { name: 'x' }]])]);
  const model = scriptedModel([
    { name: 'read_page', input: { thought: 'read it' } },
    { name: 'done', input: { message: 'summary', success: true } },
  ]);
  const res = await new AgentRunner({ goal: 'summarise', settings: SETTINGS, config: CONFIG, browser, chatFn: model }).run();
  assert.equal(res.status, 'done');
  assert.match(model.prompts[1].user, /THE ARTICLE BODY/);
  assert.equal(res.usage.calls, 2);
});

test('invalid index is reported back, not executed', async () => {
  const browser = fakeBrowser([page('a', [[1, { name: 'x' }]])]);
  const model = scriptedModel([
    { name: 'click', input: { index: 42 } },
    { name: 'click', input: { index: 1 } },
    { name: 'done', input: { message: 'ok' } },
  ]);
  const events = [];
  await new AgentRunner({ goal: 'g', settings: SETTINGS, config: CONFIG, browser, chatFn: model, emit: (e) => events.push(e) }).run();
  assert.deepEqual(browser.executed.map((a) => a.id), [1]);
  assert.match(model.prompts[1].user, /no element \[#42\]/);
});

test('risky clicks need confirmation; declining skips the action', async () => {
  const browser = fakeBrowser([page('shop', [[1, { name: 'Place order', tag: 'button', buttonType: 'submit' }]])]);
  const model = scriptedModel([
    { name: 'click', input: { index: 1 } },
    { name: 'done', input: { message: 'gave up', success: false } },
  ]);
  const asked = [];
  const res = await new AgentRunner({
    goal: 'buy', settings: SETTINGS, config: CONFIG, browser, chatFn: model,
    confirm: async (req) => { asked.push(req); return false; },
  }).run();
  assert.equal(asked.length, 1);
  assert.match(asked[0].reason, /submit/);
  assert.equal(browser.executed.length, 0);
  assert.equal(res.status, 'failed');
  assert.match(model.prompts[1].user, /declined/);
});

test('done on the very first step is rejected once', async () => {
  const browser = fakeBrowser([page('a', [[1, { name: 'x' }]])]);
  const model = scriptedModel([
    { name: 'done', input: { message: 'easy' } },
    { name: 'done', input: { message: 'really done' } },
  ]);
  const res = await new AgentRunner({ goal: 'g', settings: SETTINGS, config: CONFIG, browser, chatFn: model }).run();
  assert.equal(res.status, 'done');
  assert.equal(res.message, 'really done');
});

test('falls back to JSON mode when tools are unsupported', async () => {
  const browser = fakeBrowser([page('a', [[1, { name: 'x' }]]), page('b', [])]);
  const err = Object.assign(new Error('400 tools not supported'), { toolsUnsupported: true });
  let n = 0;
  const chatFn = async (params) => {
    n++;
    if (n === 1) throw err;
    assert.equal(params.tools, undefined);
    return { text: n === 2 ? '{"action":{"name":"click","input":{"index":1}}}' : '{"action":{"name":"done","input":{"message":"ok"}}}', usage: {} };
  };
  const res = await new AgentRunner({ goal: 'g', settings: SETTINGS, config: { type: 'lmstudio', model: 'm' }, browser, chatFn }).run();
  assert.equal(res.status, 'done');
  assert.equal(browser.executed.length, 1);
});

test('stopping aborts promptly', async () => {
  const controller = new AbortController();
  const browser = fakeBrowser([page('a', [[1, { name: 'x' }]])]);
  const chatFn = async () => { controller.abort(); return { toolCall: { name: 'click', input: { index: 1 } }, usage: {} }; };
  const res = await new AgentRunner({ goal: 'g', settings: SETTINGS, config: CONFIG, browser, chatFn, signal: controller.signal }).run();
  assert.equal(res.status, 'stopped');
  assert.equal(browser.executed.length, 0);
});

test('step limit', async () => {
  const browser = fakeBrowser([page('a', [[1, { name: 'x' }]])]);
  const chatFn = async () => ({ toolCall: { name: 'wait', input: { seconds: 1 } }, usage: {} });
  const res = await new AgentRunner({ goal: 'g', settings: { ...SETTINGS, maxSteps: 3 }, config: CONFIG, browser, chatFn }).run();
  assert.equal(res.status, 'max_steps');
  assert.equal(browser.executed.length, 3);
});

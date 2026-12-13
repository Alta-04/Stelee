// Site rules, token limit, schedules, read-aloud navigation, local setup
// and the Teach-mode recording format.

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import '../lib/rules.js';
import { hostMatches, normalizePattern, parsePatterns, sanitizeRules, siteDecision } from '../lib/siteRules.js';
import { describeSchedule, dueMacros, nextRunAt, sanitizeSchedule } from '../lib/schedule.js';
import { filterItems, jump, outlineSummary, speechFor } from '../lib/readAloud.js';
import { detectLocal, foldPullLine, formatBytes, newPullState, pullModel } from '../lib/localSetup.js';
import { AgentRunner } from '../lib/agent/runner.js';
import { ReplayRunner } from '../lib/agent/replay.js';

function area() {
  let data = {};
  return {
    async get(keys) {
      if (keys == null) return { ...data };
      const out = {};
      for (const k of Array.isArray(keys) ? keys : [keys]) if (k in data) out[k] = structuredClone(data[k]);
      return out;
    },
    async set(obj) { data = { ...data, ...structuredClone(obj) }; },
    async remove(keys) { for (const k of Array.isArray(keys) ? keys : [keys]) delete data[k]; },
    async clear() { data = {}; },
  };
}
globalThis.chrome = { storage: { local: area(), session: area() }, alarms: { clear: async () => true } };
const st = await import('../lib/storage.js');
const { exportData, importData } = await import('../lib/backup.js');

beforeEach(async () => { await chrome.storage.local.clear(); });

// ----- site rules -----

test('site patterns normalise URLs and reject junk', () => {
  assert.equal(normalizePattern('https://www.Bank.com/login?x=1'), 'bank.com');
  assert.equal(normalizePattern('*.Example.org'), '*.example.org');
  assert.equal(normalizePattern('shop.example.com:8443'), 'shop.example.com');
  assert.equal(normalizePattern('localhost'), 'localhost');
  for (const bad of ['', '   ', '# comment', 'not a site', 'nodot', '..com', 'a..b.com']) assert.equal(normalizePattern(bad), null, bad);
  assert.deepEqual(parsePatterns('bank.com\nBANK.com, *.corp.test\n\njunk site'), ['bank.com', '*.corp.test']);
  // International names match the punycode hostnames that URLs carry.
  assert.equal(normalizePattern('münchen.de'), 'xn--mnchen-3ya.de');
  assert.equal(siteDecision({ blocked: ['münchen.de'] }, 'https://www.münchen.de/').ok, false);
});

test('a domain covers its subdomains; *.domain covers only subdomains', () => {
  assert.ok(hostMatches('bank.com', 'bank.com'));
  assert.ok(hostMatches('bank.com', 'login.bank.com'));
  assert.ok(!hostMatches('bank.com', 'notbank.com'));
  assert.ok(!hostMatches('bank.com', 'bank.com.evil.test'));
  assert.ok(hostMatches('*.bank.com', 'login.bank.com'));
  assert.ok(!hostMatches('*.bank.com', 'bank.com'));
});

test('site decision: blocked wins, allowlist mode, non-web pages untouched', () => {
  const rules = { mode: 'all', blocked: ['bank.com'], allowed: [] };
  assert.equal(siteDecision(rules, 'https://login.bank.com/x').ok, false);
  assert.match(siteDecision(rules, 'https://login.bank.com/x').reason, /blocked/);
  assert.equal(siteDecision(rules, 'https://example.com').ok, true);
  const allow = { mode: 'allowlist', blocked: ['admin.github.com'], allowed: ['github.com'] };
  assert.equal(siteDecision(allow, 'https://github.com/a').ok, true);
  assert.equal(siteDecision(allow, 'https://admin.github.com/').ok, false);
  assert.match(siteDecision(allow, 'https://example.com').reason, /not on your allowed/);
  assert.equal(siteDecision(allow, 'about:blank').ok, true);
  assert.equal(siteDecision(allow, 'chrome://newtab').ok, true);
  assert.deepEqual(sanitizeRules({ mode: 'weird', blocked: ['x.com', 42, 'bad site'] }), { mode: 'all', blocked: ['x.com'], allowed: [] });
});

test('site rules are stored sanitised and only ever tightened by a backup import', async () => {
  await st.saveSiteRules({ mode: 'all', blocked: ['https://www.bank.com/', 'junk'], allowed: [] });
  assert.deepEqual(await st.getSiteRules(), { mode: 'all', blocked: ['bank.com'], allowed: [] });
  const backup = await exportData();
  assert.deepEqual(backup.data.siteRules.blocked, ['bank.com']);
  backup.data.siteRules = { mode: 'all', blocked: ['casino.test'], allowed: [] };
  const r = await importData(backup);
  assert.equal(r.sites, 1);
  assert.deepEqual((await st.getSiteRules()).blocked, ['bank.com', 'casino.test']); // merged, nothing removed
});

// ----- token limit -----

function scripted(calls, usage = { input: 600, output: 100, cached: 0 }) {
  let n = 0;
  return async () => ({ toolCall: calls[n++] || calls[calls.length - 1], text: '', usage });
}
const page = { url: 'https://a.test/', tree: 'button "Next" [#1]', elements: new Map([[1, { name: 'Next', tag: 'button', role: 'button' }]]) };
const browser = () => ({
  async capture() { return { ...page, stats: {}, redactions: [], tabs: [] }; },
  async execute() { return { ok: true, note: 'ok' }; },
  async screenshot() { throw new Error('no'); },
});

test('token limit: the run stops once input + output reach the limit', async () => {
  const events = [];
  const runner = new AgentRunner({
    goal: 'scroll forever', settings: { maxSteps: 20, vision: 'off', tokenBudget: 1500 }, config: { type: 'anthropic', model: 'm', apiKey: 'k' },
    browser: browser(), emit: (e) => events.push(e),
    chatFn: scripted([{ name: 'scroll', input: { direction: 'down' } }]),
  });
  const res = await runner.run();
  assert.equal(res.status, 'budget');
  assert.equal(res.usage.calls, 3); // 700, 1400, 2100 -> stop before step 4
  assert.match(res.message, /2,100 of 1,500 tokens/);
  assert.equal(events.filter((e) => e.type === 'step').length, 3);
});

test('token limit 0 means no limit', async () => {
  const runner = new AgentRunner({
    goal: 'g', settings: { maxSteps: 3, vision: 'off', tokenBudget: 0 }, config: { type: 'anthropic', model: 'm', apiKey: 'k' },
    browser: browser(), chatFn: scripted([{ name: 'scroll', input: { direction: 'down' } }], { input: 1e6, output: 1e6 }),
  });
  assert.equal((await runner.run()).status, 'max_steps');
});

test('token limit setting survives import clamped', async () => {
  await importData({ format: 'stelee-backup', version: 1, data: { agentSettings: { tokenBudget: -5 } } });
  assert.equal((await st.getAgentSettings()).tokenBudget, 0);
  await importData({ format: 'stelee-backup', version: 1, data: { agentSettings: { tokenBudget: 50000.4 } } });
  assert.equal((await st.getAgentSettings()).tokenBudget, 50000);
});

// ----- schedules -----

test('schedules validate and compute the next run', () => {
  assert.equal(sanitizeSchedule(null), null);
  assert.equal(sanitizeSchedule({ kind: 'every', minutes: 1 }).minutes, 15); // floor
  assert.equal(sanitizeSchedule({ kind: 'daily', at: '25:00' }), null);
  assert.deepEqual(sanitizeSchedule({ kind: 'daily', at: '7:05' }), { kind: 'daily', at: '07:05' });
  const from = new Date(2026, 5, 1, 10, 0, 0).getTime();
  assert.equal(nextRunAt({ kind: 'every', minutes: 60 }, from), from + 3600000);
  assert.equal(new Date(nextRunAt({ kind: 'daily', at: '09:00' }, from)).getDate(), 2); // already past today
  const later = new Date(nextRunAt({ kind: 'daily', at: '18:30' }, from));
  assert.deepEqual([later.getDate(), later.getHours(), later.getMinutes()], [1, 18, 30]);
  assert.equal(describeSchedule({ kind: 'every', minutes: 180 }), 'Every 3 hours');
  assert.equal(describeSchedule({ kind: 'daily', at: '09:00' }), 'Every day at 09:00');
});

test('only scheduled recordings that are due run', () => {
  const now = 1_000_000;
  const macros = [
    { id: 'a', schedule: { kind: 'every', minutes: 60, nextRunAt: now - 1 } },
    { id: 'b', schedule: { kind: 'every', minutes: 60, nextRunAt: now + 1 } },
    { id: 'c' },
    { id: 'd', schedule: { kind: 'bogus', nextRunAt: 0 } },
  ];
  assert.deepEqual(dueMacros(macros, now).map((m) => m.id), ['a']);
});

test('updateMacro changes one recording; imported recordings never bring a schedule', async () => {
  const m = await st.saveMacro({ name: 'r', steps: [{ name: 'goto', input: { url: 'https://a.test/' } }] });
  await st.updateMacro(m.id, { schedule: { kind: 'every', minutes: 60, nextRunAt: 1 } });
  assert.equal((await st.getMacros())[0].schedule.minutes, 60);
  assert.equal(await st.updateMacro('missing', {}), null);
  const backup = await exportData();
  await chrome.storage.local.clear();
  await importData(backup);
  const [imported] = await st.getMacros();
  assert.equal(imported.name, 'r');
  assert.equal(imported.schedule, undefined);
});

// ----- Teach mode recordings replay -----

test('a taught recording (targets by name/role) replays with the replay runner', async () => {
  const steps = [
    { name: 'goto', input: { url: 'https://shop.test/' } },
    { name: 'type', input: { index: 0, text: 'blue mug', clear: true, submit: true }, target: { name: 'Search', role: 'searchbox', tag: 'input', href: '' } },
    { name: 'click', input: { index: 0 }, target: { name: 'Blue mug', role: 'link', tag: 'a', href: 'https://shop.test/p/1' } },
  ];
  const elements = new Map([
    [3, { name: 'Search', role: 'searchbox', tag: 'input' }],
    [7, { name: 'Blue mug', role: 'link', tag: 'a', href: 'https://shop.test/p/1' }],
  ]);
  const executed = [];
  const runner = new ReplayRunner({
    steps, settings: { confirmRisky: true },
    browser: { async capture() { return { url: 'https://shop.test/', tree: '', stats: {}, elements }; }, async execute(a) { executed.push(a); return { ok: true }; } },
    wait: async () => {},
  });
  const res = await runner.run();
  assert.equal(res.status, 'done');
  assert.deepEqual(executed.map((a) => a.id ?? a.url), ['https://shop.test/', 3, 7]);
});

// ----- read aloud -----

const OUTLINE = {
  title: 'Shop',
  items: [
    { i: 0, kind: 'landmark', role: 'navigation', text: '' },
    { i: 1, kind: 'link', text: 'Home' },
    { i: 2, kind: 'heading', level: 1, text: 'Mugs' },
    { i: 3, kind: 'text', text: 'Hand made.' },
    { i: 4, kind: 'field', role: 'edit text', text: 'Search', state: 'empty' },
    { i: 5, kind: 'heading', level: 2, text: 'Blue' },
    { i: 6, kind: 'button', text: 'Add to cart' },
  ],
};

test('read aloud: speech, filters and jumps', () => {
  assert.equal(speechFor(OUTLINE.items[2]), 'Heading level 1. Mugs');
  assert.equal(speechFor(OUTLINE.items[4]), 'Search, edit text, empty');
  assert.equal(speechFor(OUTLINE.items[0]), 'navigation landmark');
  assert.deepEqual(filterItems(OUTLINE.items, 'headings').map((x) => x.text), ['Mugs', 'Blue']);
  assert.equal(filterItems(OUTLINE.items, 'nope').length, 7);
  assert.equal(jump(OUTLINE.items, 2, 'heading', 1), 5);
  assert.equal(jump(OUTLINE.items, 5, 'heading', -1), 2);
  assert.equal(jump(OUTLINE.items, 5, 'heading', 1), -1);
  assert.equal(jump(OUTLINE.items, -1, 'button', 1), 6);
  assert.equal(outlineSummary(OUTLINE), 'Shop. 2 headings, 1 link, 1 field.');
});

// ----- local setup -----

function fakeFetch(routes) {
  return async (url) => {
    const r = routes[url];
    if (!r) throw new TypeError('connection refused');
    return { ok: r.status === 200, status: r.status, json: async () => r.body };
  };
}

test('local setup: finds Ollama and LM Studio, or explains a 403', async () => {
  const found = await detectLocal(fakeFetch({
    'http://localhost:11434/api/version': { status: 200, body: { version: '0.9.0' } },
    'http://localhost:11434/api/tags': { status: 200, body: { models: [{ name: 'qwen3:8b', size: 5e9 }] } },
    'http://localhost:1234/v1/models': { status: 200, body: { data: [{ id: 'gemma' }, { id: 'nomic-embed-text' }] } },
  }));
  assert.equal(found.ollama.state, 'ready');
  assert.equal(found.ollama.version, '0.9.0');
  assert.deepEqual(found.ollama.models.map((m) => m.name), ['qwen3:8b']);
  assert.deepEqual(found.lmstudio.models, ['gemma']);

  const none = await detectLocal(fakeFetch({}));
  assert.equal(none.ollama.state, 'missing');
  assert.equal(none.lmstudio.state, 'missing');

  const blocked = await detectLocal(fakeFetch({ 'http://localhost:11434/api/tags': { status: 403 }, 'http://localhost:11434/api/version': { status: 403 } }));
  assert.equal(blocked.ollama.state, 'forbidden');
});

test('local setup: pull progress adds up layers and surfaces errors', async () => {
  let s = newPullState();
  for (const line of [
    '{"status":"pulling manifest"}',
    '{"status":"pulling a","digest":"a","total":100,"completed":50}',
    '{"status":"pulling b","digest":"b","total":300,"completed":0}',
    '{"status":"pulling a","digest":"a","total":100,"completed":100}',
    'not json',
    '{"status":"success"}',
  ]) s = foldPullLine(s, line);
  assert.equal(s.total, 400);
  assert.equal(s.completed, 100);
  assert.ok(s.done);
  assert.equal(foldPullLine(newPullState(), '{"error":"model not found"}').error, 'model not found');
  assert.equal(formatBytes(5.2 * 1024 ** 3), '5.2 GB');

  const chunks = ['{"status":"pulling x","digest":"x","total":10,"completed":10}\n{"sta', 'tus":"success"}\n'].map((t) => new TextEncoder().encode(t));
  const fetchFn = async () => ({ ok: true, status: 200, body: { getReader: () => ({ read: async () => (chunks.length ? { value: chunks.shift(), done: false } : { done: true }) }) } });
  const seen = [];
  const final = await pullModel('x', { fetchFn, onProgress: (p) => seen.push(p.completed) });
  assert.ok(final.done);
  assert.ok(seen.includes(10));
  const failing = async () => ({ ok: true, status: 200, body: { getReader: () => { const c = [new TextEncoder().encode('{"error":"no space left"}\n')]; return { read: async () => (c.length ? { value: c.shift(), done: false } : { done: true }) }; } } });
  await assert.rejects(pullModel('x', { fetchFn: failing }), /no space left/);
});

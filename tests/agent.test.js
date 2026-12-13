import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalToolName, extractJsonObject, normalizeUrl, parseStep, stepFromToolCall, validateStep } from '../lib/agent/parse.js';
import { parseTimeToSeconds, stepSchema, toolSchemas } from '../lib/agent/tools.js';
import { LoopGuard } from '../lib/agent/loopGuard.js';
import { buildStepMessage, buildSystemPrompt } from '../lib/agent/prompt.js';
import { riskOf } from '../lib/agent/runner.js';

test('parseStep accepts the shapes models actually produce', () => {
  const canonical = parseStep('{"evaluate":"Success","memory":"m","thought":"t","action":{"name":"click","input":{"index":3}}}');
  assert.deepEqual([canonical.name, canonical.input, canonical.memory], ['click', { index: 3 }, 'm']);
  assert.deepEqual(parseStep('```json\n{"action":"Click Tool","index":4}\n```').input, { index: 4 });
  assert.equal(parseStep('Sure! {"tool":"navigate","url":"x.com"} hope that helps').name, 'goto');
  assert.equal(parseStep('{"name":"Open Link Tool","input":{"index":1}}').name, 'open_link');
  assert.equal(parseStep('{"action":{"name":"Scrape Tool","input":{}}}').name, 'read_page');
  assert.throws(() => parseStep('no json here'), /did not return JSON/);
  assert.throws(() => parseStep('{"foo": 1}'), /no recognisable action/);
});

test('extractJsonObject respects strings with braces', () => {
  assert.equal(extractJsonObject('x {"a":"}{","b":{"c":1}} y'), '{"a":"}{","b":{"c":1}}');
});

test('stepFromToolCall splits commentary from arguments', () => {
  const s = stepFromToolCall({ name: 'type', input: { thought: 'search', index: 2, text: 'hi', submit: true } });
  assert.equal(s.thought, 'search');
  assert.deepEqual(s.input, { index: 2, text: 'hi', submit: true });
});

test('canonical tool names', () => {
  assert.equal(canonicalToolName('GoTo Tool'), 'goto');
  assert.equal(canonicalToolName('Key Tool'), 'press_key');
  assert.equal(canonicalToolName('Done Tool'), 'done');
  assert.equal(canonicalToolName('Back Tool'), 'go_back');
});

test('validateStep', () => {
  const ids = new Set([1, 2]);
  assert.equal(validateStep({ name: 'click', input: { index: '#2' } }, {}, ids), null);
  assert.match(validateStep({ name: 'click', input: { index: 9 } }, {}, ids), /no element \[#9\]/);
  assert.match(validateStep({ name: 'click', input: {} }, {}, ids), /needs "index"/);
  assert.match(validateStep({ name: 'run_script', input: { code: '1' } }, { allowScript: false }, ids), /disabled/);
  assert.equal(validateStep({ name: 'run_script', input: { code: '1' } }, { allowScript: true }, ids), null);
  assert.match(validateStep({ name: 'goto', input: { url: 'javascript:alert(1)' } }, {}, ids), /only accepts http/);
  const s = { name: 'goto', input: { url: 'youtube.com' } };
  assert.equal(validateStep(s, {}, ids), null);
  assert.equal(s.input.url, 'https://youtube.com/');
});

test('normalizeUrl', () => {
  assert.equal(normalizeUrl('example.com/a?b=1'), 'https://example.com/a?b=1');
  assert.equal(normalizeUrl('file:///etc/passwd'), null);
  assert.equal(normalizeUrl('data:text/html,hi'), null);
});

test('parseTimeToSeconds', () => {
  assert.equal(parseTimeToSeconds('1:11'), 71);
  assert.equal(parseTimeToSeconds('1:02:03'), 3723);
  assert.equal(parseTimeToSeconds('1m11s'), 71);
  assert.equal(parseTimeToSeconds('90'), 90);
  assert.equal(parseTimeToSeconds(12), 12);
});

test('tool schemas respect settings', () => {
  assert.ok(!toolSchemas({ allowScript: false }).some((t) => t.name === 'run_script'));
  assert.ok(toolSchemas({ allowScript: true }).some((t) => t.name === 'run_script'));
  for (const t of toolSchemas({})) {
    assert.match(t.name, /^[a-z_]+$/); // valid for every provider's tool-name rules
    assert.equal(t.parameters.type, 'object');
  }
  assert.ok(stepSchema({}).properties.action.properties.name.enum.includes('done'));
});

test('LoopGuard warns on repeats, stagnation and cycles', () => {
  const g = new LoopGuard();
  for (let i = 0; i < 3; i++) g.recordAction('click', { index: 1 }, true);
  assert.ok(g.check().some((w) => /repeated the same action 3/.test(w)));
  g.recordAction('click', { index: 2 }, false);
  g.recordAction('click', { index: 2 }, false);
  assert.ok(g.check().some((w) => /retried "click"/.test(w)));
  const h = new LoopGuard();
  h.recordPage('a', 'x'); h.recordPage('b', 'y'); h.recordPage('a', 'x');
  assert.ok(h.check().some((w) => /already visited/.test(w)));
  const s = new LoopGuard();
  for (let i = 0; i < 4; i++) s.recordPage('a', 'same');
  assert.ok(s.check().some((w) => /not changed for 3 steps/.test(w)));
});

test('system prompt is static per run; tree goes last in the user message', () => {
  const a = buildSystemPrompt({ nativeTools: true, settings: {}, vision: false });
  const b = buildSystemPrompt({ nativeTools: true, settings: {}, vision: false });
  assert.equal(a, b);
  assert.doesNotMatch(a, /Goal:/);
  const json = buildSystemPrompt({ nativeTools: false, settings: {}, vision: false });
  assert.match(json, /Reply with ONE JSON object/);
  const msg = buildStepMessage({ goal: 'G', step: 2, maxSteps: 5, url: 'u', memory: '', history: [], tree: 'TREE', stats: { interactive: 3, offscreenBelow: 4 }, nativeTools: true });
  assert.ok(msg.indexOf('TREE') > msg.indexOf('Goal: G'));
  assert.match(msg, /4 more below/);
});

test('riskOf flags submit-like actions and scripts', () => {
  const els = new Map([
    [1, { name: 'Place order', tag: 'button', buttonType: 'submit' }],
    [2, { name: 'Next page', tag: 'a' }],
    [3, { name: 'Search', tag: 'input', inputType: 'search' }],
    [4, { name: 'Comment', tag: 'textarea' }],
    [5, { name: 'Delete account', tag: 'div' }],
  ]);
  assert.ok(riskOf({ name: 'click', input: { index: 1 } }, els));
  assert.equal(riskOf({ name: 'click', input: { index: 2 } }, els), null);
  assert.ok(riskOf({ name: 'click', input: { index: 5 } }, els));
  assert.equal(riskOf({ name: 'type', input: { index: 3, submit: true } }, els), null);
  assert.ok(riskOf({ name: 'type', input: { index: 4, submit: true } }, els));
  assert.ok(riskOf({ name: 'run_script', input: { code: '1' } }, els));
});

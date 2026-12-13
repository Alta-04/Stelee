// Uses a real DOMSnapshot + AX tree captured from Chrome/Edge
// (scripts/capture-fixture.mjs on tests/fixtures/page.html).

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildSemanticTree, renderTree, PRESETS } from '../lib/semanticTree.js';
import { redactNodes } from '../lib/redaction.js';

const fx = JSON.parse(readFileSync(new URL('./fixtures/page.snapshot.json', import.meta.url), 'utf8'));
const viewport = { vw: fx.viewport.vw, vh: fx.viewport.vh, scrollX: fx.viewport.sx, scrollY: fx.viewport.sy };

function build(preset, extra = {}) {
  const opts = { ...PRESETS[preset], ...extra };
  const res = buildSemanticTree(fx.snapshot, fx.ax, viewport, opts);
  const findings = redactNodes(res.root);
  return { ...res, findings, text: renderTree(res.root, opts) };
}

test('compact tree: interactive elements, states, iframe and shadow DOM', () => {
  const { text, interactive, stats } = build('compact');
  assert.match(text, /input#agree \[checkbox\].*"I agree" \[checked\]/);
  assert.match(text, /select#country .*value="Canada"/);
  assert.match(text, /"Shadow button"/);
  assert.match(text, /"Inner button"/);
  assert.equal(stats.frames, 2);
  assert.doesNotMatch(text, /Hidden button/);
  assert.doesNotMatch(text, /Far below the fold/); // viewport-only
  // the clickable card is one element, not one per inner span
  assert.equal(interactive.filter((n) => /dashboard|Open/.test(n.name)).length, 1);
  // labels are not separate interactive entries in compact mode
  assert.equal(interactive.filter((n) => n.tag === 'label').length, 0);
});

test('iframe elements get main-document coordinates', () => {
  const { interactive } = build('compact');
  const inner = interactive.find((n) => n.name === 'Inner button');
  // iframe content box starts at (160.4, 245.9); the button sits at (10,10) inside it
  assert.ok(Math.abs(inner.boundingBox.left - 170) <= 1, JSON.stringify(inner.boundingBox));
  assert.ok(Math.abs(inner.boundingBox.top - 256) <= 1, JSON.stringify(inner.boundingBox));
});

test('sensitive values never reach the rendered tree, labels do', () => {
  for (const preset of ['compact', 'lossless']) {
    const { text, findings } = build(preset);
    assert.doesNotMatch(text, /hunter2/);
    assert.doesNotMatch(text, /jane\.doe/);
    assert.doesNotMatch(text, /4111/);
    assert.doesNotMatch(text, /98765/);
    assert.doesNotMatch(text, /482913/);
    assert.doesNotMatch(text, /abc123secret/);
    assert.match(text, /"Forgot password\?"/);
    assert.match(text, /"Email address" value="\[REDACTED:EMAIL\]"/);
    assert.match(text, /type=password|type="password"/);
    assert.match(text, /\[filled\]/);
    assert.match(text, /value="red shoes"/);
    assert.ok(findings.length >= 6);
  }
});

test('lossless keeps structure and hidden elements on request', () => {
  const plain = build('lossless');
  assert.match(plain.text, /span "Open"/);
  assert.match(plain.text, /Far below the fold/);
  assert.doesNotMatch(plain.text, /Invisible button/);
  const hidden = build('lossless', { includeHidden: true });
  assert.match(hidden.text, /"Invisible button".*\(hidden\)/);
  // display:none elements have no layout box in DOMSnapshot, so they never appear
  assert.doesNotMatch(hidden.text, /Hidden button/);
});

test('stable ids via assignId', () => {
  const map = new Map();
  let next = 100;
  const assignId = (bid) => { if (!map.has(bid)) map.set(bid, next++); return map.get(bid); };
  const a = buildSemanticTree(fx.snapshot, fx.ax, viewport, { ...PRESETS.compact, assignId });
  const b = buildSemanticTree(fx.snapshot, fx.ax, viewport, { ...PRESETS.compact, assignId });
  assert.deepEqual(a.interactive.map((n) => n.interactiveId), b.interactive.map((n) => n.interactiveId));
  assert.equal(a.interactive[0].interactiveId, 100);
});

test('compact is much smaller than lossless', () => {
  assert.ok(build('compact').text.length < build('lossless').text.length);
});

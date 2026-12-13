import test from 'node:test';
import assert from 'node:assert/strict';
import { applyMatches, buildMatchPrompt, expandProfile, planAutofill } from '../lib/profile.js';

const profile = { fullName: 'Asha Rao Kumar', email: 'asha@example.com', phone: '9876543210', city: 'Pune', collegeName: 'COEP' };
const fields = [
  { index: 0, label: 'Full name', type: 'FULL_NAME', risk: 'SENSITIVE' },
  { index: 1, label: 'Card number', type: 'CARD', risk: 'HIGH_RISK' },
  { index: 2, label: 'Given name', type: 'FIRST_NAME', risk: 'SENSITIVE' },
  { index: 3, label: 'Institution you attend', type: 'UNKNOWN', risk: 'SAFE' },
  { index: 4, label: 'Email', type: 'EMAIL', risk: 'SENSITIVE', hasValue: true },
];

test('rule-based plan skips high-risk and already-filled fields', () => {
  const { fillMap, unresolved } = planAutofill(fields, profile);
  assert.deepEqual(fillMap, { 0: 'Asha Rao Kumar', 2: 'Asha' });
  assert.deepEqual(unresolved.map((f) => f.index), [3]);
});

test('AI matching prompt never contains profile values', () => {
  const { user } = buildMatchPrompt([fields[3]], profile);
  for (const v of Object.values(profile)) assert.ok(!user.includes(v), `leaked ${v}`);
  assert.match(user, /collegeName/);
});

test('AI answers are validated', () => {
  const out = applyMatches({ 3: 'collegeName', 1: 'phone', 0: 'nonexistent', 99: 'email' }, fields, profile);
  assert.deepEqual(out, { 3: 'COEP' }); // high-risk index 1 and unknown keys dropped
});

test('derived names', () => {
  assert.equal(expandProfile(profile).lastName, 'Kumar');
});

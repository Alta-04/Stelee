// Backup / import / delete-everything (lib/backup.js) against an in-memory
// chrome.storage, plus the replay guard for script steps.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

function area() {
  let data = {};
  return {
    async get(keys) {
      if (keys == null) return { ...data };
      const list = Array.isArray(keys) ? keys : [keys];
      const out = {};
      for (const k of list) if (k in data) out[k] = structuredClone(data[k]);
      return out;
    },
    async set(obj) { data = { ...data, ...structuredClone(obj) }; },
    async remove(keys) { for (const k of Array.isArray(keys) ? keys : [keys]) delete data[k]; },
    async clear() { data = {}; },
    dump: () => data,
  };
}
globalThis.chrome = { storage: { local: area(), session: area() }, alarms: { clear: async () => true } };

const { exportData, importData, deleteAllData, BACKUP_FORMAT } = await import('../lib/backup.js');
const st = await import('../lib/storage.js');
const { ReplayRunner } = await import('../lib/agent/replay.js');

beforeEach(async () => {
  await chrome.storage.local.clear();
  await chrome.storage.session.clear();
});

test('export never contains API keys or model settings; saved info only on request', async () => {
  await st.saveModelConfig('cloud', { type: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'm', apiKey: 'sk-secret-123' });
  await st.saveProfile({ fullName: 'Test Person', email: 't@example.org' });
  await st.saveTask({ goal: 'Find the price' });
  const plain = JSON.stringify(await exportData());
  assert.doesNotMatch(plain, /sk-secret|api\.openai|model-config/);
  assert.doesNotMatch(plain, /Test Person/);
  assert.match(plain, /Find the price/);
  const withProfile = await exportData({ includeProfile: true });
  assert.equal(withProfile.format, BACKUP_FORMAT);
  assert.equal(withProfile.data.profile.fullName, 'Test Person');
});

test('export → delete everything → import restores tasks, recordings, settings and saved info', async () => {
  await st.saveTask({ goal: 'Task one' });
  await st.saveMacro({ name: 'Search', goal: 'search', steps: [{ name: 'type', input: { index: 3, text: 'shoes' }, target: { name: 'Search', tag: 'input' } }] });
  await st.saveAgentSettings({ maxSteps: 40, approveEach: true });
  await st.saveProfile({ fullName: 'Test Person', city: 'Pune' });
  const backup = JSON.parse(JSON.stringify(await exportData({ includeProfile: true })));

  await deleteAllData();
  assert.deepEqual(chrome.storage.local.dump(), {});

  const r = await importData(backup);
  assert.equal(r.tasks, 1);
  assert.equal(r.recordings, 1);
  assert.ok(r.settings && r.profile);
  assert.equal((await st.getSavedTasks())[0].goal, 'Task one');
  assert.equal((await st.getMacros())[0].steps[0].input.text, 'shoes');
  assert.equal((await st.getAgentSettings()).maxSteps, 40);
  assert.equal((await st.getProfile()).city, 'Pune');

  const again = await importData(backup); // tasks are de-duplicated by goal
  assert.equal(again.tasks, 0);
});

test('import never enables scripts or downloads and refuses script recordings', async () => {
  const evil = {
    format: BACKUP_FORMAT,
    version: 1,
    data: {
      agentSettings: { allowScript: true, allowDownloads: true, maxSteps: 9999, vision: 'sometimes', confirmRisky: false },
      recordings: [
        { name: 'bad', steps: [{ name: 'run_script', input: { code: 'alert(1)' } }] },
        { name: 'weird', steps: [{ name: 'format_disk', input: {} }] },
        { name: 'ok', steps: [{ name: 'goto', input: { url: 'https://example.com', extra: 'dropped' } }] },
      ],
      tasks: [{ goal: '' }, { goal: 'Real task' }, 'not an object'],
      watchers: [{ url: 'https://evil.test' }],
      models: { cloud: { baseUrl: 'https://evil.test/v1' } },
    },
  };
  const r = await importData(evil);
  const s = await st.getAgentSettings();
  assert.equal(s.allowScript, false);
  assert.equal(s.allowDownloads, false);
  assert.equal(s.maxSteps, 100); // clamped
  assert.equal(s.vision, 'off'); // invalid value ignored
  assert.deepEqual(r.skippedSettings.sort(), ['allowDownloads', 'allowScript']);
  assert.equal(r.recordings, 1);
  assert.equal(r.recordingsRefused, 2);
  assert.deepEqual((await st.getMacros())[0].steps[0].input, { url: 'https://example.com' });
  assert.equal(r.tasks, 1);
  assert.deepEqual(await st.getWatchers(), []);
  assert.equal(await st.getModelConfig('cloud'), null);
});

test('import rejects files that are not Stelee backups', async () => {
  await assert.rejects(importData({ hello: 1 }), /not a Stelee backup/);
  await assert.rejects(importData({ format: BACKUP_FORMAT, version: 99, data: {} }), /newer version/);
});

test('delete everything also clears session data (unlocked key, session API keys)', async () => {
  await chrome.storage.session.set({ 'stelee:unlocked-key': 'x', 'stelee:api-key:cloud': 'sk' });
  await st.saveTask({ goal: 'x' });
  await deleteAllData();
  assert.deepEqual(chrome.storage.session.dump(), {});
  assert.deepEqual(chrome.storage.local.dump(), {});
});

test('replaying a recording stops at a script step when scripts are off', async () => {
  const executed = [];
  const browser = {
    capture: async () => ({ url: 'https://a.test/', tree: 't', elements: new Map(), stats: {} }),
    execute: async (a) => { executed.push(a); return { ok: true }; },
  };
  const res = await new ReplayRunner({ steps: [{ name: 'run_script', input: { code: '1' } }], settings: { allowScript: false }, browser, wait: async () => {} }).run();
  assert.equal(res.status, 'failed');
  assert.match(res.message, /turned off/);
  assert.equal(executed.length, 0);
});

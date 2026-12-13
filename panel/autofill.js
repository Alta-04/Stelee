// Autofill tab: saved profile, rule-based + optional AI field matching, live highlight.

import { applyMatches, buildMatchPrompt, planAutofill } from '../lib/profile.js';
import { chat } from '../lib/providers.js';
import { extractJsonObject } from '../lib/agent/parse.js';
import { getActiveModelConfig, getProfile } from '../lib/storage.js';
import { $, request, setStatus } from './dom.js';
import { initProfileForm } from './profileForm.js';

const els = {
  fields: $('profile-fields'),
  save: $('pf-save-btn'),
  saveStatus: $('pf-status'),
  useAi: $('af-use-ai'),
  run: $('af-run-btn'),
  status: $('af-status'),
  log: $('af-log'),
  highlight: $('redact-toggle-btn'),
  highlightStatus: $('redact-status'),
};

let highlightOn = false;

function log(lines) {
  els.log.textContent = lines.join('\n');
}

async function autofill() {
  els.run.disabled = true;
  setStatus(els.status, 'Scanning the page…');
  log([]);
  try {
    const profile = await getProfile();
    if (!profile || !Object.values(profile).some(Boolean)) throw new Error('Save your info first.');
    const { fields, siteBlocked } = await request('AUTOFILL_SCAN');
    if (!fields.length) { setStatus(els.status, 'No fillable fields found on this page.'); return; }
    const { fillMap, unresolved } = planAutofill(fields, profile);
    const notes = [];

    if (els.useAi.checked && unresolved.length && siteBlocked) {
      notes.push(`Unclear fields were not sent to the model: ${siteBlocked}.`);
    } else if (els.useAi.checked && unresolved.length) {
      setStatus(els.status, `Asking the model about ${unresolved.length} unclear field(s)…`);
      try {
        const config = await getActiveModelConfig();
        const { system, user } = buildMatchPrompt(unresolved, profile);
        const res = await chat({ config, system, user, json: true, maxTokens: 800 });
        const answer = JSON.parse(extractJsonObject(res.text) || '{}');
        const matched = applyMatches(answer, unresolved, profile);
        Object.assign(fillMap, matched);
        notes.push(`AI matched ${Object.keys(matched).length} of ${unresolved.length} unclear field(s) (labels only were sent).`);
      } catch (err) {
        notes.push(`AI matching skipped: ${err.message}`);
      }
    }

    const high = fields.filter((f) => f.risk === 'HIGH_RISK');
    if (!Object.keys(fillMap).length) {
      setStatus(els.status, 'Nothing to fill.');
      log([...notes, ...high.map((f) => `– skipped "${f.label || f.index}" (${f.type}: high-risk, never autofilled)`)]);
      return;
    }

    const result = await request('AUTOFILL_FILL', { fillMap });
    const lines = [...notes];
    for (const f of result.filled) lines.push(`✓ filled "${f.label || f.index}"`);
    for (const s of result.skipped) lines.push(`– skipped "${s.label || s.index}" (${s.reason})`);
    for (const f of high) if (!(f.index in fillMap)) lines.push(`– skipped "${f.label || f.index}" (${f.type}: high-risk, never autofilled)`);
    log(lines);
    setStatus(els.status, `Filled ${result.filled.length}, skipped ${result.skipped.length + high.length}.`, 'ok');
  } catch (err) {
    setStatus(els.status, err.message, 'error');
  } finally {
    els.run.disabled = false;
  }
}

function setHighlightLabel(text) {
  // Keep the icon: only the trailing text node changes.
  const node = Array.from(els.highlight.childNodes).reverse().find((c) => c.nodeType === Node.TEXT_NODE);
  if (node) node.textContent = text; else els.highlight.append(text);
}

async function toggleHighlight() {
  try {
    const res = await request('REDACT_DEMO_TOGGLE', { enable: !highlightOn });
    highlightOn = !highlightOn;
    setHighlightLabel(highlightOn ? 'Clear highlights' : 'Highlight sensitive fields');
    els.highlight.setAttribute('aria-pressed', String(highlightOn));
    setStatus(els.highlightStatus, highlightOn ? `Covered ${res.count} field(s).` : '', 'ok');
  } catch (err) {
    setStatus(els.highlightStatus, err.message, 'error');
  }
}

export async function initAutofillTab() {
  await initProfileForm({ container: els.fields, saveButton: els.save, status: els.saveStatus });
  els.run.addEventListener('click', autofill);
  els.highlight.addEventListener('click', toggleHighlight);
  // A new page means the old highlight is gone.
  chrome.tabs.onActivated.addListener(() => {
    highlightOn = false;
    setHighlightLabel('Highlight sensitive fields');
    els.highlight.setAttribute('aria-pressed', 'false');
    setStatus(els.highlightStatus, '');
  });
}

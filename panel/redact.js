// Redact tab: before/after screenshot redaction with a drag-to-compare view.

import { $, request, setStatus } from './dom.js';

const els = {
  run: $('shot-run-btn'),
  status: $('shot-status'),
  compare: $('compare'),
  range: $('compare-range'),
  labels: $('compare-labels'),
  original: $('shot-original'),
  redacted: $('shot-redacted'),
  actions: $('shot-actions'),
  open: $('shot-open-btn'),
  log: $('shot-log'),
  targeted: $('shot-targeted'),
};

function append(text) {
  const d = document.createElement('div');
  d.textContent = text;
  els.log.append(d);
}

function showCompare(visible) {
  els.compare.hidden = !visible;
  els.labels.hidden = !visible;
  els.actions.hidden = !visible;
}

export async function run() {
  els.log.textContent = '';
  els.original.removeAttribute('src');
  els.redacted.removeAttribute('src');
  showCompare(false);
  els.run.disabled = true;
  setStatus(els.status, 'Capturing and redacting (the first run loads the models)…');
  try {
    const r = await request('SCREENSHOT_REDACT_CAPTURE', { targeted: els.targeted.checked });
    els.original.src = r.rawDataUrl;
    els.redacted.src = r.redactedDataUrl;
    els.range.value = '50';
    els.compare.style.setProperty('--pos', '50%');
    showCompare(true);
    append(`Faces       ${r.faces.length} found and blurred (${Math.round(r.faceDetectMs)} ms)`);
    append(`Page scan   ${r.domFlaggedCount} sensitive value(s), ${r.sensitiveFieldFlaggedCount} sensitive field(s)`);
    append(`OCR         ${r.ocrFlaggedCount} sensitive word(s) (${Math.round(r.ocrMs)} ms${r.targeted ? `, ${r.areasScanned || 0} media area(s)` : ', full image'})`);
    for (const f of r.flaggedText) append(`  [${f.source}] ${f.type} (${f.risk}) ${f.text || ''}`);
    setStatus(els.status, 'Redacted', 'ok');
  } catch (err) {
    setStatus(els.status, err.message, 'error');
  } finally {
    els.run.disabled = false;
  }
}

export function initRedactTab() {
  els.run.addEventListener('click', () => run());
  els.range.addEventListener('input', () => els.compare.style.setProperty('--pos', `${els.range.value}%`));
  els.open.addEventListener('click', async () => {
    // Open via a blob URL: data: URLs can't be opened as top-level pages.
    const blob = await (await fetch(els.redacted.src)).blob();
    chrome.tabs.create({ url: URL.createObjectURL(blob) });
  });
}

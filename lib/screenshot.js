// Screenshot capture + on-device redaction (service-worker side).
// The heavy lifting (face detection, OCR) runs in the offscreen document;
// this file captures the image, asks the page for exact rectangles of
// sensitive text/fields, and relays everything to offscreen.js.
//
// Privacy rule: any failure throws. Callers must treat an error as "do not
// use this screenshot", never fall back to the unredacted image.

const OFFSCREEN_URL = 'offscreen.html';
let creating = null;

export async function ensureOffscreenDocument() {
  const existing = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  if (existing.length) return;
  if (!creating) {
    creating = chrome.offscreen.createDocument({
      url: OFFSCREEN_URL,
      reasons: ['WORKERS', 'BLOBS'],
      justification: 'Runs on-device face detection and OCR to redact screenshots before they are shown or sent anywhere.',
    }).catch((err) => {
      // A concurrent caller may have created it first; anything else is real.
      if (!/single offscreen document/i.test(String(err && err.message))) throw err;
    }).finally(() => { creating = null; });
  }
  await creating;
}

/** Injects the shared rules + page helpers and returns sensitive regions for the visible viewport. */
export async function scanPageRegions(tabId, { known = [] } = {}) {
  await chrome.scripting.executeScript({ target: { tabId }, files: ['lib/rules.js', 'lib/page/pageTools.js'] });
  const [res] = await chrome.scripting.executeScript({ target: { tabId }, func: (k) => globalThis.SteleePage.scanScreenshotRegions({ known: k }), args: [known] });
  if (!res || !res.result) throw new Error('Could not scan the page for sensitive regions.');
  return res.result;
}

/**
 * Runs the offscreen pipeline on an image.
 * @param dataUrl image data URL
 * @param scan    { regions, viewportWidth } from scanPageRegions (optional)
 * @param opts    { outputFormat: 'png'|'jpeg', maxWidth, ocr: boolean, targeted: boolean, known: [{type, value}] }
 *                targeted: OCR + face detection only inside images/video/canvas/iframes (much faster)
 */
export async function redactImage(dataUrl, scan, opts = {}) {
  await ensureOffscreenDocument();
  const res = await chrome.runtime.sendMessage({
    target: 'offscreen',
    type: 'process_screenshot',
    dataUrl,
    regions: (scan && scan.regions) || [],
    viewportWidth: scan && scan.viewportWidth,
    outputFormat: opts.outputFormat || 'png',
    maxWidth: opts.maxWidth || 0,
    ocr: opts.ocr !== false,
    targeted: Boolean(opts.targeted),
    media: (scan && scan.media) || [],
    known: opts.known || [],
  });
  if (!res) throw new Error('The redaction pipeline did not respond.');
  if (!res.ok) throw new Error(`Redaction failed: ${res.error}`);
  return res;
}

/** Demo flow: capture the visible tab, redact, and return both images plus a breakdown. */
export async function captureAndRedactVisibleTab(tab, { targeted = false, known = [] } = {}) {
  const [scan, dataUrl] = await Promise.all([
    scanPageRegions(tab.id, { known }),
    chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' }),
  ]);
  const result = await redactImage(dataUrl, scan, { outputFormat: 'png', targeted, known });
  return { ...result, rawDataUrl: dataUrl };
}

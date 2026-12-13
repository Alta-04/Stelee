/*
 * Offscreen document: on-device screenshot redaction.
 *   1. faces      -> Ultra-Light-Fast-Generic-Face-Detector (RFB-320, ONNX, ~1.2 MB)
 *   2. text       -> Tesseract.js OCR, classified line by line with the shared rules
 *   3. page scan  -> exact rectangles of sensitive DOM text / fields from the page
 * Faces are pixelated + blurred; sensitive text and fields are blacked out.
 *
 * Classic script: depends on the globals `ort` (onnxruntime-web 1.17),
 * `Tesseract` (tesseract.js 7) and `SteleeRules` (lib/rules.js).
 */
(function () {
  'use strict';
  const R = globalThis.SteleeRules;

  // ---------------------------------------------------------------------
  // Model loading (memoised; a failure is not cached so the next call retries)
  // ---------------------------------------------------------------------

  let facePromise = null;
  let ocrPromise = null;

  function loadFaceModel() {
    if (!facePromise) {
      facePromise = (async () => {
        ort.env.wasm.wasmPaths = chrome.runtime.getURL('lib/onnxruntime-web/');
        // Only the non-threaded WASM builds are bundled: threaded ones need
        // cross-origin isolation, which extension pages don't have.
        ort.env.wasm.numThreads = 1;
        ort.env.wasm.simd = true;
        ort.env.wasm.proxy = false;
        return ort.InferenceSession.create(chrome.runtime.getURL('models/version-RFB-320.onnx'), {
          executionProviders: ['wasm'],
          graphOptimizationLevel: 'all',
        });
      })().catch((err) => { facePromise = null; throw err; });
    }
    return facePromise;
  }

  async function hasBundledLanguage() {
    try {
      const res = await fetch(chrome.runtime.getURL('lib/tessdata/eng.traineddata.gz'), { method: 'HEAD' });
      return res.ok;
    } catch {
      return false;
    }
  }

  function loadOcr() {
    if (!ocrPromise) {
      ocrPromise = (async () => {
        const local = await hasBundledLanguage();
        // With lib/tessdata/eng.traineddata.gz present OCR is fully offline;
        // otherwise Tesseract downloads the language data once from its CDN
        // (a static model file; no page content is sent).
        return Tesseract.createWorker('eng', 1, {
          workerPath: chrome.runtime.getURL('lib/worker.min.js'),
          corePath: chrome.runtime.getURL('lib/tesseract-core-simd.wasm.js'),
          workerBlobURL: false, // a blob worker can't importScripts extension files under MV3's CSP
          ...(local ? { langPath: chrome.runtime.getURL('lib/tessdata'), gzip: true } : {}),
        });
      })().catch((err) => { ocrPromise = null; throw err; });
    }
    return ocrPromise;
  }

  // ---------------------------------------------------------------------
  // Image helpers
  // ---------------------------------------------------------------------

  function loadImage(dataUrl) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('Could not decode the screenshot.'));
      img.src = dataUrl;
    });
  }

  function makeCanvas(w, h) {
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w));
    c.height = Math.max(1, Math.round(h));
    return c;
  }

  // ---------------------------------------------------------------------
  // Face detection (RFB-320). Input 1x3x240x320 RGB, (x-127)/128;
  // outputs: scores [1,N,2] and SSD box offsets [1,N,4] against fixed priors.
  // ---------------------------------------------------------------------

  const IN_W = 320;
  const IN_H = 240;
  const CENTER_VAR = 0.1;
  const SIZE_VAR = 0.2;
  const CONF = 0.7;
  const NMS_IOU = 0.4;
  const SPECS = [
    { stride: 8, minBoxes: [10, 16, 24] },
    { stride: 16, minBoxes: [32, 48] },
    { stride: 32, minBoxes: [64, 96] },
    { stride: 64, minBoxes: [128, 192, 256] },
  ];
  const PRIORS = (() => {
    const out = [];
    for (const { stride, minBoxes } of SPECS) {
      const fw = Math.ceil(IN_W / stride);
      const fh = Math.ceil(IN_H / stride);
      for (let y = 0; y < fh; y++) for (let x = 0; x < fw; x++) for (const m of minBoxes) out.push([(x + 0.5) / fw, (y + 0.5) / fh, m / IN_W, m / IN_H]);
    }
    return out;
  })();

  const inputCanvas = makeCanvas(IN_W, IN_H);
  const inputCtx = inputCanvas.getContext('2d', { willReadFrequently: true });
  const tensorData = new Float32Array(IN_W * IN_H * 3);

  async function detectInRegion(session, source, sx, sy, sw, sh) {
    inputCtx.drawImage(source, sx, sy, sw, sh, 0, 0, IN_W, IN_H);
    const { data } = inputCtx.getImageData(0, 0, IN_W, IN_H);
    const n = IN_W * IN_H;
    for (let i = 0; i < n; i++) {
      tensorData[i] = (data[i * 4] - 127) / 128;
      tensorData[n + i] = (data[i * 4 + 1] - 127) / 128;
      tensorData[2 * n + i] = (data[i * 4 + 2] - 127) / 128;
    }
    const out = await session.run({ [session.inputNames[0]]: new ort.Tensor('float32', tensorData, [1, 3, IN_H, IN_W]) });
    const scores = out[session.outputNames[0]].data;
    const boxes = out[session.outputNames[1]].data;
    const res = [];
    for (let i = 0; i < PRIORS.length; i++) {
      const score = scores[i * 2 + 1];
      if (score < CONF) continue;
      const [px, py, pw, ph] = PRIORS[i];
      const cx = boxes[i * 4] * CENTER_VAR * pw + px;
      const cy = boxes[i * 4 + 1] * CENTER_VAR * ph + py;
      const w = Math.exp(boxes[i * 4 + 2] * SIZE_VAR) * pw;
      const h = Math.exp(boxes[i * 4 + 3] * SIZE_VAR) * ph;
      res.push({ x: sx + (cx - w / 2) * sw, y: sy + (cy - h / 2) * sh, width: w * sw, height: h * sh, score });
    }
    return res;
  }

  function iou(a, b) {
    const x1 = Math.max(a.x, b.x);
    const y1 = Math.max(a.y, b.y);
    const x2 = Math.min(a.x + a.width, b.x + b.width);
    const y2 = Math.min(a.y + a.height, b.y + b.height);
    const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
    const union = a.width * a.height + b.width * b.height - inter;
    return union > 0 ? inter / union : 0;
  }

  function nms(boxes) {
    const kept = [];
    for (const b of [...boxes].sort((p, q) => q.score - p.score)) if (kept.every((k) => iou(k, b) < NMS_IOU)) kept.push(b);
    return kept;
  }

  // One whole-image pass catches large faces; overlapping 480x360 tiles keep
  // small avatar/thumbnail faces above the model's minimum size (tiling
  // measured ~90% recall vs ~40% for a single downscaled pass).
  const TILE_W = 480;
  const TILE_H = 360;
  const OVERLAP = 0.25;

  async function detectInArea(session, canvas, ax, ay, aw, ah, out) {
    out.push(...await detectInRegion(session, canvas, ax, ay, aw, ah));
    if (aw > TILE_W || ah > TILE_H) {
      const stepX = Math.round(TILE_W * (1 - OVERLAP));
      const stepY = Math.round(TILE_H * (1 - OVERLAP));
      for (let y = ay; y < ay + ah; y += stepY) {
        for (let x = ax; x < ax + aw; x += stepX) {
          const w = Math.min(TILE_W, ax + aw - x);
          const h = Math.min(TILE_H, ay + ah - y);
          if (w >= 40 && h >= 40) out.push(...await detectInRegion(session, canvas, x, y, w, h));
          if (x + TILE_W >= ax + aw) break;
        }
        if (y + TILE_H >= ay + ah) break;
      }
    }
  }

  /** areas: null = whole image, else [{x,y,width,height}] in image px (faces only appear in media). */
  async function detectFaces(canvas, areas) {
    if (areas && !areas.length) return { boxes: [], ms: 0 };
    const session = await loadFaceModel();
    const t0 = performance.now();
    const all = [];
    for (const a of areas || [{ x: 0, y: 0, width: canvas.width, height: canvas.height }]) {
      if (a.width >= 24 && a.height >= 24) await detectInArea(session, canvas, Math.round(a.x), Math.round(a.y), Math.round(a.width), Math.round(a.height), all);
    }
    const maxW = canvas.width * 0.5;
    const maxH = canvas.height * 0.6;
    const boxes = nms(all).filter((b) => b.width <= maxW && b.height <= maxH && b.width > 4 && b.height > 4);
    return { boxes, ms: performance.now() - t0 };
  }

  // ---------------------------------------------------------------------
  // OCR, classified per LINE so "4111 1111 1111 1111" (four OCR words) is
  // still recognised as one card number; only the matching words are masked.
  // ---------------------------------------------------------------------

  function linesFromBlocks(data) {
    const lines = [];
    for (const block of data.blocks || []) for (const para of block.paragraphs || []) for (const line of para.lines || []) lines.push(line.words || []);
    if (!lines.length && data.words) lines.push(data.words); // older tesseract.js output
    return lines;
  }

  const MAX_OCR_AREAS = 12;

  /** areas: null = whole image, else only text inside these (image px). */
  async function ocrSensitive(canvas, areas) {
    if (areas && !areas.length) return { flagged: [], ms: 0 };
    const worker = await loadOcr();
    const t0 = performance.now();
    const flagged = [];
    const list = areas
      ? areas.filter((a) => a.width >= 40 && a.height >= 14).slice(0, MAX_OCR_AREAS)
      : [{ x: 0, y: 0, width: canvas.width, height: canvas.height }];
    for (const a of list) await ocrArea(worker, canvas, a, flagged);
    return { flagged, ms: performance.now() - t0 };
  }

  async function ocrArea(worker, canvas, area, flagged) {
    const scale = area.width > 1400 ? 1400 / area.width : 1;
    const c = makeCanvas(area.width * scale, area.height * scale);
    c.getContext('2d').drawImage(canvas, area.x, area.y, area.width, area.height, 0, 0, c.width, c.height);
    const { data } = await worker.recognize(c, {}, { text: false, blocks: true });
    const ox = area.x;
    const oy = area.y;
    for (const words of linesFromBlocks(data)) {
      let text = '';
      const offsets = [];
      for (const w of words) {
        if (text) text += ' ';
        offsets.push([text.length, text.length + w.text.length, w]);
        text += w.text;
      }
      for (const span of R.findSensitiveSpans(text)) {
        const hit = offsets.filter(([s, e]) => s < span.end && e > span.start).map(([, , w]) => w);
        for (const w of hit) {
          flagged.push({
            source: 'ocr', type: span.type, risk: span.risk, text: R.maskPreview(w.text),
            x: ox + w.bbox.x0 / scale, y: oy + w.bbox.y0 / scale, width: (w.bbox.x1 - w.bbox.x0) / scale, height: (w.bbox.y1 - w.bbox.y0) / scale,
          });
        }
      }
    }
  }

  // ---------------------------------------------------------------------
  // Redaction
  // ---------------------------------------------------------------------

  const PAD = 4;

  function obscureFace(ctx, b) {
    // Pad the box, then pixelate to ~6 blocks across and blur on top: far
    // beyond what de-pixelation techniques can recover.
    const x = Math.max(0, Math.floor(b.x - b.width * 0.15));
    const y = Math.max(0, Math.floor(b.y - b.height * 0.15));
    const w = Math.min(ctx.canvas.width - x, Math.ceil(b.width * 1.3));
    const h = Math.min(ctx.canvas.height - y, Math.ceil(b.height * 1.3));
    if (w <= 0 || h <= 0) return;
    const block = Math.max(6, Math.round(Math.min(w, h) / 6));
    const small = makeCanvas(Math.max(1, w / block), Math.max(1, h / block));
    small.getContext('2d').drawImage(ctx.canvas, x, y, w, h, 0, 0, small.width, small.height);
    ctx.save();
    ctx.imageSmoothingEnabled = false;
    ctx.filter = `blur(${Math.max(4, Math.round(block / 2))}px)`;
    ctx.beginPath();
    ctx.rect(x, y, w, h);
    ctx.clip();
    ctx.drawImage(small, 0, 0, small.width, small.height, x, y, w, h);
    ctx.restore();
  }

  function blackOut(ctx, r) {
    ctx.fillStyle = '#000';
    ctx.fillRect(r.x - PAD, r.y - PAD, r.width + PAD * 2, r.height + PAD * 2);
  }

  async function processScreenshot(msg) {
    const img = await loadImage(msg.dataUrl);
    const canvas = makeCanvas(img.naturalWidth, img.naturalHeight);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0);

    if (msg.known) R.setKnownValues(msg.known);
    const scale = msg.viewportWidth ? canvas.width / msg.viewportWidth : 1;
    // Targeted mode: text the DOM scan already covered needs no OCR, and faces
    // only appear in media, so look only inside images/video/canvas/iframes.
    const areas = msg.targeted && Array.isArray(msg.media)
      ? msg.media.map((m) => ({ x: m.x * scale, y: m.y * scale, width: m.width * scale, height: m.height * scale }))
      : null;
    const faces = await detectFaces(canvas, areas);
    const ocr = msg.ocr === false ? { flagged: [], ms: 0 } : await ocrSensitive(canvas, areas);

    const pageRegions = (msg.regions || []).map((r) => ({
      ...r, x: r.x * scale, y: r.y * scale, width: r.width * scale, height: r.height * scale,
    }));

    for (const b of faces.boxes) obscureFace(ctx, b);
    for (const r of [...pageRegions, ...ocr.flagged]) blackOut(ctx, r);

    let out = canvas;
    if (msg.maxWidth && canvas.width > msg.maxWidth) {
      out = makeCanvas(msg.maxWidth, canvas.height * (msg.maxWidth / canvas.width));
      out.getContext('2d').drawImage(canvas, 0, 0, out.width, out.height);
    }
    const redactedDataUrl = msg.outputFormat === 'jpeg' ? out.toDataURL('image/jpeg', 0.82) : out.toDataURL('image/png');

    const flaggedText = [...pageRegions, ...ocr.flagged].map(({ source, type, risk, text }) => ({ source, type, risk, text }));
    return {
      ok: true,
      redactedDataUrl,
      faces: faces.boxes.map(({ score }) => ({ score })),
      faceDetectMs: faces.ms,
      ocrMs: ocr.ms,
      flaggedText,
      domFlaggedCount: pageRegions.filter((r) => r.source === 'dom-text').length,
      sensitiveFieldFlaggedCount: pageRegions.filter((r) => r.source !== 'dom-text').length,
      ocrFlaggedCount: ocr.flagged.length,
      targeted: Boolean(areas),
      areasScanned: areas ? areas.length : 1,
    };
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || msg.target !== 'offscreen' || msg.type !== 'process_screenshot') return false;
    processScreenshot(msg).then(sendResponse, (err) => sendResponse({ ok: false, error: (err && err.message) || String(err) }));
    return true;
  });
})();

/*
 * Page-side helpers, injected into the extension's isolated world with
 *   chrome.scripting.executeScript({ files: ['lib/rules.js', 'lib/page/pageTools.js'] })
 * and then called with a tiny `func` that reads `globalThis.SteleePage`.
 * Globals in the isolated world persist between injections into the same
 * document, so a scan and a later fill can share state.
 *
 * Depends on globalThis.SteleeRules (lib/rules.js) being injected first.
 */
(function (root) {
  'use strict';
  if (root.SteleePage) return; // already installed in this document
  const R = root.SteleeRules;

  const SKIP_INPUT_TYPES = new Set(['hidden', 'submit', 'button', 'reset', 'image', 'checkbox', 'radio', 'file', 'range', 'color']);

  function clean(text, max = 120) {
    return String(text || '').replace(/\s+/g, ' ').trim().slice(0, max);
  }

  function textOfIds(ids) {
    return ids.split(/\s+/).map((id) => document.getElementById(id)).filter(Boolean)
      .map((el) => el.textContent).join(' ');
  }

  /** Best-effort human label for a form control. */
  function labelFor(el) {
    if (el.labels && el.labels.length) {
      const t = Array.from(el.labels).map((l) => l.textContent).join(' ');
      if (clean(t)) return clean(t);
    }
    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy && clean(textOfIds(labelledBy))) return clean(textOfIds(labelledBy));
    const aria = el.getAttribute('aria-label');
    if (clean(aria)) return clean(aria);
    // Unlabelled field next to its caption: <div><span>Email</span><input></div>
    const prev = el.previousElementSibling;
    if (prev && !prev.matches('input,select,textarea,button') && clean(prev.textContent, 60)) return clean(prev.textContent, 60);
    const parent = el.parentElement;
    if (parent && parent.children.length <= 4) {
      const t = clean(Array.from(parent.childNodes).filter((n) => n !== el && !(n.matches && n.matches('input,select,textarea'))).map((n) => n.textContent).join(' '), 60);
      if (t) return t;
    }
    return clean(el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('name') || el.id || '');
  }

  function describeField(el) {
    return {
      label: labelFor(el),
      placeholder: el.getAttribute('placeholder') || '',
      ariaLabel: el.getAttribute('aria-label') || '',
      name: el.getAttribute('name') || '',
      id: el.id || '',
      type: (el.getAttribute('type') || (el.tagName === 'TEXTAREA' ? 'textarea' : el.tagName === 'SELECT' ? 'select' : 'text')).toLowerCase(),
      autocomplete: el.getAttribute('autocomplete') || '',
    };
  }

  function isVisible(el) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return false;
    const s = getComputedStyle(el);
    return s.display !== 'none' && s.visibility !== 'hidden' && Number(s.opacity) > 0;
  }

  function formFields({ visibleOnly = true, editableOnly = false } = {}) {
    return Array.from(document.querySelectorAll('input, textarea, select')).filter((el) => {
      const t = (el.getAttribute('type') || '').toLowerCase();
      if (SKIP_INPUT_TYPES.has(t)) return false;
      if (editableOnly && (el.disabled || el.readOnly)) return false;
      return !visibleOnly || isVisible(el);
    });
  }

  // ---------------------------------------------------------------------
  // Autofill
  // ---------------------------------------------------------------------

  function scanFields() {
    const fields = formFields({ editableOnly: true });
    root.__steleeAutofillFields = fields;
    return fields.map((el, index) => {
      const info = describeField(el);
      const { type, risk } = R.classifyField(info);
      const out = {
        index,
        label: info.label,
        inputType: info.type,
        autocomplete: info.autocomplete,
        tag: el.tagName.toLowerCase(),
        type,
        risk,
        hasValue: el.tagName === 'SELECT' ? el.selectedIndex > 0 : Boolean(el.value),
      };
      if (el.tagName === 'SELECT') out.options = Array.from(el.options).map((o) => clean(o.textContent, 60)).slice(0, 60);
      return out;
    });
  }

  // Setting .value through the prototype's native setter and then firing
  // input/change is what frameworks such as React and Vue listen for.
  function setNativeValue(el, value) {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype
      : el instanceof HTMLSelectElement ? HTMLSelectElement.prototype
        : HTMLInputElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc && desc.set) desc.set.call(el, value); else el.value = value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function normalizeDate(value) {
    const s = String(value).trim();
    let m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(s);
    if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
    m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(s); // assume DD/MM/YYYY
    if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
    const d = new Date(s);
    return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
  }

  function fillFields(fillMap) {
    const fields = root.__steleeAutofillFields || [];
    const filled = [];
    const skipped = [];
    for (const [idxStr, rawValue] of Object.entries(fillMap || {})) {
      const index = Number(idxStr);
      const el = fields[index];
      if (!el || !el.isConnected) { skipped.push({ index, reason: 'field is no longer on the page' }); continue; }
      const info = describeField(el);
      const { risk } = R.classifyField(info);
      // Hard rule, re-checked here at the moment of writing: never fill a
      // high-risk field, whatever the caller asked for.
      if (risk === R.RISK.HIGH_RISK) { skipped.push({ index, label: info.label, reason: 'high-risk field, never autofilled' }); continue; }
      if (rawValue === null || rawValue === undefined || rawValue === '') { skipped.push({ index, label: info.label, reason: 'no value' }); continue; }
      let value = String(rawValue);

      if (el.tagName === 'SELECT') {
        const target = value.toLowerCase();
        const opts = Array.from(el.options);
        const opt = opts.find((o) => clean(o.textContent).toLowerCase() === target || o.value.toLowerCase() === target)
          || opts.find((o) => { const t = clean(o.textContent).toLowerCase(); return t && (t.includes(target) || target.includes(t)); });
        if (!opt) { skipped.push({ index, label: info.label, reason: 'no matching option' }); continue; }
        value = opt.value;
      } else if (info.type === 'date') {
        const d = normalizeDate(value);
        if (!d) { skipped.push({ index, label: info.label, reason: 'value is not a date' }); continue; }
        value = d;
      }
      el.focus();
      setNativeValue(el, value);
      el.blur();
      el.style.outline = '2px solid #2e7d32';
      setTimeout(() => { el.style.outline = ''; }, 1500);
      filled.push({ index, label: info.label });
    }
    return { filled, skipped };
  }

  // ---------------------------------------------------------------------
  // Live highlight demo: black boxes over sensitive fields
  // ---------------------------------------------------------------------

  function clearHighlight() {
    const st = root.__steleeHighlight;
    if (!st) return;
    st.host.remove();
    window.removeEventListener('scroll', st.reposition, true);
    window.removeEventListener('resize', st.reposition);
    root.__steleeHighlight = null;
  }

  function toggleHighlight(enable) {
    clearHighlight();
    if (!enable) return { ok: true, count: 0 };
    const tracked = [];
    for (const el of formFields()) {
      const { type, risk } = R.classifyField(describeField(el));
      if (risk === R.RISK.SAFE) continue;
      tracked.push({ el, labelEl: (el.labels && el.labels[0]) || null, type, risk });
    }
    const host = document.createElement('div');
    host.setAttribute('data-stelee', 'highlight');
    host.style.cssText = 'position:absolute;left:0;top:0;width:0;height:0;z-index:2147483647;pointer-events:none;';
    const shadow = host.attachShadow({ mode: 'closed' });
    document.documentElement.appendChild(host);

    const draw = () => {
      shadow.textContent = '';
      for (const { el, labelEl, type, risk } of tracked) {
        const f = el.getBoundingClientRect();
        if (!f.width && !f.height) continue;
        const l = labelEl ? labelEl.getBoundingClientRect() : f;
        const left = Math.min(f.left, l.left) + window.scrollX;
        const top = Math.min(f.top, l.top) + window.scrollY;
        const box = document.createElement('div');
        box.style.cssText = `position:absolute;left:${left}px;top:${top}px;width:${Math.max(f.right, l.right) + window.scrollX - left}px;height:${Math.max(f.bottom, l.bottom) + window.scrollY - top}px;background:#000;`;
        const tag = document.createElement('span');
        tag.textContent = `${type}${risk === R.RISK.HIGH_RISK ? ' · high risk' : ''}`;
        tag.style.cssText = 'position:absolute;right:4px;top:50%;transform:translateY(-50%);color:#fff;font:600 10px/1 system-ui,sans-serif;letter-spacing:.04em;';
        box.appendChild(tag);
        shadow.appendChild(box);
      }
    };
    let raf = 0;
    const reposition = () => { if (!raf) raf = requestAnimationFrame(() => { raf = 0; draw(); }); };
    draw();
    window.addEventListener('scroll', reposition, true);
    window.addEventListener('resize', reposition);
    root.__steleeHighlight = { host, reposition };
    return { ok: true, count: tracked.length };
  }

  // ---------------------------------------------------------------------
  // Screenshot redaction: exact viewport rectangles to black out
  // ---------------------------------------------------------------------

  function inViewport(r) {
    return r.width > 0 && r.height > 0 && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
  }

  /**
   * Areas whose pixels the DOM can't vouch for: images, video, canvas, SVG,
   * background images and iframes (cross-site frames aren't scannable from
   * here). OCR and face detection only need to look inside these.
   */
  function mediaRects() {
    const out = [];
    const push = (r, kind) => {
      if (!inViewport(r) || r.width < 24 || r.height < 16) return;
      const x = Math.max(0, r.left);
      const y = Math.max(0, r.top);
      out.push({ x, y, width: Math.min(innerWidth, r.right) - x, height: Math.min(innerHeight, r.bottom) - y, kind });
    };
    for (const el of document.querySelectorAll('img, picture, video, canvas, svg, iframe, frame, embed, object')) {
      if (el.closest('[data-stelee]') || (el.tagName === 'svg' && el.closest('svg') !== el)) continue;
      push(el.getBoundingClientRect(), el.tagName.toLowerCase());
    }
    let checked = 0;
    for (const el of document.querySelectorAll('body *')) {
      if (++checked > 4000) break;
      const bg = getComputedStyle(el).backgroundImage;
      if (bg && bg !== 'none' && /url\(/.test(bg)) push(el.getBoundingClientRect(), 'background');
    }
    // Largest first; overlapping duplicates (img inside picture) are dropped.
    out.sort((a, b) => b.width * b.height - a.width * a.height);
    const kept = [];
    for (const r of out) {
      const dup = kept.some((k) => r.x >= k.x - 2 && r.y >= k.y - 2 && r.x + r.width <= k.x + k.width + 2 && r.y + r.height <= k.y + k.height + 2);
      if (!dup) kept.push(r);
      if (kept.length >= 40) break;
    }
    return kept;
  }

  function scanScreenshotRegions(opts = {}) {
    if (opts.known) R.setKnownValues(opts.known);
    const regions = [];
    // 1. Sensitive VALUES inside visible text: black out just those characters.
    const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const v = node.nodeValue;
        if (!v || v.trim().length < 3) return NodeFilter.FILTER_REJECT;
        const p = node.parentElement;
        if (!p || p.closest('script,style,noscript,[data-stelee]')) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    let node;
    let visited = 0;
    while ((node = walker.nextNode()) && visited++ < 20000) {
      const spans = R.findSensitiveSpans(node.nodeValue);
      if (!spans.length) continue;
      for (const s of spans) {
        const range = document.createRange();
        range.setStart(node, s.start);
        range.setEnd(node, s.end);
        for (const r of range.getClientRects()) {
          if (inViewport(r)) regions.push({ x: r.x, y: r.y, width: r.width, height: r.height, type: s.type, risk: s.risk, source: 'dom-text', text: R.maskPreview(node.nodeValue.slice(s.start, s.end)) });
        }
      }
    }
    // 2. Form fields: a sensitive field is masked whole (password dots are
    //    never text, so they need this); any other field is masked only if
    //    its typed value itself looks sensitive.
    for (const el of [...formFields(), ...document.querySelectorAll('[contenteditable="true"],[contenteditable=""]')]) {
      const r = el.getBoundingClientRect();
      if (!inViewport(r)) continue;
      const cls = R.classifyField(describeField(el));
      const value = el.isContentEditable ? el.textContent : el.value;
      if (cls.risk !== R.RISK.SAFE) {
        if (value || cls.risk === R.RISK.HIGH_RISK) regions.push({ x: r.x, y: r.y, width: r.width, height: r.height, type: cls.type, risk: cls.risk, source: 'field', text: '[field]' });
      } else if (value && R.findSensitiveSpans(value).length) {
        regions.push({ x: r.x, y: r.y, width: r.width, height: r.height, type: 'FIELD_VALUE', risk: R.RISK.SENSITIVE, source: 'field-value', text: '[field value]' });
      }
    }
    return { regions, media: mediaRects(), viewportWidth: innerWidth, viewportHeight: innerHeight };
  }

  // ---------------------------------------------------------------------
  // Live cursor + narration (shown while the agent works). Lives in a closed
  // shadow root created from this isolated world, so page scripts can't read
  // the narration text.
  // ---------------------------------------------------------------------

  function overlay() {
    if (root.__steleeOverlay && root.__steleeOverlay.host.isConnected) return root.__steleeOverlay;
    const host = document.createElement('div');
    host.setAttribute('data-stelee', 'overlay');
    host.style.cssText = 'position:fixed;inset:0;z-index:2147483647;pointer-events:none;';
    const shadow = host.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = `
      .cursor{position:fixed;left:0;top:0;width:22px;height:22px;transition:transform .45s cubic-bezier(.2,.8,.2,1);will-change:transform;filter:drop-shadow(0 2px 3px rgba(0,0,0,.35));}
      .ring{position:fixed;width:34px;height:34px;margin:-17px 0 0 -17px;border:3px solid #7c3aed;border-radius:50%;opacity:0;}
      .ring.go{animation:ping .5s ease-out;}
      @keyframes ping{from{opacity:.9;transform:scale(.4)}to{opacity:0;transform:scale(1.6)}}
      .bubble{position:fixed;left:50%;bottom:18px;transform:translateX(-50%);max-width:min(560px,90vw);background:#111;color:#fff;
        font:13px/1.4 system-ui,sans-serif;padding:8px 12px;border-radius:10px;box-shadow:0 6px 20px rgba(0,0,0,.3);opacity:0;transition:opacity .25s;}
      .bubble b{color:#c4b5fd;font-weight:600;margin-right:6px;}
      .bubble.show{opacity:.94;}`;
    const cursor = document.createElement('div');
    cursor.className = 'cursor';
    cursor.innerHTML = '<svg viewBox="0 0 24 24" width="22" height="22"><path d="M3 2l7.5 19 2.6-7.9L21 10.5z" fill="#7c3aed" stroke="#fff" stroke-width="1.5" stroke-linejoin="round"/></svg>';
    cursor.style.transform = `translate(${innerWidth / 2}px, ${innerHeight / 2}px)`;
    const ring = document.createElement('div');
    ring.className = 'ring';
    const bubble = document.createElement('div');
    bubble.className = 'bubble';
    shadow.append(style, cursor, ring, bubble);
    document.documentElement.appendChild(host);
    root.__steleeOverlay = { host, cursor, ring, bubble };
    return root.__steleeOverlay;
  }

  /** Glides the cursor to (x, y) in viewport px; resolves when it arrives. */
  function moveCursor(x, y, click) {
    const o = overlay();
    o.cursor.style.transform = `translate(${x - 3}px, ${y - 2}px)`;
    return new Promise((resolve) => setTimeout(() => {
      if (click) {
        o.ring.style.left = `${x}px`;
        o.ring.style.top = `${y}px`;
        o.ring.classList.remove('go');
        void o.ring.offsetWidth;
        o.ring.classList.add('go');
      }
      resolve(true);
    }, 470));
  }

  function narrate(text) {
    const o = overlay();
    o.bubble.textContent = '';
    if (!text) { o.bubble.classList.remove('show'); return true; }
    const b = document.createElement('b');
    b.textContent = 'Stelee';
    o.bubble.append(b, document.createTextNode(String(text).slice(0, 220)));
    o.bubble.classList.add('show');
    return true;
  }

  function removeOverlay() {
    if (root.__steleeOverlay) root.__steleeOverlay.host.remove();
    root.__steleeOverlay = null;
    return true;
  }

  // ---------------------------------------------------------------------
  // Watchers: a stable CSS path for an element, and reading it back later.
  // ---------------------------------------------------------------------

  function cssPath(el) {
    if (!(el instanceof Element)) return null;
    const parts = [];
    let cur = el;
    while (cur && cur.nodeType === 1 && cur !== document.documentElement) {
      if (cur.id && /^[A-Za-z][\w-]*$/.test(cur.id) && document.querySelectorAll(`#${cur.id}`).length === 1) {
        parts.unshift(`#${cur.id}`);
        break;
      }
      let sel = cur.tagName.toLowerCase();
      const parent = cur.parentElement;
      if (parent) {
        const same = Array.from(parent.children).filter((c) => c.tagName === cur.tagName);
        if (same.length > 1) sel += `:nth-of-type(${same.indexOf(cur) + 1})`;
      }
      parts.unshift(sel);
      cur = parent;
    }
    return parts.join(' > ');
  }

  function readWatched(selector) {
    if (!selector) return { found: true, text: clean(document.body ? document.body.innerText : '', 5000) };
    const el = document.querySelector(selector);
    return el ? { found: true, text: clean(el.innerText || el.textContent, 2000) } : { found: false, text: '' };
  }

  root.SteleePage = Object.freeze({
    labelFor, describeField, scanFields, fillFields, toggleHighlight, scanScreenshotRegions,
    moveCursor, narrate, removeOverlay, cssPath, readWatched,
  });
})(globalThis);

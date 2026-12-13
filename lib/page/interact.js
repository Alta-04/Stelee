/*
 * Page-side helpers for Teach mode and Read aloud, injected after
 * lib/rules.js and lib/page/pageTools.js into the extension's isolated world:
 *
 *   SteleeTeach.start() / stop()  — records your clicks, typing, dropdown
 *       choices and Enter presses as replayable steps. Sensitive fields
 *       (passwords, OTPs, card numbers…) are never recorded.
 *   SteleeRead.outline() / focus(i) / activate(i) / clear()  — a reading
 *       order of the page (headings, landmarks, text, links, buttons, fields)
 *       for listening to it and moving through it by keyboard.
 *
 * Nothing here sends page content anywhere except to the extension itself.
 */
(function (root) {
  'use strict';
  if (root.SteleeTeach) return;
  const R = root.SteleeRules;
  const P = root.SteleePage;

  const clean = (t, max = 160) => String(t || '').replace(/\s+/g, ' ').trim().slice(0, max);
  const TEXT_INPUTS = new Set(['text', 'email', 'search', 'tel', 'url', 'number', 'password', 'date', 'datetime-local', 'month', 'week', 'time', '']);

  function isTextField(el) {
    if (!el || !el.tagName) return false;
    if (el.tagName === 'TEXTAREA') return true;
    return el.tagName === 'INPUT' && TEXT_INPUTS.has((el.getAttribute('type') || '').toLowerCase());
  }

  /** Close to the accessible name Chrome computes, so replays find the element again. */
  function accName(el) {
    const aria = clean(el.getAttribute('aria-label'));
    if (aria) return aria;
    const by = el.getAttribute('aria-labelledby');
    if (by) {
      const t = clean(by.split(/\s+/).map((id) => document.getElementById(id)).filter(Boolean).map((n) => n.textContent).join(' '));
      if (t) return t;
    }
    if (/^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName)) {
      const type = (el.getAttribute('type') || '').toLowerCase();
      if (['submit', 'button', 'reset'].includes(type)) return clean(el.value || type);
      return P.labelFor(el);
    }
    if (el.tagName === 'IMG') return clean(el.getAttribute('alt'));
    const text = clean(el.innerText || el.textContent);
    if (text) return text;
    const img = el.querySelector && el.querySelector('img[alt]');
    return clean(el.getAttribute('title') || (img && img.getAttribute('alt')) || el.getAttribute('placeholder') || '');
  }

  function roleOf(el) {
    const explicit = (el.getAttribute('role') || '').trim().split(/\s+/)[0];
    if (explicit) return explicit;
    const tag = el.tagName;
    const type = (el.getAttribute('type') || '').toLowerCase();
    if (tag === 'A') return el.hasAttribute('href') ? 'link' : '';
    if (tag === 'BUTTON' || tag === 'SUMMARY') return 'button';
    if (tag === 'SELECT') return el.multiple ? 'listbox' : 'combobox';
    if (tag === 'TEXTAREA') return 'textbox';
    if (/^H[1-6]$/.test(tag)) return 'heading';
    if (tag === 'IMG') return 'img';
    if (tag === 'INPUT') {
      if (type === 'checkbox' || type === 'radio') return type;
      if (['submit', 'button', 'reset', 'image'].includes(type)) return 'button';
      if (type === 'search') return 'searchbox';
      if (type === 'range') return 'slider';
      if (type === 'number') return 'spinbutton';
      return 'textbox';
    }
    return '';
  }

  function descriptor(el) {
    const href = el.tagName === 'A' && el.href && /^https?:/i.test(el.href) ? el.href : '';
    return { name: accName(el).slice(0, 120), role: roleOf(el), tag: el.tagName.toLowerCase(), href };
  }

  function isSensitive(el) {
    if (!/^(INPUT|TEXTAREA)$/.test(el.tagName)) return false;
    if ((el.getAttribute('type') || '').toLowerCase() === 'password') return true;
    try { return R.classifyField(P.describeField(el)).risk === R.RISK.HIGH_RISK; } catch { return false; }
  }

  // ---------------------------------------------------------------------
  // Teach mode
  // ---------------------------------------------------------------------

  const CLICKABLE = 'a[href],button,input,select,textarea,summary,[role=button],[role=link],[role=tab],[role=menuitem],[role=menuitemcheckbox],[role=menuitemradio],[role=checkbox],[role=radio],[role=switch],[role=option],[role=treeitem],[onclick]';
  let teaching = false;
  let badgeHost = null;
  const lastTyped = new WeakMap();

  function send(event) {
    try { chrome.runtime.sendMessage({ type: 'TEACH_EVENT', event }); } catch { /* extension reloaded */ }
  }

  function fromBadge(e) {
    return badgeHost && e.composedPath().includes(badgeHost);
  }

  function clickTarget(start) {
    let el = start && start.nodeType === 1 ? start : start && start.parentElement;
    if (!el) return null;
    const hit = el.closest(CLICKABLE);
    if (hit) return hit;
    // Clickable <div>s: walk up a few levels looking for a pointer cursor.
    for (let cur = el, i = 0; cur && cur !== document.body && i < 6; cur = cur.parentElement, i++) {
      if (getComputedStyle(cur).cursor === 'pointer') return cur;
    }
    return null;
  }

  function recordTyping(el) {
    if (!isTextField(el)) return;
    const value = el.value || '';
    if (lastTyped.get(el) === value) return;
    lastTyped.set(el, value);
    const sensitive = isSensitive(el);
    send({ kind: 'type', target: descriptor(el), text: sensitive ? '' : value.slice(0, 2000), sensitive });
  }

  function onClick(e) {
    if (!e.isTrusted || fromBadge(e)) return;
    const el = clickTarget(e.target);
    if (!el) return;
    if (el.tagName === 'LABEL' || isTextField(el) || el.tagName === 'SELECT' || el.isContentEditable) return; // focus only / handled by change
    send({ kind: 'click', target: descriptor(el) });
  }

  function onChange(e) {
    if (!e.isTrusted || fromBadge(e)) return;
    const el = e.target;
    if (el.tagName === 'SELECT') {
      const opt = el.selectedOptions && el.selectedOptions[0];
      send({ kind: 'select', target: descriptor(el), option: clean(opt ? opt.textContent : el.value, 200) });
    } else {
      recordTyping(el);
    }
  }

  function onKeyDown(e) {
    if (!e.isTrusted || fromBadge(e) || e.key !== 'Enter' || e.isComposing) return;
    const el = e.target;
    if (!el || el.tagName === 'TEXTAREA' || !isTextField(el)) return;
    recordTyping(el); // the value is committed by Enter: record it before the key
    send({ kind: 'key', key: 'Enter', target: descriptor(el) });
  }

  function showBadge() {
    if (badgeHost) return;
    badgeHost = document.createElement('div');
    badgeHost.style.cssText = 'position:fixed;left:12px;bottom:12px;z-index:2147483647;pointer-events:none;';
    const shadow = badgeHost.attachShadow({ mode: 'closed' });
    const box = document.createElement('div');
    box.style.cssText = 'font:600 12px/1.2 -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;background:#0b0b0b;color:#fafaf9;padding:8px 12px;border:1px solid #fafaf9;box-shadow:0 0 0 1px #0b0b0b;display:flex;gap:8px;align-items:center;';
    const dot = document.createElement('span');
    dot.style.cssText = 'width:8px;height:8px;background:#fafaf9;display:inline-block;';
    box.append(dot, document.createTextNode('Stelee is recording your steps'));
    shadow.append(box);
    (document.body || document.documentElement).append(badgeHost);
  }

  const Teach = {
    start() {
      if (teaching) return true;
      teaching = true;
      document.addEventListener('click', onClick, true);
      document.addEventListener('change', onChange, true);
      document.addEventListener('keydown', onKeyDown, true);
      showBadge();
      return true;
    },
    stop() {
      teaching = false;
      document.removeEventListener('click', onClick, true);
      document.removeEventListener('change', onChange, true);
      document.removeEventListener('keydown', onKeyDown, true);
      if (badgeHost) { badgeHost.remove(); badgeHost = null; }
      return true;
    },
  };

  // ---------------------------------------------------------------------
  // Read aloud
  // ---------------------------------------------------------------------

  const LANDMARKS = { MAIN: 'main', NAV: 'navigation', ASIDE: 'complementary', FORM: 'form', SEARCH: 'search' };
  const LANDMARK_ROLES = new Set(['main', 'navigation', 'complementary', 'banner', 'contentinfo', 'search', 'form', 'region']);
  const TEXT_BLOCKS = new Set(['P', 'LI', 'BLOCKQUOTE', 'DD', 'DT', 'FIGCAPTION', 'CAPTION', 'TD', 'TH', 'PRE', 'LEGEND']);
  let readEls = [];
  let focusHost = null;

  function hidden(el) {
    if (el.getAttribute('aria-hidden') === 'true' || el.hidden) return true;
    const s = getComputedStyle(el);
    return s.display === 'none' || s.visibility === 'hidden';
  }

  function fieldInfo(el) {
    const type = (el.getAttribute('type') || '').toLowerCase();
    const role = roleOf(el);
    let state = '';
    if (type === 'checkbox' || type === 'radio') state = el.checked ? 'checked' : 'not checked';
    else if (el.tagName === 'SELECT') state = clean(el.selectedOptions && el.selectedOptions[0] ? el.selectedOptions[0].textContent : '', 80);
    else if (isSensitive(el)) state = el.value ? 'filled' : 'empty'; // never read secrets aloud
    else state = el.value ? clean(el.value, 120) : 'empty';
    if (el.disabled) state = `${state}, unavailable`;
    if (el.required) state = `${state}, required`;
    return { role: role === 'textbox' ? 'edit text' : role, state };
  }

  function outline() {
    readEls = [];
    const items = [];
    let lastBlock = null; // text blocks never nest here, and the walk is in document order
    const push = (el, item) => {
      if (items.length >= 1500) return;
      readEls.push(el);
      items.push({ i: items.length, ...item });
    };
    const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_ELEMENT, {
      acceptNode(n) {
        if (/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|SVG|CANVAS|IFRAME)$/.test(n.tagName) || n === badgeHost || n === focusHost) return NodeFilter.FILTER_REJECT;
        return hidden(n) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT;
      },
    });
    for (let el = walker.currentNode; el && items.length < 1500; el = walker.nextNode()) {
      if (el.nodeType !== 1) continue;
      const tag = el.tagName;
      const role = (el.getAttribute('role') || '').trim().split(/\s+/)[0];
      const inText = Boolean(lastBlock && lastBlock.contains(el));
      if (/^H[1-6]$/.test(tag) || role === 'heading') {
        const text = clean(el.innerText, 300);
        if (text) push(el, { kind: 'heading', level: Number(el.getAttribute('aria-level')) || Number(tag[1]) || 2, role: 'heading', text });
      } else if (LANDMARKS[tag] || LANDMARK_ROLES.has(role) || (tag === 'HEADER' && el.parentElement === document.body) || (tag === 'FOOTER' && el.parentElement === document.body)) {
        const r = role || LANDMARKS[tag] || (tag === 'HEADER' ? 'banner' : 'contentinfo');
        if (tag === 'FORM' && !el.getAttribute('aria-label') && !el.getAttribute('aria-labelledby') && !role) continue;
        push(el, { kind: 'landmark', role: r, text: clean(el.getAttribute('aria-label') || '', 120) });
      } else if (tag === 'A' && el.hasAttribute('href')) {
        const text = accName(el);
        if (text) push(el, { kind: 'link', role: 'link', text, inText });
      } else if (tag === 'BUTTON' || role === 'button' || (tag === 'INPUT' && ['submit', 'button', 'reset'].includes((el.getAttribute('type') || '').toLowerCase())) || tag === 'SUMMARY') {
        const text = accName(el);
        if (text) push(el, { kind: 'button', role: 'button', text, inText });
      } else if (/^(INPUT|SELECT|TEXTAREA)$/.test(tag) && (el.getAttribute('type') || '').toLowerCase() !== 'hidden') {
        const info = fieldInfo(el);
        push(el, { kind: 'field', role: info.role, text: accName(el) || info.role, state: info.state });
      } else if (tag === 'IMG') {
        const alt = clean(el.getAttribute('alt'), 200);
        if (alt) push(el, { kind: 'image', role: 'image', text: alt, inText });
      } else if (TEXT_BLOCKS.has(tag) && !inText) {
        const text = clean(el.innerText, 600);
        if (text && text.length > 1) { lastBlock = el; push(el, { kind: 'text', role: 'text', text }); }
      }
    }
    return { title: clean(document.title, 200), url: location.href, items };
  }

  function element(i) {
    const el = readEls[i];
    return el && el.isConnected ? el : null;
  }

  function drawFocus(el) {
    if (!focusHost) {
      focusHost = document.createElement('div');
      focusHost.style.cssText = 'position:absolute;left:0;top:0;width:0;height:0;z-index:2147483646;pointer-events:none;';
      const shadow = focusHost.attachShadow({ mode: 'open' });
      const ring = document.createElement('div');
      ring.style.cssText = 'position:absolute;border:3px solid #0b0b0b;box-shadow:0 0 0 2px #fafaf9, inset 0 0 0 2px #fafaf9;transition:all .12s ease-out;';
      shadow.append(ring);
      document.documentElement.append(focusHost);
    }
    const ring = focusHost.shadowRoot.firstChild;
    const r = el.getBoundingClientRect();
    ring.style.left = `${r.left + scrollX - 5}px`;
    ring.style.top = `${r.top + scrollY - 5}px`;
    ring.style.width = `${Math.max(8, r.width + 10)}px`;
    ring.style.height = `${Math.max(8, r.height + 10)}px`;
  }

  const Read = {
    outline,
    focus(i) {
      const el = element(i);
      if (!el) return { ok: false, stale: true };
      el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
      drawFocus(el);
      return { ok: true };
    },
    activate(i) {
      const el = element(i);
      if (!el) return { ok: false, stale: true };
      el.scrollIntoView({ block: 'center', behavior: 'instant' });
      drawFocus(el);
      if (isTextField(el) || el.tagName === 'SELECT') { el.focus(); return { ok: true, note: 'focused' }; }
      el.focus({ preventScroll: true });
      el.click();
      return { ok: true, note: 'activated' };
    },
    clear() {
      if (focusHost) { focusHost.remove(); focusHost = null; }
      return true;
    },
  };

  root.SteleeTeach = Object.freeze(Teach);
  root.SteleeRead = Object.freeze(Read);
})(globalThis);

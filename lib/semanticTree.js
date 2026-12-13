// Builds a semantic tree of a page from raw CDP output
// (DOMSnapshot.captureSnapshot + Accessibility.getFullAXTree) and renders it
// as text.
//
// Adapted from the DOM service of Web-Use (https://github.com/Jeomon/Web-Use),
// Copyright (c) 2025 CursorTouch, MIT License; see THIRD_PARTY_NOTICES.md.
// Changes for Stelee: JavaScript port, cross-site iframes, shadow DOM,
// lossless/compact presets, de-duplication and redaction hooks.
//
// Two presets:
//   lossless — keeps every rendered element (for inspecting a page)
//   compact  — interactive + informative elements near the viewport, with
//              de-duplication (for feeding an LLM step after step)
//
// The builder is pure: it never redacts. lib/redaction.js#redactNodes runs
// over the returned nodes before anything is rendered for a model.
//
// Coordinates: every boundingBox/center is in MAIN-DOCUMENT CSS pixels
// (i.e. including the main frame's scroll offset). Same-process iframes
// are folded in by offsetting their nodes by the iframe's content box.

import { COMPUTED_STYLES } from './capture.js';

export const INTERACTIVE_ROLES = new Set([
  'button', 'link', 'checkbox', 'radio', 'textbox', 'combobox', 'listbox',
  'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'tab', 'treeitem',
  'slider', 'spinbutton', 'searchbox', 'switch', 'gridcell',
  'columnheader', 'rowheader',
]);

export const INTERACTIVE_TAGS = new Set([
  'a', 'button', 'input', 'select', 'textarea', 'option',
  'summary', 'menuitem', 'embed', 'object', 'video', 'audio',
]);

export const INFORMATIVE_ROLES = new Set([
  'heading', 'article', 'note', 'paragraph', 'status', 'alert', 'log',
  'term', 'definition', 'region', 'tooltip', 'text', 'contentinfo',
]);

export const INFORMATIVE_TAGS = new Set([
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'label', 'code', 'pre', 'th', 'td',
  'article', 'dt', 'dd', 'img', 'li', 'figcaption', 'caption', 'blockquote', 'legend',
]);

const INLINE_ELEMENTS = new Set([
  'span', 'em', 'strong', 'b', 'i', 'small', 'abbr', 'code', 'mark', 'sub',
  'sup', 'cite', 'q', 'u', 's', 'del', 'ins', 'time', 'kbd', 'var', 'samp', 'a', 'label',
]);

const EXCLUDED_TAGS = new Set(['style', 'script', 'noscript', 'link', 'meta', 'head', 'br', 'hr', 'template']);

const STRUCTURAL_CONTAINER_TAGS = new Set([
  'nav', 'header', 'footer', 'main', 'section', 'article', 'form', 'ul', 'ol',
  'aside', 'dialog', 'fieldset', 'details', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'iframe',
]);

// Attributes worth showing in 'safe' mode (id/class/href/role/name/value are
// rendered separately and so are left out here).
export const SAFE_ATTRIBUTES = new Set([
  'type', 'placeholder', 'alt', 'title', 'aria-placeholder', 'aria-autocomplete',
  'required', 'aria-required', 'aria-invalid', 'aria-haspopup', 'aria-current',
  'pattern', 'min', 'max', 'minlength', 'maxlength', 'step', 'accept', 'multiple',
  'inputmode', 'autocomplete', 'contenteditable', 'data-testid', 'data-qa', 'data-cy',
  'tabindex', 'target', 'download',
]);
const NEVER_RENDER_ATTRS = new Set(['id', 'class', 'href', 'style', 'role', 'value', 'aria-label', 'name']);

const [D, V, O, C, OY, P] = COMPUTED_STYLES.map((_, i) => i);
const MARK_HOST_ID = '__stelee_marks';

export const PRESETS = {
  lossless: {
    lossless: true, viewportOnly: false, viewportMargin: 200, minSize: 0, dedupeByName: false,
    attrMode: 'all', includeHidden: false, includeUnnamed: true, maxText: 200,
  },
  compact: {
    lossless: false, viewportOnly: true, viewportMargin: 300, minSize: 2, dedupeByName: true,
    attrMode: 'none', includeHidden: false, includeUnnamed: false, maxText: 80,
  },
};

export function defaultOptions() {
  return { ...PRESETS.lossless };
}

export class DOMNode {
  constructor(props) {
    this.tag = '';
    this.role = '';
    this.elementType = 'structural';
    this.name = null;
    this.content = null;
    this.value = null;
    this.states = [];
    this.boundingBox = null;
    this.center = null;
    this.attributes = {};
    this.interactiveId = null;
    this.backendNodeId = null;
    this.sessionId = null; // CDP session of a cross-site iframe (null = the page itself)
    this.href = null;
    this.hidden = false;
    this.inViewport = true;
    this.frameDepth = 0;
    this.field = null; // { label, type, name, id, placeholder, autocomplete } for form controls
    this.children = [];
    Object.assign(this, props);
  }
  addChild(c) { this.children.push(c); }
}

function rare(data) {
  // RareStringData / RareIntegerData -> Map(nodeIndex -> value), RareBooleanData -> Set
  if (!data || !data.index) return null;
  if (!data.value) return new Set(data.index);
  const m = new Map();
  data.index.forEach((ni, i) => m.set(ni, data.value[i]));
  return m;
}

function axProps(axNode) {
  const props = {};
  for (const p of axNode.properties || []) props[p.name] = p.value ? p.value.value : undefined;
  return props;
}

/**
 * @param snapshot   DOMSnapshot.captureSnapshot result
 * @param axNodes    array of AX nodes (main frame + any child frames), or {nodes}
 * @param viewport   { vw, vh, scrollX, scrollY }
 * @param opts       options (see PRESETS); plus optional assignId(backendNodeId) -> number
 */
/** Key of a cross-site frame in opts.externalFrames: the owner <iframe> in its parent session. */
export function frameKey(parentSessionId, ownerBackendNodeId) {
  return `${parentSessionId || 'top'}:${ownerBackendNodeId}`;
}

export function buildSemanticTree(snapshot, axNodes, viewport, opts = {}) {
  const options = { ...defaultOptions(), ...opts };
  const root = new DOMNode({ tag: 'document', role: 'document' });
  const interactive = [];
  const informative = [];
  const scrollable = [];
  const offscreen = { above: 0, below: 0 };
  let nextSeqId = 0;
  const assignId = options.assignId || (() => nextSeqId++);
  let frameCount = 0;

  // One context per CDP session: backend node ids are only unique within a
  // renderer, so cross-site iframes (own session) get their own maps.
  function makeContext(snap, ax, sessionId, isTop) {
    const strings = snap.strings || [];
    const axMap = new Map();
    for (const n of (Array.isArray(ax) ? ax : (ax && ax.nodes) || [])) {
      if (n.ignored || !n.backendDOMNodeId) continue;
      axMap.set(n.backendDOMNodeId, {
        role: (n.role && n.role.value) || '',
        name: (n.name && n.name.value) || '',
        value: n.value ? n.value.value : undefined,
        props: axProps(n),
      });
    }
    return {
      docs: snap.documents || [],
      str: (i) => (typeof i === 'number' && i >= 0 && i < strings.length ? strings[i] : ''),
      axMap,
      visitedDocs: new Set(),
      sessionId: sessionId || null,
      isTop,
    };
  }

  const { vw, vh, scrollX = 0, scrollY = 0 } = viewport;
  const margin = options.viewportMargin ?? 200;
  const externalFrames = options.externalFrames || null; // Map(frameKey(sessionId, ownerBackendNodeId) -> frame)

  function processDocument(docIndex, offsetX, offsetY, attachTo, frameDepth, ctx) {
    const { docs, str, axMap, visitedDocs, sessionId } = ctx;
    if (visitedDocs.has(docIndex) || !docs[docIndex]) return;
    visitedDocs.add(docIndex);
    frameCount++;
    const doc = docs[docIndex];
    const nodes = doc.nodes || {};
    const layout = doc.layout || {};
    const names = nodes.nodeName || [];
    const types = nodes.nodeType || [];
    const parents = nodes.parentIndex || [];
    const backend = nodes.backendNodeId || [];
    const attrsRaw = nodes.attributes || [];
    const values = nodes.nodeValue || [];
    const clickable = new Set((nodes.isClickable && nodes.isClickable.index) || []);
    const inputValue = rare(nodes.inputValue) || new Map();
    const inputChecked = rare(nodes.inputChecked) || new Set();
    const optionSelected = rare(nodes.optionSelected) || new Set();
    const contentDoc = rare(nodes.contentDocumentIndex) || new Map();
    const bounds = layout.bounds || [];
    const styles = layout.styles || [];
    const clientRects = layout.clientRects || [];
    const baseURL = str(doc.baseURL) || str(doc.documentURL);
    const absolute = (href) => { try { return new URL(href, baseURL).href; } catch { return href; } };
    const docScrollX = docIndex === 0 && ctx.isTop ? 0 : (doc.scrollOffsetX || 0);
    const docScrollY = docIndex === 0 && ctx.isTop ? 0 : (doc.scrollOffsetY || 0);

    const tagOf = (ni) => str(names[ni]).toLowerCase();
    const layoutOf = new Map();
    (layout.nodeIndex || []).forEach((ni, li) => layoutOf.set(ni, li));
    const style = (li, si) => { const row = styles[li]; return row && si < row.length ? str(row[si]) : ''; };

    const children = new Map();
    parents.forEach((p, i) => { if (p >= 0) { if (!children.has(p)) children.set(p, []); children.get(p).push(i); } });

    const textCache = new Map();
    function inlineText(ni, depth = 0) {
      if (textCache.has(ni)) return textCache.get(ni);
      const parts = [];
      for (const c of children.get(ni) || []) {
        if (types[c] === 3) {
          const t = str(values[c]).trim();
          if (t) parts.push(t);
        } else if (types[c] === 1 && depth < 6 && INLINE_ELEMENTS.has(tagOf(c))) {
          const t = inlineText(c, depth + 1);
          if (t) parts.push(t);
        }
      }
      const out = parts.join(' ').replace(/\s+/g, ' ');
      textCache.set(ni, out);
      return out;
    }

    function attrsOf(ni) {
      const raw = attrsRaw[ni] || [];
      const out = {};
      for (let j = 0; j + 1 < raw.length; j += 2) out[str(raw[j])] = str(raw[j + 1]);
      return out;
    }

    function parentElement(ni) {
      let p = parents[ni];
      while (p >= 0 && types[p] !== 1) p = parents[p]; // skip shadow roots / fragments
      return p;
    }

    const local = new Map(); // ni -> DOMNode created in this document
    const iframeHosts = []; // [childDocIndex, node, offsetX, offsetY]
    const externalHosts = []; // [frame, node, offsetX, offsetY]

    for (let ni = 0; ni < names.length; ni++) {
      if (types[ni] !== 1) continue;
      const tag = tagOf(ni);
      if (!tag || EXCLUDED_TAGS.has(tag)) continue;
      const li = layoutOf.get(ni);
      if (li === undefined) continue;
      const rect = bounds[li];
      if (!rect || rect.length < 4) continue;
      const attrs = attrsOf(ni);
      if (attrs.id === MARK_HOST_ID || attrs['data-stelee'] !== undefined) continue;

      const x = rect[0] - docScrollX + offsetX;
      const y = rect[1] - docScrollY + offsetY;
      const w = rect[2];
      const h = rect[3];
      const display = style(li, D);
      const visibility = style(li, V);
      const opacity = parseFloat(style(li, O) || '1');
      const hidden = display === 'none' || visibility === 'hidden' || opacity <= 0 || attrs['aria-hidden'] === 'true';
      if (hidden && !options.includeHidden) continue;

      const position = style(li, P);
      const fixed = position === 'fixed' || position === 'sticky';
      const vy = y - scrollY;
      const vx = x - scrollX;
      const inViewport = vy + h > 0 && vy < vh && vx + w > 0 && vx < vw;
      const nearViewport = vy + h > -margin && vy < vh + margin && vx + w > -margin && vx < vw + margin;

      const bid = backend[ni];
      const ax = axMap.get(bid) || { role: '', name: '', props: {} };
      const role = ax.role && ax.role !== 'generic' && ax.role !== 'none' ? ax.role : (attrs.role || tag);
      const cursor = style(li, C);
      const pe = parentElement(ni);
      const parentCursor = pe >= 0 && layoutOf.has(pe) ? style(layoutOf.get(pe), C) : '';
      const ownPointer = cursor === 'pointer' && parentCursor !== 'pointer';
      const inputType = tag === 'input' ? (attrs.type || 'text').toLowerCase() : '';

      const isFormControl = tag === 'input' || tag === 'select' || tag === 'textarea';
      // A <label> only forwards clicks to its control, which is listed itself.
      const isLabel = tag === 'label' && !('onclick' in attrs) && !attrs.role;
      const isInteractive = !isLabel && (
        (INTERACTIVE_TAGS.has(tag) && !(tag === 'input' && inputType === 'hidden'))
        || INTERACTIVE_ROLES.has(ax.role)
        || ownPointer
        || clickable.has(ni)
        || Boolean(ax.props.editable)
        || 'onclick' in attrs
        || ('href' in attrs && tag === 'a')
        || ['true', '', 'plaintext-only'].includes(attrs.contenteditable)
        || (attrs.tabindex !== undefined && attrs.tabindex !== '-1' && attrs.tabindex !== '')
      );
      const tooSmall = options.minSize > 0 && (w < options.minSize || h < options.minSize);
      const isScrollable = ['auto', 'scroll', 'overlay'].includes(style(li, OY)) && h >= vh * 0.3;
      const innerText = inlineText(ni);
      const name = ax.name || attrs['aria-label'] || attrs.title || attrs.alt || attrs.placeholder || innerText || '';
      const childDoc = contentDoc.get(ni);

      const states = [];
      const p = ax.props;
      if (inputChecked.has(ni) || p.checked === 'true' || p.checked === true) states.push('checked');
      else if (p.checked === 'mixed') states.push('mixed');
      if (optionSelected.has(ni) || p.selected === true) states.push('selected');
      if (p.expanded === true) states.push('expanded'); else if (p.expanded === false) states.push('collapsed');
      if (p.pressed === 'true' || p.pressed === true) states.push('pressed');
      if (p.disabled === true || 'disabled' in attrs) states.push('disabled');
      if (p.required === true || 'required' in attrs) states.push('required');
      if (p.focused === true) states.push('focused');

      const box = { left: Math.round(x), top: Math.round(y), width: Math.round(w), height: Math.round(h) };
      const center = { x: Math.round(x + w / 2), y: Math.round(y + h / 2) };
      const common = { tag, role, attributes: attrs, backendNodeId: bid, sessionId, hidden, inViewport, frameDepth, boundingBox: box, center, states };

      let node = null;
      if (isInteractive && !tooSmall) {
        if (options.viewportOnly && !nearViewport && !fixed) {
          if (vy < 0) offscreen.above++; else offscreen.below++;
          // fall through: not added
        } else {
          let value = null;
          let field = null;
          if (['input', 'textarea', 'select'].includes(tag) || ax.props.editable) {
            field = {
              label: ax.name || '', type: inputType || tag, name: attrs.name || '', id: attrs.id || '',
              placeholder: attrs.placeholder || '', autocomplete: attrs.autocomplete || '', ariaLabel: attrs['aria-label'] || '',
            };
            if (inputType === 'password') value = null; // never even stored
            else if (tag === 'select') value = ax.value != null ? String(ax.value) : null;
            else if (inputValue.has(ni)) value = str(inputValue.get(ni));
            else if (ax.value != null && ax.props.editable) value = String(ax.value);
            if (inputType === 'checkbox' || inputType === 'radio' || inputType === 'submit' || inputType === 'button') value = null;
            if (inputType === 'password' && (inputValue.has(ni) && str(inputValue.get(ni)))) states.push('filled');
          }
          let dominated = false;
          if (options.dedupeByName && name && !isFormControl) {
            let cur = pe;
            while (cur >= 0) {
              const anc = local.get(cur);
              if (anc && anc.elementType === 'interactive' && anc.name === name) { dominated = true; break; }
              cur = parentElement(cur);
            }
          }
          if (!dominated) {
            node = new DOMNode({
              ...common, elementType: 'interactive', name: name || '', value, field,
              href: tag === 'a' && attrs.href ? attrs.href : null,
              absHref: tag === 'a' && attrs.href ? absolute(attrs.href) : null,
              interactiveId: assignId(bid, sessionId),
            });
            interactive.push(node);
          }
        }
      } else if (isScrollable) {
        node = new DOMNode({ ...common, elementType: 'scrollable', name });
        scrollable.push(node);
      } else if ((INFORMATIVE_TAGS.has(tag) || INFORMATIVE_ROLES.has(ax.role)) && (ax.name || innerText || options.includeUnnamed)
        && !(isLabel && !options.lossless)) { // compact: the control already carries its label
        if (!options.viewportOnly || nearViewport || fixed) {
          node = new DOMNode({ ...common, elementType: 'informative', content: ax.name || innerText || '' });
          informative.push(node);
        }
      } else if (options.lossless && options.includeUnnamed) {
        // Only the element's own text nodes, so wrappers don't repeat their children's text.
        const ownText = (children.get(ni) || []).filter((c) => types[c] === 3).map((c) => str(values[c]).trim()).filter(Boolean).join(' ');
        node = new DOMNode({ ...common, elementType: 'structural', name: ax.name || attrs['aria-label'] || attrs.title || ownText || null });
      }

      const external = childDoc === undefined && externalFrames && (tag === 'iframe' || tag === 'frame')
        ? externalFrames.get(frameKey(sessionId, bid)) : null;
      if (childDoc !== undefined || external) {
        if (!node) node = new DOMNode({ ...common, elementType: 'structural', name: attrs.title || attrs.name || null });
        const cr = clientRects[li];
        const ox = x + (cr && cr.length >= 2 ? cr[0] : 0);
        const oy = y + (cr && cr.length >= 2 ? cr[1] : 0);
        if (external) externalHosts.push([external, node, ox, oy]); else iframeHosts.push([childDoc, node, ox, oy]);
      }
      if (node) local.set(ni, node);
    }

    // Compact mode: insert structural containers (form, nav, list...) on
    // demand so the tree keeps its shape without every wrapper div.
    const treeNodes = new Map(local);
    if (!options.lossless) {
      for (const ni of Array.from(local.keys())) {
        let cur = parentElement(ni);
        while (cur >= 0 && !treeNodes.has(cur)) {
          const t = tagOf(cur);
          if (STRUCTURAL_CONTAINER_TAGS.has(t)) {
            const a = attrsOf(cur);
            const ax = axMap.get(backend[cur]);
            treeNodes.set(cur, new DOMNode({ tag: t, role: (ax && ax.role) || a.role || t, attributes: a, name: (ax && ax.name) || null, backendNodeId: backend[cur], sessionId, frameDepth }));
          }
          cur = parentElement(cur);
        }
      }
    }

    const ordered = Array.from(treeNodes.keys()).sort((a, b) => a - b);
    for (const ni of ordered) {
      let parentNode = attachTo;
      let cur = parentElement(ni);
      while (cur >= 0) {
        if (treeNodes.has(cur)) { parentNode = treeNodes.get(cur); break; }
        cur = parentElement(cur);
      }
      parentNode.addChild(treeNodes.get(ni));
    }

    for (const [childDoc, hostNode, ox, oy] of iframeHosts) {
      processDocument(childDoc, ox, oy, hostNode, frameDepth + 1, ctx);
    }
    for (const [frame, hostNode, ox, oy] of externalHosts) {
      if (frame.blocked) {
        // e.g. payment fields: deliberately not shown to the agent
        hostNode.name = frame.blocked;
        continue;
      }
      processDocument(0, ox, oy, hostNode, frameDepth + 1, makeContext(frame.snapshot, frame.ax, frame.sessionId, false));
    }
  }

  const top = makeContext(snapshot, axNodes, null, true);
  if (top.docs.length) processDocument(0, 0, 0, root, 0, top);
  if (!options.lossless) pruneEmptyContainers(root);

  return {
    root,
    interactive,
    informative,
    scrollable,
    stats: {
      interactive: interactive.length,
      informative: informative.length,
      scrollable: scrollable.length,
      frames: frameCount,
      offscreenAbove: offscreen.above,
      offscreenBelow: offscreen.below,
    },
  };
}

function pruneEmptyContainers(node) {
  node.children = node.children.filter((c) => {
    pruneEmptyContainers(c);
    return c.elementType !== 'structural' || c.children.length > 0;
  });
  // Collapse chains of single-child structural containers.
  node.children = node.children.map((c) => {
    let cur = c;
    while (cur.elementType === 'structural' && cur.children.length === 1 && cur.children[0].elementType === 'structural' && !cur.name) cur = cur.children[0];
    return cur;
  });
}

// ---- Rendering ----

function selectorFor(node) {
  const a = node.attributes || {};
  const id = a.id ? `#${a.id}` : '';
  const classes = (a.class || '').split(/\s+/).filter(Boolean).slice(0, 2).map((c) => `.${c}`).join('');
  return `${node.tag}${id}${classes}`;
}

function shorten(s, n) {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length <= n ? t : `${t.slice(0, Math.max(0, n - 1)).trimEnd()}…`;
}

const q = (s) => JSON.stringify(s);

function renderAttrs(node, mode, maxText) {
  if (mode === 'none') {
    const t = node.attributes && node.attributes.type;
    return node.tag === 'input' && t && t !== 'text' ? ` type=${t}` : '';
  }
  const parts = [];
  for (const [k, v] of Object.entries(node.displayAttributes || node.attributes || {})) {
    if (NEVER_RENDER_ATTRS.has(k) || k.startsWith('on')) continue;
    if (mode === 'safe' && !SAFE_ATTRIBUTES.has(k)) continue;
    parts.push(v === '' ? k : `${k}=${q(shorten(v, Math.min(60, maxText)))}`);
  }
  return parts.length ? ` {${parts.join(' ')}}` : '';
}

function formatNode(node, opts) {
  const maxText = opts.maxText || 80;
  const sel = selectorFor(node);
  const role = node.role && node.role !== node.tag ? ` [${node.role}]` : '';
  const hidden = node.hidden ? ' (hidden)' : '';
  const states = node.states && node.states.length ? ` [${node.states.join(', ')}]` : '';
  if (node.elementType === 'interactive') {
    const value = node.value != null && node.value !== '' ? ` value=${q(shorten(node.value, maxText))}` : '';
    const href = node.displayHref ?? node.href;
    return `[#${node.interactiveId}] ${sel}${role}${renderAttrs(node, opts.attrMode, maxText)} ${q(shorten(node.name || '', maxText))}${value}${states}${hidden}${href ? `  → ${href}` : ''}`;
  }
  if (node.elementType === 'scrollable') return `${sel}${role} [scrollable] ${q(shorten(node.name || '', maxText))}${hidden}`;
  if (node.elementType === 'informative') return `${sel}${role}${renderAttrs(node, opts.attrMode === 'none' ? 'none' : opts.attrMode, maxText)} ${q(shorten(node.content || '', maxText))}${hidden}`;
  return `${sel}${role}${node.name ? ` ${q(shorten(node.name, maxText))}` : ''}${hidden}`;
}

export function renderTree(root, opts = {}) {
  if (!root) return '';
  const lines = [];
  function walk(node, prefix, isLast) {
    lines.push(`${prefix}${isLast ? '└── ' : '├── '}${formatNode(node, opts)}`);
    const next = prefix + (isLast ? '    ' : '│   ');
    node.children.forEach((c, i) => walk(c, next, i === node.children.length - 1));
  }
  lines.push('document');
  root.children.forEach((c, i) => walk(c, '', i === root.children.length - 1));
  return lines.join('\n');
}

// Redaction of everything Stelee sends to a model: semantic-tree nodes,
// free text (scrape/script output) and URLs. Pure functions — no chrome.*
// APIs — so they're unit-tested directly.
//
// Principle: redact sensitive VALUES, keep LABELS. "Email address" and
// "Forgot password?" stay readable so the agent can still work with forms;
// "jane@example.com", a typed password or a card number never leave.

import './rules.js';

const R = globalThis.SteleeRules;

function pushAll(target, findings, where) {
  for (const f of findings) target.push({ ...f, where });
}

/**
 * Redacts a tree built by buildSemanticTree in place.
 * Sets node.value / name / content / displayHref / displayAttributes to
 * safe versions; node.href keeps the real URL for internal navigation only.
 * -> findings [{ type, risk, preview, where }]
 */
export function redactNodes(root) {
  const findings = [];
  const stack = [root];
  while (stack.length) {
    const node = stack.pop();
    for (const c of node.children || []) stack.push(c);

    if (node.field) {
      const cls = R.classifyField(node.field);
      node.fieldType = cls.type;
      node.fieldRisk = cls.risk;
      const isPassword = String(node.field.type).toLowerCase() === 'password';
      if (isPassword) {
        node.value = null;
      } else if (node.value) {
        if (cls.risk !== R.RISK.SAFE) {
          findings.push({ type: cls.type, risk: cls.risk, preview: R.maskPreview(node.value), where: 'field' });
          node.value = `[REDACTED:${cls.type}]`;
        } else {
          const r = R.redactText(node.value);
          node.value = r.text;
          pushAll(findings, r.findings, 'field');
        }
      }
    }
    if (node.name) {
      const r = R.redactText(node.name);
      node.name = r.text;
      pushAll(findings, r.findings, 'label');
    }
    if (node.content) {
      const r = R.redactText(node.content);
      node.content = r.text;
      pushAll(findings, r.findings, 'text');
    }
    if (node.href) {
      const r = R.redactUrl(node.href);
      node.displayHref = r.url;
      pushAll(findings, r.findings, 'link');
    }
    if (node.attributes && Object.keys(node.attributes).length) {
      const display = {};
      for (const [k, v] of Object.entries(node.attributes)) {
        if (k === 'value' && (node.fieldRisk && node.fieldRisk !== R.RISK.SAFE)) continue;
        if (k === 'value' && node.field && String(node.field.type).toLowerCase() === 'password') continue;
        if (!v) { display[k] = v; continue; }
        const r = /^(?:src|action|data-href|data-url|poster)$/.test(k) ? (() => { const u = R.redactUrl(v); return { text: u.url, findings: u.findings }; })() : R.redactText(v);
        display[k] = r.text;
        pushAll(findings, r.findings, 'attribute');
      }
      node.displayAttributes = display;
    }
  }
  return findings;
}

/** -> { text, findings } */
export function redactText(text) {
  return R.redactText(text);
}

/** -> { url, findings } */
export function redactUrl(url) {
  return R.redactUrl(url);
}

/** Groups findings into a short summary such as "EMAIL ×2, PHONE". */
export function summarizeFindings(findings) {
  const counts = new Map();
  for (const f of findings) counts.set(f.type, (counts.get(f.type) || 0) + 1);
  return Array.from(counts.entries()).map(([t, n]) => (n > 1 ? `${t} ×${n}` : t)).join(', ');
}

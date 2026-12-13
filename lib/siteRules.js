// Per-site rules: where the agent (runs, replays, scheduled recordings and
// "Ask about this page") may act. Pure functions, shared by the service
// worker, the side panel and the settings page.
//
// A rule is a domain: "example.com" covers example.com and every subdomain;
// "*.example.com" covers subdomains only. A blocked site always wins.

export const DEFAULT_SITE_RULES = { mode: 'all', blocked: [], allowed: [] }; // mode: 'all' | 'allowlist'

/** "https://www.Bank.com/login" or "*.bank.com" -> "bank.com" / "*.bank.com"; junk -> null */
export function normalizePattern(raw) {
  let s = String(raw || '').trim().toLowerCase();
  if (!s || s.startsWith('#')) return null;
  const wildcard = s.startsWith('*.');
  if (wildcard) s = s.slice(2);
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, '').replace(/[/?#].*$/, '').replace(/:\d+$/, '').replace(/^www\./, '').replace(/\.$/, '');
  // International names (münchen.de) become the punycode form URLs use.
  if ([...s].some((ch) => ch.charCodeAt(0) > 127)) {
    try { s = new URL(`http://${s}`).hostname; } catch { return null; }
  }
  if (!/^[a-z0-9.-]+$/.test(s) || !s.includes('.') && s !== 'localhost') return null;
  if (s.startsWith('.') || s.includes('..')) return null;
  return wildcard ? `*.${s}` : s;
}

/** Text area (one site per line, or comma-separated) -> unique normalized patterns. */
export function parsePatterns(text) {
  const out = [];
  for (const part of String(text || '').split(/[\n,]+/)) {
    const p = normalizePattern(part);
    if (p && !out.includes(p)) out.push(p);
  }
  return out.slice(0, 500);
}

export function hostOfUrl(url) {
  try {
    const u = new URL(url);
    return /^https?:$/.test(u.protocol) ? u.hostname.toLowerCase().replace(/\.$/, '') : '';
  } catch {
    return '';
  }
}

export function hostMatches(pattern, host) {
  if (!pattern || !host) return false;
  if (pattern.startsWith('*.')) {
    const base = pattern.slice(2);
    return host.endsWith(`.${base}`);
  }
  return host === pattern || host.endsWith(`.${pattern}`);
}

export function sanitizeRules(r) {
  const rules = r && typeof r === 'object' ? r : {};
  return {
    mode: rules.mode === 'allowlist' ? 'allowlist' : 'all',
    blocked: Array.isArray(rules.blocked) ? rules.blocked.map(normalizePattern).filter(Boolean) : [],
    allowed: Array.isArray(rules.allowed) ? rules.allowed.map(normalizePattern).filter(Boolean) : [],
  };
}

/**
 * -> { ok: true } or { ok: false, host, reason }.
 * Non-web pages (about:blank, new tab) are not covered by site rules.
 */
export function siteDecision(rules, url) {
  const host = hostOfUrl(url);
  if (!host) return { ok: true };
  const r = sanitizeRules(rules);
  const blockedBy = r.blocked.find((p) => hostMatches(p, host));
  if (blockedBy) return { ok: false, host, reason: `${host} is on your blocked sites list (${blockedBy})` };
  if (r.mode === 'allowlist' && !r.allowed.some((p) => hostMatches(p, host))) {
    return { ok: false, host, reason: `${host} is not on your allowed sites list` };
  }
  return { ok: true };
}

export class SiteBlockedError extends Error {
  constructor(reason) {
    super(`Stopped: ${reason}. Stelee never acts there. You can change this under Settings → Sites.`);
    this.name = 'SiteBlockedError';
  }
}

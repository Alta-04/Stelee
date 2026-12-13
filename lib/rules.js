/*
 * Stelee sensitive-data rules — the single source of truth.
 *
 * This file is deliberately a plain script (no import/export) that installs
 * `globalThis.SteleeRules`, so the exact same rules load everywhere:
 *   - service worker / side panel:   import './lib/rules.js'   (side effect)
 *   - offscreen document:            <script src="lib/rules.js">
 *   - web pages:                     chrome.scripting.executeScript({ files: ['lib/rules.js'] })
 *   - Node tests:                    await import('../lib/rules.js')
 *
 * Two kinds of detection:
 *   1. classifyField()      — what KIND of form field is this? (from its label,
 *                             name, placeholder, input type and autocomplete).
 *                             Used by autofill, the live highlight demo and
 *                             screenshot field masking.
 *   2. findSensitiveSpans() — which exact characters of a piece of text are a
 *                             sensitive VALUE (an email address, a Luhn-valid
 *                             card number, "OTP is 482913", ...). Used to
 *                             redact text before it reaches a model. Labels
 *                             such as "Email" or "Forgot password?" are left
 *                             alone so the agent can still navigate forms.
 */
(function (root) {
  'use strict';

  const RISK = Object.freeze({ SAFE: 'SAFE', SENSITIVE: 'SENSITIVE', HIGH_RISK: 'HIGH_RISK' });
  const RISK_ORDER = { SAFE: 0, SENSITIVE: 1, HIGH_RISK: 2 };
  const H = RISK.HIGH_RISK;
  const S = RISK.SENSITIVE;
  const OK = RISK.SAFE;

  // ---------------------------------------------------------------------
  // 1. Field classification
  // ---------------------------------------------------------------------

  // Order matters: the first match wins, so more specific rules come first
  // ("Email address" must hit EMAIL before ADDRESS, "Name on card" must hit
  // CARD before FULL_NAME, "Pin code" must hit POSTAL_CODE before PIN).
  const FIELD_RULES = [
    ['AADHAAR', H, /aadh?aa?r|uidai/i],
    ['PAN', H, /\bpan\b(?!.?(?:code|cake))|permanent.?account/i],
    ['PASSPORT', H, /passport/i],
    ['SSN_NATIONAL_ID', H, /social.?security|\bssn\b|national.?id|tax.?(?:id|number)/i],
    ['BANK_ACCOUNT', H, /bank.?account|\bifsc\b|routing.?(?:number|no\b)|account.?(?:number|no\b)|\ba\/c\b|\biban\b|sort.?code|swift|\bbic\b/i],
    ['CARD', H, /credit.?card|debit.?card|card.?(?:number|no\b|holder)|name.?on.?card|\bcvv\b|\bcvc\b|\bcsc\b|\bcc.?(?:num|number)\b/i],
    ['CARD_EXPIRY', H, /expir(?:y|ation|es)|valid.?(?:thru|through|till)|\bmm\s*\/\s*yy/i],
    ['OTP', H, /\botp\b|one.?time|verification.?code|security.?code|auth(?:entication)?.?code|\b2fa\b|\bmfa\b/i],
    ['POSTAL_CODE', S, /pin.?code|postal|\bzip\b|post.?code/i],
    ['PIN', H, /\bm?pin\b/i],
    ['PASSWORD', H, /password|passcode|passphrase|\bsecret\b/i],
    ['TOKEN', H, /auth(?:entication)?.?token|api.?key|access.?token|secret.?key|private.?key/i],
    ['EMAIL', S, /e[\s-]?mail/i],
    ['PHONE', S, /phone|mobile|contact.?(?:number|no\b)|\btel\b|whats.?app/i],
    ['FIRST_NAME', S, /first.?name|given.?name|fore.?name/i],
    ['LAST_NAME', S, /last.?name|sur.?name|family.?name/i],
    ['USERNAME', S, /user.?name|login.?id|user.?id/i],
    ['FULL_NAME', S, /full.?name|^name$|your.?name|^applicant.?name$/i],
    ['CITY', S, /\bcity\b|\btown\b/i],
    ['ADDRESS', S, /address|street|locality/i],
    ['DATE_OF_BIRTH', S, /date.?of.?birth|\bdob\b|birth.?date|birthday/i],
    ['COLLEGE', OK, /college|university|institut|school.?name/i],
    ['DEGREE', OK, /degree|qualification/i],
    ['BRANCH', OK, /(?<!bank\s)\bbranch\b|\bmajor\b|\bstream\b|speciali[sz]ation/i],
    ['YEAR_OF_STUDY', OK, /year.?of.?study|academic.?year|current.?year|study.?year/i],
  ];

  // HTML autocomplete tokens are the most reliable signal a page gives us.
  const AUTOCOMPLETE_MAP = {
    'cc-number': ['CARD', H], 'cc-csc': ['CARD', H], 'cc-name': ['CARD', H], 'cc-type': ['CARD', H],
    'cc-exp': ['CARD_EXPIRY', H], 'cc-exp-month': ['CARD_EXPIRY', H], 'cc-exp-year': ['CARD_EXPIRY', H],
    'current-password': ['PASSWORD', H], 'new-password': ['PASSWORD', H],
    'one-time-code': ['OTP', H],
    email: ['EMAIL', S], username: ['USERNAME', S],
    tel: ['PHONE', S], 'tel-national': ['PHONE', S], 'tel-local': ['PHONE', S],
    name: ['FULL_NAME', S], 'given-name': ['FIRST_NAME', S], 'family-name': ['LAST_NAME', S],
    'street-address': ['ADDRESS', S], 'address-line1': ['ADDRESS', S], 'address-line2': ['ADDRESS', S],
    'address-level2': ['CITY', S], 'postal-code': ['POSTAL_CODE', S],
    bday: ['DATE_OF_BIRTH', S],
  };

  const INPUT_TYPE_MAP = { password: ['PASSWORD', H], email: ['EMAIL', S], tel: ['PHONE', S] };

  function normalizeLabel(text) {
    return String(text || '')
      .replace(/([a-z])([A-Z])/g, '$1 $2') // camelCase -> words (for name/id attributes)
      .replace(/[_[\]]+/g, ' ')
      .replace(/[*:]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function matchLabelRules(text) {
    const t = normalizeLabel(text);
    if (!t) return null;
    for (const [type, risk, re] of FIELD_RULES) if (re.test(t)) return { type, risk };
    return null;
  }

  /**
   * field: { label, placeholder, name, id, type, autocomplete, ariaLabel }
   * (a bare string is treated as the label)
   * -> { type, risk }
   */
  function classifyField(field) {
    const f = typeof field === 'string' ? { label: field } : (field || {});
    const inputType = String(f.type || '').toLowerCase();
    if (inputType === 'password') return { type: 'PASSWORD', risk: H };

    const auto = String(f.autocomplete || '').toLowerCase().split(/\s+/).filter(Boolean)
      .filter((t) => !/^(section-|shipping|billing|home|work|mobile|fax|pager|on|off|webauthn)/.test(t));
    const autoHit = auto.length && AUTOCOMPLETE_MAP[auto[auto.length - 1]];
    if (autoHit) return { type: autoHit[0], risk: autoHit[1] };

    const byText = matchLabelRules([f.label, f.ariaLabel, f.placeholder].filter(Boolean).join(' '))
      || matchLabelRules(f.name)
      || matchLabelRules(f.id);
    if (byText) return byText;

    const typeHit = INPUT_TYPE_MAP[inputType];
    if (typeHit) return { type: typeHit[0], risk: typeHit[1] };
    return { type: 'UNKNOWN', risk: OK };
  }

  // ---------------------------------------------------------------------
  // 2. Sensitive values inside free text
  // ---------------------------------------------------------------------

  function digitsOf(s) { return String(s).replace(/\D/g, ''); }

  function luhn(numStr) {
    const d = digitsOf(numStr);
    if (d.length < 12 || d.length > 19 || /^(\d)\1+$/.test(d)) return false;
    let sum = 0;
    for (let i = 0; i < d.length; i++) {
      let n = d.charCodeAt(d.length - 1 - i) - 48;
      if (i % 2 === 1) { n *= 2; if (n > 9) n -= 9; }
      sum += n;
    }
    return sum % 10 === 0;
  }

  const VD = [[0,1,2,3,4,5,6,7,8,9],[1,2,3,4,0,6,7,8,9,5],[2,3,4,0,1,7,8,9,5,6],[3,4,0,1,2,8,9,5,6,7],[4,0,1,2,3,9,5,6,7,8],[5,9,8,7,6,0,4,3,2,1],[6,5,9,8,7,1,0,4,3,2],[7,6,5,9,8,2,1,0,4,3],[8,7,6,5,9,3,2,1,0,4],[9,8,7,6,5,4,3,2,1,0]];
  const VP = [[0,1,2,3,4,5,6,7,8,9],[1,5,7,6,2,8,3,0,9,4],[5,8,0,3,7,9,6,1,4,2],[8,9,1,6,0,4,3,5,2,7],[9,4,5,3,1,2,6,8,7,0],[4,2,8,6,5,7,3,9,0,1],[2,7,9,3,8,0,6,4,1,5],[7,0,4,6,9,1,3,2,5,8]];
  /** Verhoeff checksum (used by Aadhaar numbers). */
  function verhoeff(numStr) {
    const d = digitsOf(numStr);
    if (!d.length) return false;
    let c = 0;
    for (let i = 0; i < d.length; i++) c = VD[c][VP[i % 8][d.charCodeAt(d.length - 1 - i) - 48]];
    return c === 0;
  }

  function ibanValid(s) {
    const v = String(s).replace(/\s+/g, '').toUpperCase();
    if (v.length < 15 || v.length > 34) return false;
    const re = v.slice(4) + v.slice(0, 4);
    let rem = 0;
    for (const ch of re) {
      const code = ch >= 'A' && ch <= 'Z' ? String(ch.charCodeAt(0) - 55) : ch;
      for (const dch of code) rem = (rem * 10 + (dch.charCodeAt(0) - 48)) % 97;
    }
    return rem === 1;
  }

  function phoneDigitsOk(m) { const n = digitsOf(m).length; return n >= 10 && n <= 15; }

  // Each detector: [type, risk, global regex, optional validator(matchText) -> bool]
  const VALUE_DETECTORS = [
    ['EMAIL', S, /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g],
    ['JWT', H, /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g],
    ['API_KEY', H, /\b(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,}|xox[abprs]-[A-Za-z0-9-]{10,}|glpat-[A-Za-z0-9_-]{20,})/g],
    ['CARD_NUMBER', H, /(?<![\d-])\d(?:[ -]?\d){12,18}(?![\d-])/g, luhn],
    ['AADHAAR', H, /(?<![\d-])[2-9]\d{3}[ -]?\d{4}[ -]?\d{4}(?![\d-])/g, verhoeff],
    ['IBAN', H, /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){3,7}(?: ?[A-Z0-9]{1,3})?\b/g, ibanValid],
    ['PAN', H, /\b[A-Z]{3}[ABCFGHJLPT][A-Z]\d{4}[A-Z]\b/g],
    ['SSN', H, /\b(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}\b/g],
    ['PHONE', S, /(?<![\w+])\+\d{1,3}[\s.-]?\(?\d{1,5}\)?(?:[\s.-]?\d{2,5}){1,4}(?![\w])/g, phoneDigitsOk],
    ['PHONE', S, /(?<![\w+])(?:0)?[6-9]\d{4}[\s-]?\d{5}(?![\w])/g],
    ['PHONE', S, /(?<![\w+])\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}(?![\w])/g],
    ['IFSC', S, /\b[A-Z]{4}0[A-Z0-9]{6}\b/g],
  ];

  // "keyword + value" in the same string: "Your OTP is 482913",
  // "Account number: 1234567890", "Password: hunter2". Only the value part
  // is redacted; "Forgot password?" or "Enter your OTP" are left alone.
  const CONTEXT_KEYWORDS = [
    ['OTP', /\b(?:otp|one[- ]time (?:password|passcode|code)|verification code|security code|auth(?:entication)? code)\b/gi],
    ['PASSWORD', /\b(?:password|passcode|passwd|pwd)\b/gi],
    ['PIN', /\bm?pin\b(?![\s-]?code)/gi],
    ['CARD', /\b(?:cvv|cvc|card (?:number|no\.?))(?=\W|$)/gi],
    ['BANK_ACCOUNT', /\b(?:account (?:number|no\.?)|a\/c(?: no\.?)?|iban)(?=\W|$)/gi],
    ['AADHAAR', /\baadh?aa?r(?: (?:number|no\.?))?(?=\W|$)/gi],
    ['PAN', /\bpan (?:number|no\.?)(?=\W|$)/gi],
    ['PASSPORT', /\bpassport (?:number|no\.?)(?=\W|$)/gi],
    ['TOKEN', /\b(?:api key|secret key|access token|auth token)\b/gi],
  ];
  const WORDY_SECRET_TYPES = new Set(['PASSWORD', 'TOKEN']);
  const CONTEXT_TAIL = /^(\s*(?:is|was|:|=|#|-)?\s*(?:[:=#-]\s*)?)((?:[A-Za-z0-9][A-Za-z0-9@#$%^&*!._/+=-]{2,})(?:[ -]\d{2,})*)/;

  function contextualSpans(text) {
    const out = [];
    for (const [type, kwRe] of CONTEXT_KEYWORDS) {
      kwRe.lastIndex = 0;
      let m;
      while ((m = kwRe.exec(text))) {
        const after = text.slice(m.index + m[0].length, m.index + m[0].length + 80);
        const tail = CONTEXT_TAIL.exec(after);
        if (!tail) continue;
        const sep = tail[1];
        const value = tail[2].replace(/[._/+=-]+$/, ''); // trailing sentence punctuation is not part of the value
        if (value.length < 3) continue;
        const hasSeparator = /[:=#]|\bis\b|\bwas\b/.test(sep);
        const hasDigit = /\d/.test(value);
        // A digit-free value only counts after an explicit ":" or "=", so
        // "Your password is incorrect" stays readable.
        if (!hasDigit && !(WORDY_SECRET_TYPES.has(type) && /[:=]/.test(sep))) continue;
        if (!hasSeparator && !/^\s+$/.test(sep) && sep !== '') continue;
        const start = m.index + m[0].length + sep.length;
        out.push({ start, end: start + value.length, type, risk: H });
      }
    }
    return out;
  }

  function mergeSpans(spans) {
    if (spans.length < 2) return spans;
    spans.sort((a, b) => a.start - b.start || b.end - a.end);
    const out = [];
    for (const s of spans) {
      const last = out[out.length - 1];
      if (last && s.start < last.end) {
        if (s.end > last.end) last.end = s.end;
        if (RISK_ORDER[s.risk] > RISK_ORDER[last.risk]) { last.risk = s.risk; last.type = s.type; }
      } else {
        out.push({ ...s });
      }
    }
    return out;
  }

  /** -> [{ start, end, type, risk }] sorted, non-overlapping. */
  // -------------------------------------------------------------------
  // Known values: the user's own saved details (name, phone, address...).
  // Names and street addresses can't be caught by patterns, but exact
  // matches of the user's own values can. Each context (service worker,
  // page, offscreen) sets its own list; values never leave the device.
  // -------------------------------------------------------------------

  let KNOWN = [];

  function escapeRe(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  /** list: [{ type, value }]. Short values are ignored to avoid masking ordinary words. */
  function setKnownValues(list) {
    KNOWN = [];
    for (const { type, value } of list || []) {
      const v = String(value || '').trim();
      if (!v) continue;
      let source;
      if (type === 'PHONE') {
        const digits = v.replace(/\D/g, '').slice(-10);
        if (digits.length < 7) continue;
        source = digits.split('').join('[\\s().-]{0,2}');
      } else {
        if (v.length < 4) continue;
        // Flexible whitespace, whole words only.
        source = escapeRe(v).replace(/\s+/g, '\\s+');
        source = `(?<![\\p{L}\\p{N}])${source}(?![\\p{L}\\p{N}])`;
      }
      KNOWN.push({ type, re: new RegExp(source, type === 'PHONE' ? 'g' : 'giu') });
    }
    return KNOWN.length;
  }

  function knownSpans(str) {
    const spans = [];
    for (const { type, re } of KNOWN) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(str))) {
        spans.push({ start: m.index, end: m.index + m[0].length, type, risk: S });
        if (m[0].length === 0) re.lastIndex++;
      }
    }
    return spans;
  }

  function findSensitiveSpans(text) {
    const str = String(text || '');
    if (str.length < 3) return [];
    const spans = KNOWN.length ? knownSpans(str) : [];
    for (const [type, risk, re, validate] of VALUE_DETECTORS) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(str))) {
        if (!validate || validate(m[0])) spans.push({ start: m.index, end: m.index + m[0].length, type, risk });
        if (m[0].length === 0) re.lastIndex++;
      }
    }
    spans.push(...contextualSpans(str));
    return mergeSpans(spans);
  }

  function maskPreview(s) {
    const t = String(s);
    return t.length <= 2 ? '…' : `${t.slice(0, 2)}…`;
  }

  /** -> { text, findings: [{ type, risk, preview }] } */
  function redactText(text) {
    const str = String(text ?? '');
    const spans = findSensitiveSpans(str);
    if (!spans.length) return { text: str, findings: [] };
    let out = '';
    let pos = 0;
    const findings = [];
    for (const s of spans) {
      out += str.slice(pos, s.start) + `[REDACTED:${s.type}]`;
      findings.push({ type: s.type, risk: s.risk, preview: maskPreview(str.slice(s.start, s.end)) });
      pos = s.end;
    }
    return { text: out + str.slice(pos), findings };
  }

  const SENSITIVE_PARAM = /token|secret|pass(?:word|wd)?|pwd|otp|auth|session|sid|sig(?:nature)?|api.?key|key$|^code$|email|phone|mobile|ssn|aadh?aa?r|card|cvv|account/i;

  /** Redacts sensitive bits of a URL while keeping it readable. -> { url, findings } */
  function redactUrl(url) {
    const raw = String(url || '');
    if (!raw) return { url: raw, findings: [] };
    const findings = [];
    const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(raw);
    if (scheme && /^(mailto|tel|sms)$/i.test(scheme[1])) {
      const type = /^mailto$/i.test(scheme[1]) ? 'EMAIL' : 'PHONE';
      findings.push({ type, risk: S, preview: maskPreview(raw.slice(scheme[0].length)) });
      return { url: `${scheme[0]}[REDACTED:${type}]`, findings };
    }
    let out = raw;
    try {
      const u = new URL(raw, 'http://placeholder.invalid');
      const scrubParams = (params) => {
        let changed = false;
        for (const [k, v] of Array.from(params.entries())) {
          if (v && SENSITIVE_PARAM.test(k)) {
            params.set(k, 'REDACTED');
            findings.push({ type: 'URL_PARAM', risk: H, preview: `${k}=${maskPreview(v)}` });
            changed = true;
          }
        }
        return changed;
      };
      let changed = scrubParams(u.searchParams);
      if (u.hash.includes('=')) {
        const hp = new URLSearchParams(u.hash.slice(1));
        if (scrubParams(hp)) { u.hash = hp.toString(); changed = true; }
      }
      if (changed) {
        out = u.href;
        if (!/^[a-z][a-z0-9+.-]*:/i.test(raw)) out = out.replace('http://placeholder.invalid', '');
      }
    } catch { /* not a parseable URL — fall through to value detection */ }
    let decoded = out;
    try { decoded = decodeURIComponent(out); } catch { /* keep encoded */ }
    const r = redactText(decoded);
    if (r.findings.length) { findings.push(...r.findings); out = r.text; }
    return { url: out, findings };
  }

  root.SteleeRules = Object.freeze({
    RISK,
    RISK_ORDER,
    FIELD_RULES,
    classifyField,
    findSensitiveSpans,
    setKnownValues,
    redactText,
    redactUrl,
    luhn,
    verhoeff,
    ibanValid,
    maskPreview,
    isAtLeast(risk, min) { return RISK_ORDER[risk] >= RISK_ORDER[min]; },
  });
})(typeof globalThis !== 'undefined' ? globalThis : self);

// Turning model output into a validated step, for both native tool calls
// and JSON-in-text replies (smaller local models drift from the format a lot).

import { COMMON_KEYS, getTool } from './tools.js';

// Legacy names ("Click Tool") and common drift ("navigate", "js") -> tool name.
const ALIASES = {
  goto: 'goto', navigate: 'goto', go: 'goto', open: 'goto', visit: 'goto', 'go to': 'goto',
  click: 'click', tap: 'click', press: 'click',
  type: 'type', input: 'type', fill: 'type', enter: 'type',
  key: 'press_key', keypress: 'press_key', press_key: 'press_key', presskey: 'press_key',
  scroll: 'scroll',
  openlink: 'open_link', open_link: 'open_link', 'open link': 'open_link', follow: 'open_link', followlink: 'open_link',
  seek: 'seek_video', seek_video: 'seek_video', jump: 'seek_video', jumpto: 'seek_video', skipto: 'seek_video',
  scrape: 'read_page', extract: 'read_page', read: 'read_page', read_page: 'read_page', readpage: 'read_page',
  wait: 'wait', pause: 'wait', sleep: 'wait',
  back: 'go_back', goback: 'go_back', go_back: 'go_back',
  forward: 'go_forward', goforward: 'go_forward', go_forward: 'go_forward',
  script: 'run_script', javascript: 'run_script', js: 'run_script', eval: 'run_script', run_script: 'run_script',
  done: 'done', finish: 'done', complete: 'done', end: 'done',
  select: 'select_option', select_option: 'select_option', selectoption: 'select_option', choose: 'select_option', dropdown: 'select_option',
  hover: 'hover', mouseover: 'hover',
  new_tab: 'new_tab', newtab: 'new_tab', open_tab: 'new_tab', opentab: 'new_tab',
  switch_tab: 'switch_tab', switchtab: 'switch_tab', tab: 'switch_tab',
  look: 'look', screenshot: 'look', see: 'look',
  save_data: 'save_data', savedata: 'save_data', save: 'save_data', record: 'save_data',
  ask_user: 'ask_user', askuser: 'ask_user', ask: 'ask_user', ask_human: 'ask_user', handoff: 'ask_user',
};

export function canonicalToolName(name) {
  const raw = String(name || '').trim();
  if (getTool(raw)) return raw;
  const key = raw.toLowerCase().replace(/\s*tool$/, '').replace(/[-\s]+/g, ' ').trim();
  return ALIASES[key] || ALIASES[key.replace(/ /g, '')] || ALIASES[key.replace(/ /g, '_')] || raw;
}

/** Finds the first balanced {...} object in text, respecting strings. */
export function extractJsonObject(text) {
  const s = String(text || '');
  const start = s.indexOf('{');
  if (start === -1) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
    } else if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) return s.slice(start, i + 1);
  }
  return null;
}

function splitCommon(obj) {
  const common = {};
  const rest = {};
  for (const [k, v] of Object.entries(obj || {})) {
    if (COMMON_KEYS.includes(k)) common[k] = v == null ? '' : String(v);
    else rest[k] = v;
  }
  return { common, rest };
}

/** Native tool call -> step */
export function stepFromToolCall(toolCall) {
  const { common, rest } = splitCommon(toolCall.input);
  return { ...common, name: canonicalToolName(toolCall.name), input: rest };
}

export class ParseError extends Error {}

/**
 * JSON text -> step. Accepted shapes:
 *   {"evaluate":..,"memory":..,"thought":..,"action":{"name":"click","input":{"index":3}}}   (canonical)
 *   {"action":"click","index":3}     {"tool":"click","index":3}     {"name":"click","input":{...}}
 */
export function parseStep(raw) {
  let text = String(raw || '').trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  if (fenced) text = fenced[1].trim();
  const json = extractJsonObject(text);
  if (!json) throw new ParseError(`Model did not return JSON: ${short(raw, 200)}`);
  let parsed;
  try { parsed = JSON.parse(json); } catch { throw new ParseError(`Model returned malformed JSON: ${short(raw, 200)}`); }

  const { common } = splitCommon(parsed);
  let name = null;
  let input = {};
  if (parsed.action && typeof parsed.action === 'object' && (parsed.action.name || parsed.action.tool)) {
    name = parsed.action.name || parsed.action.tool;
    input = parsed.action.input || parsed.action.args || parsed.action.parameters || {};
  } else if (typeof parsed.action === 'string') {
    name = parsed.action;
    input = parsed.input && typeof parsed.input === 'object' ? parsed.input : splitCommon(omit(parsed, ['action'])).rest;
  } else if (typeof parsed.tool === 'string') {
    name = parsed.tool;
    input = parsed.input && typeof parsed.input === 'object' ? parsed.input : splitCommon(omit(parsed, ['tool'])).rest;
  } else if (typeof parsed.name === 'string') {
    name = parsed.name;
    input = parsed.input || parsed.arguments || {};
  }
  if (!name) throw new ParseError(`Model reply had no recognisable action: ${short(raw, 300)}`);
  const { common: inner, rest } = splitCommon(input);
  return { ...inner, ...common, name: canonicalToolName(name), input: rest };
}

function omit(obj, keys) {
  const o = { ...obj };
  for (const k of keys) delete o[k];
  return o;
}

function short(s, n) {
  const t = String(s || '');
  return t.length > n ? `${t.slice(0, n)}…` : t;
}

/** Checks a step's tool and arguments. -> error message or null */
export function validateStep(step, settings, knownIds) {
  const tool = getTool(step.name);
  if (!tool || (tool.gatedBy && !settings[tool.gatedBy])) {
    return tool ? `The ${step.name} tool is disabled in settings.` : `Unknown tool "${step.name}".`;
  }
  for (const r of tool.required) {
    if (step.input[r] === undefined || step.input[r] === null || step.input[r] === '') return `${step.name} needs "${r}".`;
  }
  if ('index' in tool.params && step.input.index !== undefined && step.input.index !== null) {
    const n = Number(String(step.input.index).replace(/^#/, ''));
    if (!Number.isInteger(n)) return `"index" must be a number like 12, not ${JSON.stringify(step.input.index)}.`;
    step.input.index = n;
    if (knownIds && !knownIds.has(n)) return `There is no element [#${n}] on the current page. Use an index from the current tree.`;
  }
  if (step.name === 'goto' || step.name === 'new_tab') {
    const url = normalizeUrl(step.input.url);
    if (!url) return `${step.name} only accepts http(s) URLs, got ${JSON.stringify(step.input.url)}.`;
    step.input.url = url;
  }
  if (step.name === 'switch_tab' && !Number.isInteger(Number(step.input.tab))) return '"tab" must be a number from the "Open tabs" list.';
  return null;
}

/** Adds https:// to bare hosts; rejects javascript:, file:, data: and friends. */
export function normalizeUrl(url) {
  let u = String(url || '').trim();
  if (!u) return null;
  // A scheme other than http(s) is refused, but "localhost:3000/x" is a host and port, not a scheme.
  if (/^[a-z][a-z0-9+.-]*:(?!\d)/i.test(u) && !/^https?:/i.test(u)) return null;
  if (!/^https?:\/\//i.test(u)) u = `https://${u.replace(/^\/+/, '')}`;
  try { return new URL(u).href; } catch { return null; }
}

// The agent's tools: one definition drives the native tool schemas, the
// JSON-mode prompt, validation and the mapping to background actions.

export const KEY_NAMES = ['Enter', 'Tab', 'Escape', 'Backspace', 'Delete', 'ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Space', 'PageDown', 'PageUp', 'Home', 'End'];

const COMMON_PROPS = {
  evaluate: { type: 'string', description: 'One line: did your previous action work? Start with Success, Failed or Neutral.' },
  memory: { type: 'string', description: 'One line of running notes to carry forward (facts found, progress so far).' },
  thought: { type: 'string', description: 'One or two sentences of reasoning for this action.' },
};
export const COMMON_KEYS = Object.keys(COMMON_PROPS);

const INDEX = { type: 'integer', description: 'The N of a [#N] element in the current page tree.' };

/** 'off' | 'auto' (the look tool) | 'always' (a screenshot every step). Older settings stored a boolean. */
export function visionMode(settings = {}) {
  const v = settings.vision;
  if (v === true || v === 'always') return 'always';
  if (v === 'auto') return 'auto';
  return 'off';
}

export const TOOLS = [
  {
    name: 'goto',
    description: 'Navigate the tab to a URL. Good for opening a site or jumping straight to a search-results URL such as https://www.google.com/search?q=... or https://www.youtube.com/results?search_query=...',
    params: { url: { type: 'string', description: 'Absolute http(s) URL; URL-encode query strings.' } },
    required: ['url'],
    toAction: (i) => ({ action: 'navigate', url: i.url }),
  },
  {
    name: 'click',
    description: 'Click an interactive element by its [#N] index (buttons, tabs, checkboxes, menu items, links).',
    params: { index: INDEX },
    required: ['index'],
    toAction: (i) => ({ action: 'click', id: i.index }),
  },
  {
    name: 'type',
    description: 'Focus the field [#N] and type text. clear=true replaces the current content; submit=true presses Enter afterwards (e.g. to run a search). To enter the user’s saved details without seeing them, use placeholders such as {{profile.email}} (listed in the step message); they are filled in on the user’s device.',
    params: { index: INDEX, text: { type: 'string' }, clear: { type: 'boolean' }, submit: { type: 'boolean' } },
    required: ['index', 'text'],
    toAction: (i) => ({ action: 'type', id: i.index, text: String(i.text ?? ''), clear: Boolean(i.clear), submit: Boolean(i.submit) }),
  },
  {
    name: 'select_option',
    description: 'Choose an option in a dropdown <select> [#N] by its visible text (or value). Use this instead of clicking native dropdowns.',
    params: { index: INDEX, option: { type: 'string', description: 'The option text, e.g. "Canada"' } },
    required: ['index', 'option'],
    toAction: (i) => ({ action: 'select', id: i.index, option: String(i.option ?? '') }),
  },
  {
    name: 'hover',
    description: 'Move the mouse over element [#N], e.g. to open a menu that appears on hover.',
    params: { index: INDEX },
    required: ['index'],
    toAction: (i) => ({ action: 'hover', id: i.index }),
  },
  {
    name: 'press_key',
    description: 'Press a keyboard key, optionally several times (e.g. Escape to close a dialog, ArrowDown to move in a list).',
    params: { key: { type: 'string', enum: KEY_NAMES }, times: { type: 'integer', description: '1-10, default 1' } },
    required: ['key'],
    toAction: (i) => ({ action: 'key', key: i.key, times: i.times || 1 }),
  },
  {
    name: 'scroll',
    description: 'Scroll the page (or the scrollable area containing element [#N]) to reveal more elements. The tree only shows what is near the viewport.',
    params: { direction: { type: 'string', enum: ['up', 'down'] }, index: { ...INDEX, description: 'Optional: scroll inside the container that holds this element.' } },
    required: ['direction'],
    toAction: (i) => ({ action: 'scroll', direction: i.direction === 'up' ? 'up' : 'down', id: i.index ?? null }),
  },
  {
    name: 'open_link',
    description: 'Navigate directly to the href of link [#N] (lines ending in "→ url"). More reliable than click for plain links.',
    params: { index: INDEX },
    required: ['index'],
    toAction: (i) => ({ action: 'openLink', id: i.index }),
  },
  {
    name: 'seek_video',
    description: 'Jump the main <video> on the page to a timestamp and play it. Always use this instead of clicking a progress bar.',
    params: { time: { type: 'string', description: '"mm:ss", "h:mm:ss" or a number of seconds' } },
    required: ['time'],
    toAction: (i) => ({ action: 'seek', seconds: parseTimeToSeconds(i.time ?? i.seconds ?? i.timestamp) }),
  },
  {
    name: 'read_page',
    description: 'Return the full text of the page (sensitive values redacted) so you can read articles, results or details the tree truncates.',
    params: {},
    required: [],
    toAction: () => ({ action: 'scrape' }),
  },
  {
    name: 'wait',
    description: 'Wait for the page to finish loading or updating (spinners, skeletons, after submitting).',
    params: { seconds: { type: 'number', description: '1-10, default 2' } },
    required: [],
    toAction: (i) => ({ action: 'wait', seconds: i.seconds || 2 }),
  },
  {
    name: 'new_tab',
    description: 'Open a URL in a new tab and continue working there (e.g. to compare several sites). The step message lists open tabs.',
    params: { url: { type: 'string' } },
    required: ['url'],
    toAction: (i) => ({ action: 'newTab', url: i.url }),
  },
  {
    name: 'switch_tab',
    description: 'Continue working in another of the task’s tabs, by its number in the "Open tabs" list.',
    params: { tab: { type: 'integer' } },
    required: ['tab'],
    toAction: (i) => ({ action: 'switchTab', tab: Number(i.tab) }),
  },
  {
    name: 'look',
    description: 'Get a (redacted) screenshot of the viewport with your next step, when the tree is not enough: images, charts, canvas, maps, visual layout.',
    params: {},
    required: [],
    gate: (s) => visionMode(s) === 'auto',
    toAction: null,
  },
  {
    name: 'save_data',
    description: 'Save structured results for the user (e.g. products with name and price). Call it as you find rows; each call appends. The user can export them as CSV/JSON.',
    params: { rows: { type: 'array', items: { type: 'object' }, description: 'Array of flat objects with the same keys' } },
    required: ['rows'],
    toAction: null,
  },
  {
    name: 'ask_user',
    description: 'Pause and ask the user something, or hand control to them for things you must not do: logging in, CAPTCHAs, one-time codes, payment details, or a choice only they can make. Their reply comes back as the result.',
    params: { question: { type: 'string' } },
    required: ['question'],
    toAction: null,
  },
  { name: 'go_back', description: 'Go back one page in history.', params: {}, required: [], toAction: () => ({ action: 'back' }) },
  { name: 'go_forward', description: 'Go forward one page in history.', params: {}, required: [], toAction: () => ({ action: 'forward' }) },
  {
    name: 'run_script',
    description: 'Run JavaScript in the page and return its result (stringified, max 4000 chars). Only when other tools cannot do it. Write an expression, e.g. an IIFE: (() => { ... return value; })()',
    params: { code: { type: 'string' } },
    required: ['code'],
    gatedBy: 'allowScript',
    toAction: (i) => ({ action: 'script', code: String(i.code || '') }),
  },
  {
    name: 'done',
    description: 'End the task. Call it when the current page confirms the goal is complete (summarise the result/answer), or when it cannot be completed (explain why).',
    params: { message: { type: 'string' }, success: { type: 'boolean' } },
    required: ['message'],
    toAction: null,
  },
];

const BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));

export function availableTools(settings = {}) {
  return TOOLS.filter((t) => (!t.gatedBy || settings[t.gatedBy]) && (!t.gate || t.gate(settings)));
}

/** Tools the runner handles itself instead of sending to the browser. */
export const LOCAL_TOOLS = new Set(['done', 'look', 'save_data', 'ask_user']);

export function getTool(name) {
  return BY_NAME.get(name) || null;
}

/** Native tool schemas: [{ name, description, parameters }] */
export function toolSchemas(settings) {
  return availableTools(settings).map((t) => ({
    name: t.name,
    description: t.description,
    parameters: { type: 'object', properties: { ...COMMON_PROPS, ...t.params }, required: t.required },
  }));
}

/** JSON schema for one step in JSON mode (used as Ollama's `format`). */
export function stepSchema(settings) {
  return {
    type: 'object',
    properties: {
      ...COMMON_PROPS,
      action: {
        type: 'object',
        properties: {
          name: { type: 'string', enum: availableTools(settings).map((t) => t.name) },
          input: { type: 'object' },
        },
        required: ['name', 'input'],
      },
    },
    required: ['evaluate', 'memory', 'thought', 'action'],
  };
}

/** One line per tool, for the JSON-mode system prompt. */
export function describeToolsForPrompt(settings) {
  return availableTools(settings).map((t) => {
    const args = Object.entries(t.params).map(([k, v]) => `${k}${t.required.includes(k) ? '' : '?'}: ${v.enum ? v.enum.join('|') : v.type}`).join(', ');
    return `- ${t.name}(${args}): ${t.description}`;
  }).join('\n');
}

// Accepts "1:11", "1:02:03", "1m11s", "71" or 71 and returns seconds.
export function parseTimeToSeconds(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.max(0, value);
  const s = String(value ?? '').trim();
  if (/^\d+(\.\d+)?$/.test(s)) return Number(s);
  const colon = /^(\d+):(\d{1,2})(?::(\d{1,2}))?$/.exec(s);
  if (colon) {
    const [, a, b, c] = colon;
    return c != null ? +a * 3600 + +b * 60 + +c : +a * 60 + +b;
  }
  const unit = /^(?:(\d+)\s*h)?\s*(?:(\d+)\s*m(?:in)?)?\s*(?:(\d+)\s*s(?:ec)?)?$/i.exec(s);
  if (unit && (unit[1] || unit[2] || unit[3])) return (+unit[1] || 0) * 3600 + (+unit[2] || 0) * 60 + (+unit[3] || 0);
  return 0;
}

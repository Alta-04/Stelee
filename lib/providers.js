// One small client for every model backend Stelee supports.
//
//   chat()        one request -> { text, toolCall, usage, truncated }
//   streamChat()  streamed text for the Ask box -> { text, usage }
//   listModels()  "Test connection" + model picker
//
// config: { type, baseUrl, model, apiKey, numCtx }

export const PROVIDER_PRESETS = {
  ollama: { label: 'Ollama', kind: 'ollama', baseUrl: 'http://localhost:11434', needsKey: false, local: true },
  lmstudio: { label: 'LM Studio (OpenAI-compatible)', kind: 'openai', baseUrl: 'http://localhost:1234/v1', needsKey: false, local: true },
  openai: { label: 'OpenAI', kind: 'openai', baseUrl: 'https://api.openai.com/v1', needsKey: true },
  anthropic: { label: 'Anthropic', kind: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', needsKey: true },
  gemini: { label: 'Google Gemini', kind: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', needsKey: true, defaultModel: 'gemini-3.8-flash' },
  openrouter: { label: 'OpenRouter', kind: 'openai', baseUrl: 'https://openrouter.ai/api/v1', needsKey: true },
  custom: { label: 'Custom (OpenAI-compatible)', kind: 'openai', baseUrl: '', needsKey: false },
};

export const LOCAL_PROVIDERS = ['ollama', 'lmstudio'];
export const CLOUD_PROVIDERS = ['anthropic', 'openai', 'gemini', 'openrouter', 'custom'];
export const DEFAULT_OLLAMA_CTX = 16384;
const DEFAULT_TIMEOUT_MS = 180000;

export class ProviderError extends Error {
  constructor(message, { status = 0, toolsUnsupported = false, aborted = false, retryAfterMs = 0 } = {}) {
    super(message);
    this.name = 'ProviderError';
    this.status = status;
    this.toolsUnsupported = toolsUnsupported;
    this.aborted = aborted;
    this.retryAfterMs = retryAfterMs;
  }
}

export function resolveConfig(config) {
  const preset = PROVIDER_PRESETS[config.type] || PROVIDER_PRESETS.custom;
  const baseUrl = (config.baseUrl || preset.baseUrl || '').replace(/\/+$/, '');
  const model = (config.model || preset.defaultModel || '').replace(/^models\//, '');
  return { ...config, kind: preset.kind, preset, baseUrl, model };
}

/** Whether chat() can force a native tool call for this provider. Ollama uses JSON-schema output instead. */
export function supportsNativeTools(config) {
  return resolveConfig(config).kind !== 'ollama';
}

function withTimeout(signal, ms) {
  const t = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, t]) : t;
}

/** Loopback and private-network hosts, where plain HTTP never crosses the internet. */
export function isPrivateHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h === '::1'
    || /^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) || /^172\.(1[6-9]|2\d|3[01])\./.test(h);
}

/** Throws before an API key would travel unencrypted over the internet. */
export function assertKeySafe(url, apiKey) {
  if (!apiKey) return;
  let u;
  try { u = new URL(url); } catch { return; }
  if (u.protocol === 'http:' && !isPrivateHost(u.hostname)) {
    throw new ProviderError(`Refusing to send your API key to ${u.host} over plain http (anyone on the network could read it). Use an https:// base URL.`);
  }
}

async function request(url, init, { signal, timeoutMs = DEFAULT_TIMEOUT_MS, hasTools = false, cfg } = {}) {
  if (cfg) assertKeySafe(url, cfg.apiKey);
  let res;
  try {
    res = await fetch(url, { ...init, signal: withTimeout(signal, timeoutMs) });
  } catch (err) {
    if (signal && signal.aborted) throw new ProviderError('Stopped.', { aborted: true });
    if (err && err.name === 'TimeoutError') throw new ProviderError(`The model did not answer within ${Math.round(timeoutMs / 1000)}s.`);
    const hint = cfg && cfg.preset.local ? ` Is ${cfg.preset.label} running at ${cfg.baseUrl}?` : '';
    throw new ProviderError(`Could not reach ${url.split('?')[0]}.${hint}`);
  }
  if (!res.ok) {
    let body = '';
    try { body = await res.text(); } catch { /* ignore */ }
    const snippet = body.slice(0, 400);
    let hint = '';
    if (res.status === 403 && cfg && cfg.kind === 'ollama') hint = ' Ollama rejected the extension origin: set OLLAMA_ORIGINS=chrome-extension://* and restart Ollama.';
    if (res.status === 401) hint = ' Check the API key.';
    if (res.status === 429) hint = ' Rate limited by the provider.';
    const toolsUnsupported = hasTools && [400, 404, 422, 501].includes(res.status) && /tool|function/i.test(snippet);
    throw new ProviderError(`${cfg ? cfg.preset.label : 'API'} error ${res.status}: ${snippet}${hint}`, {
      status: res.status, toolsUnsupported, retryAfterMs: parseRetryAfter(res.headers.get('retry-after')),
    });
  }
  return res;
}

/** Retry-After is either seconds or an HTTP date. -> milliseconds (0 when absent), capped at 2 minutes. */
export function parseRetryAfter(value) {
  if (!value) return 0;
  const secs = Number(value);
  const ms = Number.isFinite(secs) ? secs * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(ms) && ms > 0 ? Math.min(ms, 120000) : 0;
}

function splitDataUrl(dataUrl) {
  const m = /^data:([^;]+);base64,(.*)$/s.exec(dataUrl || '');
  return m ? { mime: m[1], data: m[2] } : null;
}

function safeJson(text) {
  try { return JSON.parse(text); } catch { return null; }
}

// ---------------------------------------------------------------------
// chat()
// ---------------------------------------------------------------------

/**
 * @param {object} p
 * @param p.config   model config
 * @param p.system   system prompt (kept identical across steps so it can be cached)
 * @param p.user     user message text
 * @param p.image    optional image data URL (vision)
 * @param p.tools    optional [{ name, description, parameters }]; when given a tool call is forced
 * @param p.schema   optional JSON schema for a JSON-only reply (Ollama/Gemini)
 * @param p.json     ask for JSON output without a schema
 */
/**
 * history: earlier turns of the same conversation as plain text,
 * [{ role: 'user' | 'assistant', text }]. The agent uses it to send only what
 * changed on a page; providers cache the shared prefix.
 */
export async function chat({ config, system, user, image, tools, schema, json, signal, maxTokens = 2048, timeoutMs, history = [] }) {
  const cfg = resolveConfig(config);
  if (!cfg.model) throw new ProviderError('No model name set. Pick one in the Model tab.');
  if (!cfg.baseUrl) throw new ProviderError('No base URL set.');
  if (cfg.preset.needsKey && !cfg.apiKey) throw new ProviderError(`${cfg.preset.label} needs an API key.`);
  const opts = { signal, timeoutMs, hasTools: Boolean(tools && tools.length), cfg };
  const img = image ? splitDataUrl(image) : null;

  if (cfg.kind === 'anthropic') {
    const body = {
      model: cfg.model,
      max_tokens: maxTokens,
      system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
      messages: [
        ...history.map((h, i) => ({
          role: h.role,
          // Cache breakpoint on the newest history turn so the whole prefix is reused next step.
          content: [{ type: 'text', text: h.text, ...(i === history.length - 1 ? { cache_control: { type: 'ephemeral' } } : {}) }],
        })),
        { role: 'user', content: [...(img ? [{ type: 'image', source: { type: 'base64', media_type: img.mime, data: img.data } }] : []), { type: 'text', text: user }] },
      ],
    };
    if (tools && tools.length) {
      body.tools = tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters }));
      body.tool_choice = { type: 'any' };
    }
    const res = await request(`${cfg.baseUrl}/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': cfg.apiKey || '',
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-access': 'true',
      },
      body: JSON.stringify(body),
    }, opts);
    const data = await res.json();
    const blocks = data.content || [];
    const tool = blocks.find((b) => b.type === 'tool_use');
    const u = data.usage || {};
    return {
      text: blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n'),
      toolCall: tool ? { name: tool.name, input: tool.input || {} } : null,
      usage: {
        input: (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0),
        output: u.output_tokens || 0,
        cached: u.cache_read_input_tokens || 0,
      },
      truncated: data.stop_reason === 'max_tokens',
    };
  }

  if (cfg.kind === 'gemini') {
    const parts = [...(img ? [{ inlineData: { mimeType: img.mime, data: img.data } }] : []), { text: user }];
    const body = {
      systemInstruction: { parts: [{ text: system }] },
      contents: [...history.map((h) => ({ role: h.role === 'assistant' ? 'model' : 'user', parts: [{ text: h.text }] })), { role: 'user', parts }],
      generationConfig: { temperature: 0.2, maxOutputTokens: Math.max(maxTokens, 4096) },
    };
    if (tools && tools.length) {
      body.tools = [{ functionDeclarations: tools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })) }];
      body.toolConfig = { functionCallingConfig: { mode: 'ANY' } };
    } else if (schema || json) {
      body.generationConfig.responseMimeType = 'application/json';
    }
    const res = await request(`${cfg.baseUrl}/models/${encodeURIComponent(cfg.model)}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': cfg.apiKey || '' },
      body: JSON.stringify(body),
    }, opts);
    const data = await res.json();
    const cand = (data.candidates || [])[0] || {};
    const cparts = (cand.content && cand.content.parts) || [];
    const fc = cparts.find((p) => p.functionCall);
    const u = data.usageMetadata || {};
    return {
      text: cparts.filter((p) => typeof p.text === 'string' && !p.thought).map((p) => p.text).join('\n'),
      toolCall: fc ? { name: fc.functionCall.name, input: fc.functionCall.args || {} } : null,
      usage: { input: u.promptTokenCount || 0, output: u.candidatesTokenCount || 0, cached: u.cachedContentTokenCount || 0 },
      truncated: cand.finishReason === 'MAX_TOKENS',
    };
  }

  if (cfg.kind === 'ollama') {
    const userMsg = { role: 'user', content: user };
    if (img) userMsg.images = [img.data];
    const body = {
      model: cfg.model,
      stream: false,
      think: false, // hybrid reasoning models otherwise spend the budget "thinking" and return empty content
      options: { temperature: 0.2, num_ctx: Number(cfg.numCtx) || DEFAULT_OLLAMA_CTX, num_predict: maxTokens },
      messages: [{ role: 'system', content: system }, ...history.map((h) => ({ role: h.role, content: h.text })), userMsg],
    };
    if (schema) body.format = schema; else if (json) body.format = 'json';
    const res = await request(`${cfg.baseUrl}/api/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, opts);
    const data = await res.json();
    let text = (data.message && data.message.content) || '';
    if (!text && data.message && data.message.thinking) {
      // Older Ollama builds ignore think:false; salvage a JSON object if one was finished there.
      const t = data.message.thinking;
      const a = t.indexOf('{');
      const b = t.lastIndexOf('}');
      if (a !== -1 && b > a) text = t.slice(a, b + 1);
    }
    if (!text) throw new ProviderError(`Ollama returned an empty message. Try a larger context window or a non-reasoning model. Response: ${JSON.stringify(data).slice(0, 300)}`);
    return {
      text,
      toolCall: null,
      usage: { input: data.prompt_eval_count || 0, output: data.eval_count || 0, cached: 0 },
      truncated: data.done_reason === 'length',
    };
  }

  // OpenAI-compatible: OpenAI, OpenRouter, LM Studio, vLLM, custom servers.
  const headers = { 'Content-Type': 'application/json' };
  if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;
  if (cfg.type === 'openrouter') headers['X-Title'] = 'Stelee';
  const body = {
    model: cfg.model,
    messages: [
      { role: 'system', content: system },
      ...history.map((h) => ({ role: h.role, content: h.text })),
      { role: 'user', content: img ? [{ type: 'text', text: user }, { type: 'image_url', image_url: { url: image } }] : user },
    ],
  };
  if (tools && tools.length) {
    body.tools = tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
    body.tool_choice = 'required';
  } else if (json && cfg.type === 'openai') {
    body.response_format = { type: 'json_object' };
  }
  const res = await request(`${cfg.baseUrl}/chat/completions`, { method: 'POST', headers, body: JSON.stringify(body) }, opts);
  const data = await res.json();
  const choice = (data.choices || [])[0] || {};
  const msg = choice.message || {};
  const call = (msg.tool_calls || [])[0];
  let toolCall = null;
  if (call && call.function) {
    const input = typeof call.function.arguments === 'string' ? safeJson(call.function.arguments) : call.function.arguments;
    toolCall = { name: call.function.name, input: input || {} };
  }
  const text = typeof msg.content === 'string' ? msg.content : Array.isArray(msg.content) ? msg.content.map((p) => p.text || '').join('\n') : '';
  if (!text && !toolCall) throw new ProviderError(`The model returned an empty message. Response: ${JSON.stringify(data).slice(0, 300)}`);
  const u = data.usage || {};
  return {
    text,
    toolCall,
    usage: { input: u.prompt_tokens || 0, output: u.completion_tokens || 0, cached: (u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens) || 0 },
    truncated: choice.finish_reason === 'length',
  };
}

// ---------------------------------------------------------------------
// streamChat()
// ---------------------------------------------------------------------

export async function* readLines(body) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      yield buf.slice(0, i).replace(/\r$/, '');
      buf = buf.slice(i + 1);
    }
  }
  buf += decoder.decode();
  if (buf) yield buf;
}

function sseData(line) {
  if (!line.startsWith('data:')) return null;
  const payload = line.slice(5).trim();
  if (!payload || payload === '[DONE]') return null;
  return safeJson(payload);
}

/** Streams plain text. onDelta(chunk) is called for each piece. */
export async function streamChat({ config, system, user, signal, onDelta, maxTokens = 2048 }) {
  const cfg = resolveConfig(config);
  if (!cfg.model) throw new ProviderError('No model name set. Pick one in the Model tab.');
  if (cfg.preset.needsKey && !cfg.apiKey) throw new ProviderError(`${cfg.preset.label} needs an API key.`);
  const opts = { signal, timeoutMs: DEFAULT_TIMEOUT_MS, cfg };
  let text = '';
  const usage = { input: 0, output: 0, cached: 0 };
  const emit = (t) => { if (t) { text += t; onDelta && onDelta(t); } };

  try {
    if (cfg.kind === 'anthropic') {
      const res = await request(`${cfg.baseUrl}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': cfg.apiKey || '', 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true' },
        body: JSON.stringify({ model: cfg.model, max_tokens: maxTokens, stream: true, system, messages: [{ role: 'user', content: user }] }),
      }, opts);
      for await (const line of readLines(res.body)) {
        const ev = sseData(line);
        if (!ev) continue;
        if (ev.type === 'content_block_delta' && ev.delta && ev.delta.type === 'text_delta') emit(ev.delta.text);
        if (ev.type === 'message_start' && ev.message && ev.message.usage) usage.input = ev.message.usage.input_tokens || 0;
        if (ev.type === 'message_delta' && ev.usage) usage.output = ev.usage.output_tokens || 0;
      }
    } else if (cfg.kind === 'gemini') {
      const res = await request(`${cfg.baseUrl}/models/${encodeURIComponent(cfg.model)}:streamGenerateContent?alt=sse`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': cfg.apiKey || '' },
        body: JSON.stringify({ systemInstruction: { parts: [{ text: system }] }, contents: [{ role: 'user', parts: [{ text: user }] }] }),
      }, opts);
      for await (const line of readLines(res.body)) {
        const ev = sseData(line);
        if (!ev) continue;
        for (const p of ((ev.candidates || [])[0] || {}).content?.parts || []) if (!p.thought) emit(p.text);
        if (ev.usageMetadata) { usage.input = ev.usageMetadata.promptTokenCount || 0; usage.output = ev.usageMetadata.candidatesTokenCount || 0; }
      }
    } else if (cfg.kind === 'ollama') {
      const res = await request(`${cfg.baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: cfg.model, stream: true, think: false, options: { temperature: 0.3, num_ctx: Number(cfg.numCtx) || DEFAULT_OLLAMA_CTX }, messages: [{ role: 'system', content: system }, { role: 'user', content: user }] }),
      }, opts);
      for await (const line of readLines(res.body)) {
        const ev = safeJson(line);
        if (!ev) continue;
        emit(ev.message && ev.message.content);
        if (ev.done) { usage.input = ev.prompt_eval_count || 0; usage.output = ev.eval_count || 0; }
      }
    } else {
      const headers = { 'Content-Type': 'application/json' };
      if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;
      const res = await request(`${cfg.baseUrl}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ model: cfg.model, stream: true, messages: [{ role: 'system', content: system }, { role: 'user', content: user }] }),
      }, opts);
      for await (const line of readLines(res.body)) {
        const ev = sseData(line);
        if (!ev) continue;
        emit((((ev.choices || [])[0] || {}).delta || {}).content);
        if (ev.usage) { usage.input = ev.usage.prompt_tokens || 0; usage.output = ev.usage.completion_tokens || 0; }
      }
    }
  } catch (err) {
    if (signal && signal.aborted) throw new ProviderError('Stopped.', { aborted: true });
    throw err;
  }
  return { text, usage };
}

// ---------------------------------------------------------------------
// listModels()
// ---------------------------------------------------------------------

export async function listModels(config, signal) {
  const cfg = resolveConfig(config);
  if (!cfg.baseUrl) throw new ProviderError('No base URL set.');
  if (cfg.preset.needsKey && !cfg.apiKey) throw new ProviderError(`${cfg.preset.label} needs an API key.`);
  const opts = { signal, timeoutMs: 15000, cfg };
  if (cfg.kind === 'ollama') {
    const data = await (await request(`${cfg.baseUrl}/api/tags`, { method: 'GET' }, opts)).json();
    return (data.models || []).map((m) => m.name).sort();
  }
  if (cfg.kind === 'anthropic') {
    const data = await (await request(`${cfg.baseUrl}/models?limit=100`, {
      method: 'GET',
      headers: { 'x-api-key': cfg.apiKey || '', 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true' },
    }, opts)).json();
    return (data.data || []).map((m) => m.id);
  }
  if (cfg.kind === 'gemini') {
    const data = await (await request(`${cfg.baseUrl}/models?pageSize=200`, { method: 'GET', headers: { 'x-goog-api-key': cfg.apiKey || '' } }, opts)).json();
    return (data.models || [])
      .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
      .map((m) => m.name.replace(/^models\//, ''));
  }
  const headers = {};
  if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;
  const data = await (await request(`${cfg.baseUrl}/models`, { method: 'GET', headers }, opts)).json();
  return (data.data || []).map((m) => m.id).sort();
}

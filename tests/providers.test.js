// Request shapes per provider, with fetch mocked.

import test from 'node:test';
import assert from 'node:assert/strict';
import { chat, listModels, streamChat } from '../lib/providers.js';

function mockFetch(handler) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url, init, body: init.body ? JSON.parse(init.body) : null });
    return handler(url, init);
  };
  return calls;
}
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
const TOOLS = [{ name: 'click', description: 'd', parameters: { type: 'object', properties: { index: { type: 'integer' } }, required: ['index'] } }];

test('ollama: sets num_ctx, uses schema only when asked', async () => {
  const calls = mockFetch(() => json({ message: { content: '{"a":1}' }, prompt_eval_count: 5, eval_count: 2 }));
  const r = await chat({ config: { type: 'ollama', model: 'llama3.1', numCtx: 32768 }, system: 's', user: 'u', schema: { type: 'object' } });
  assert.equal(calls[0].body.options.num_ctx, 32768);
  assert.deepEqual(calls[0].body.format, { type: 'object' });
  assert.equal(r.usage.input, 5);
  await chat({ config: { type: 'ollama', model: 'llama3.1' }, system: 's', user: 'u' });
  assert.equal(calls[1].body.format, undefined); // plain chat is not forced into JSON
  assert.equal(calls[1].body.options.num_ctx, 16384);
});

test('gemini: key goes in a header, never the URL', async () => {
  const calls = mockFetch(() => json({ candidates: [{ content: { parts: [{ functionCall: { name: 'click', args: { index: 2 } } }] } }] }));
  const r = await chat({ config: { type: 'gemini', model: 'gemini-x', apiKey: 'SECRET' }, system: 's', user: 'u', tools: TOOLS });
  assert.doesNotMatch(calls[0].url, /SECRET/);
  assert.equal(calls[0].init.headers['x-goog-api-key'], 'SECRET');
  assert.equal(calls[0].body.toolConfig.functionCallingConfig.mode, 'ANY');
  assert.deepEqual(r.toolCall, { name: 'click', input: { index: 2 } });
});

test('anthropic: cached system prompt, forced tool use, usage incl. cache', async () => {
  const calls = mockFetch(() => json({
    content: [{ type: 'tool_use', name: 'click', input: { index: 1 } }],
    usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 900 },
  }));
  const r = await chat({ config: { type: 'anthropic', model: 'claude-sonnet-5-5', apiKey: 'k' }, system: 'S', user: 'U', tools: TOOLS, image: 'data:image/jpeg;base64,AAAA' });
  const b = calls[0].body;
  assert.deepEqual(b.system[0].cache_control, { type: 'ephemeral' });
  assert.deepEqual(b.tool_choice, { type: 'any' });
  assert.equal(b.messages[0].content[0].type, 'image');
  assert.deepEqual(r.toolCall, { name: 'click', input: { index: 1 } });
  assert.deepEqual(r.usage, { input: 1000, output: 20, cached: 900 });
});

test('openai-compatible: tool call arguments are parsed', async () => {
  mockFetch(() => json({ choices: [{ message: { tool_calls: [{ function: { name: 'click', arguments: '{"index":5}' } }] } }], usage: { prompt_tokens: 7, completion_tokens: 1 } }));
  const r = await chat({ config: { type: 'openai', model: 'gpt', apiKey: 'k' }, system: 's', user: 'u', tools: TOOLS });
  assert.deepEqual(r.toolCall, { name: 'click', input: { index: 5 } });
});

test('tool-unsupported errors are flagged so the agent can fall back', async () => {
  mockFetch(() => json({ error: { message: 'This model does not support tools' } }, 400));
  await assert.rejects(
    chat({ config: { type: 'lmstudio', model: 'm' }, system: 's', user: 'u', tools: TOOLS }),
    (err) => err.toolsUnsupported === true,
  );
});

test('helpful errors: missing key, unreachable local server, ollama 403', async () => {
  await assert.rejects(chat({ config: { type: 'openai', model: 'm' }, system: 's', user: 'u' }), /needs an API key/);
  globalThis.fetch = async () => { throw new TypeError('Failed to fetch'); };
  await assert.rejects(chat({ config: { type: 'ollama', model: 'm' }, system: 's', user: 'u' }), /Is Ollama running/);
  mockFetch(() => new Response('forbidden', { status: 403 }));
  await assert.rejects(chat({ config: { type: 'ollama', model: 'm' }, system: 's', user: 'u' }), /OLLAMA_ORIGINS/);
});

test('streaming: SSE (OpenAI) and NDJSON (Ollama)', async () => {
  const sse = 'data: {"choices":[{"delta":{"content":"Hel"}}]}\n\ndata: {"choices":[{"delta":{"content":"lo"}}]}\n\ndata: [DONE]\n\n';
  mockFetch(() => new Response(sse, { status: 200 }));
  let got = '';
  const r = await streamChat({ config: { type: 'openai', model: 'm', apiKey: 'k' }, system: 's', user: 'u', onDelta: (t) => { got += t; } });
  assert.equal(r.text, 'Hello');
  assert.equal(got, 'Hello');

  const nd = '{"message":{"content":"A"},"done":false}\n{"message":{"content":"B"},"done":true,"prompt_eval_count":3,"eval_count":2}\n';
  mockFetch(() => new Response(nd, { status: 200 }));
  const o = await streamChat({ config: { type: 'ollama', model: 'm' }, system: 's', user: 'u' });
  assert.equal(o.text, 'AB');
  assert.equal(o.usage.input, 3);
});

test('listModels', async () => {
  mockFetch(() => json({ models: [{ name: 'qwen3:8b' }, { name: 'llama3.1:8b' }] }));
  assert.deepEqual(await listModels({ type: 'ollama' }), ['llama3.1:8b', 'qwen3:8b']);
  mockFetch(() => json({ models: [{ name: 'models/g-1', supportedGenerationMethods: ['generateContent'] }, { name: 'models/embed', supportedGenerationMethods: ['embedContent'] }] }));
  assert.deepEqual(await listModels({ type: 'gemini', apiKey: 'k' }), ['g-1']);
});

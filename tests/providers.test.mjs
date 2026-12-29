import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('../worker/index.js', import.meta.url), 'utf8');
const landing = await readFile(new URL('../worker/landing.mjs', import.meta.url), 'utf8');
const landingUrl = `data:text/javascript;base64,${Buffer.from(landing).toString('base64')}`;
const worker = (await import(`data:text/javascript;base64,${Buffer.from(source.replace("'./landing.mjs'", `'${landingUrl}'`)).toString('base64')}`)).default;
const db = { prepare() { return { bind() { return { async first() { return { count: 1 }; } }; } }; } };
const textObservation = { goal: 'Find the menu', text: 'Menu', url: 'https://example.com/', width: 100, height: 100, steps: [] };
const visionObservation = { ...textObservation, image: 'YWJj' };
const request = (body, path = '/agent') => new Request(`https://worker.example${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const click = (extra = {}) => ({ type: 'click', x: 10, y: 20, description: 'Open menu', ...extra });

const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';
const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';
const keys = { GEMINI_API_KEY: 'gemini-key', GROQ_API_KEY: 'groq-key', OPENROUTER_API_KEY: 'openrouter-key' };

const geminiReply = (text, status = 200, detail = '') => status === 200
  ? Response.json({ candidates: [{ content: { role: 'model', parts: [{ text: typeof text === 'string' ? text : JSON.stringify(text) }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 5 } })
  : Response.json({ error: { message: detail || 'gemini failed' } }, { status });
const openaiReply = (text, { status = 200, detail = '', finish = 'stop', empty = false } = {}) => status === 200
  ? Response.json({
    choices: [{ message: { role: 'assistant', content: empty ? '' : (typeof text === 'string' ? text : JSON.stringify(text)) }, finish_reason: finish }],
    usage: { prompt_tokens: 13, completion_tokens: 4 }
  })
  : Response.json({ error: { message: detail || 'provider failed' } }, { status });

function mockFetch(handler) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const href = String(url);
    const provider = href.includes('generativelanguage') ? 'gemini' : href.includes('api.groq.com') ? 'groq' : href.includes('openrouter.ai') ? 'openrouter' : 'other';
    const call = { url: href, provider, body: options.body ? JSON.parse(options.body) : null, headers: options.headers || {} };
    calls.push(call);
    return handler(call, calls.length - 1);
  };
  return { calls, providers: () => calls.map(call => call.provider), restore: () => { globalThis.fetch = original; } };
}
const timeoutError = () => Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
const openaiSaid = call => call.body.messages.at(-1).content;

test('text rounds go to the cheapest configured model in order: Gemini, Groq, then OpenRouter', async () => {
  const first = mockFetch(() => geminiReply({ actions: [click()] }));
  try {
    const response = await worker.fetch(request(textObservation), { DB: db, ...keys });
    assert.equal(response.status, 200);
    const out = await response.json();
    assert.equal(out.provider, 'gemini');
    assert.equal(out.model, 'gemini-3.5-flash-lite');
    assert.equal(out.action.type, 'click', 'actions from Gemini still validate');
    assert.deepEqual(first.providers(), ['gemini'], 'the first provider answers, so later ones are not called');
  } finally { first.restore(); }

  const second = mockFetch(call => {
    if (call.provider === 'gemini') return geminiReply('', 429, 'quota exceeded');
    return openaiReply({ actions: [click()] });
  });
  try {
    const response = await worker.fetch(request(textObservation), { DB: db, ...keys });
    assert.equal(response.status, 200);
    const out = await response.json();
    assert.equal(out.provider, 'groq');
    assert.equal(out.model, 'openai/gpt-oss-20b');
    assert.equal(out.action.type, 'click');
    assert.deepEqual(second.providers(), ['gemini', 'gemini', 'groq'], 'a Gemini rate limit moves to Groq without calling OpenRouter');
    const groqCall = second.calls.at(-1);
    assert.equal(groqCall.url, GROQ_URL);
    assert.equal(groqCall.headers.Authorization, 'Bearer groq-key');
    assert.equal(groqCall.headers['Content-Type'], 'application/json');
    assert.equal(groqCall.body.model, 'openai/gpt-oss-20b');
    assert.equal(groqCall.body.max_tokens, 2400);
    assert.equal(groqCall.body.temperature, 0);
    assert.deepEqual(groqCall.body.response_format, { type: 'json_object' }, 'the same JSON contract is requested');
    assert.equal(groqCall.body.messages[0].role, 'user');
    assert.match(groqCall.body.messages[0].content, /Find the menu/);
  } finally { second.restore(); }

  const third = mockFetch(call => {
    if (call.provider === 'gemini') return geminiReply('', 429, 'quota exceeded');
    if (call.provider === 'groq') return openaiReply(null, { status: 429, detail: 'rate limit' });
    return openaiReply({ actions: [click()] });
  });
  try {
    const response = await worker.fetch(request(textObservation), { DB: db, ...keys });
    assert.equal(response.status, 200);
    const out = await response.json();
    assert.equal(out.provider, 'openrouter');
    assert.equal(out.model, 'z-ai/glm-5.3:free');
    assert.equal(out.action.type, 'click');
    assert.deepEqual(third.providers(), ['gemini', 'gemini', 'groq', 'groq', 'openrouter']);
    const openrouterCall = third.calls.at(-1);
    assert.equal(openrouterCall.url, OPENROUTER_URL);
    assert.equal(openrouterCall.headers.Authorization, 'Bearer openrouter-key');
    assert.equal(openrouterCall.body.model, 'z-ai/glm-5.3:free');
  } finally { third.restore(); }
});

test('a rate limit moves to the next provider', async () => {
  const mock = mockFetch(call => call.provider === 'groq'
    ? openaiReply(null, { status: 429, detail: 'rate limit reached' })
    : openaiReply({ actions: [click()] }));
  try {
    const response = await worker.fetch(request(textObservation), { DB: db, GROQ_API_KEY: 'groq-key', OPENROUTER_API_KEY: 'openrouter-key' });
    assert.equal(response.status, 200);
    const out = await response.json();
    assert.equal(out.provider, 'openrouter');
    assert.equal(out.action.type, 'click');
    assert.deepEqual(mock.providers(), ['groq', 'groq', 'openrouter']);
  } finally { mock.restore(); }
});

test('a timeout moves to the next provider', async () => {
  const mock = mockFetch(call => {
    if (call.provider === 'groq') throw timeoutError();
    return openaiReply({ actions: [click()] });
  });
  try {
    const response = await worker.fetch(request(textObservation), { DB: db, GROQ_API_KEY: 'groq-key', OPENROUTER_API_KEY: 'openrouter-key' });
    assert.equal(response.status, 200);
    const out = await response.json();
    assert.equal(out.provider, 'openrouter');
    assert.equal(out.action.type, 'click');
    assert.deepEqual(mock.providers(), ['groq', 'groq', 'openrouter']);
  } finally { mock.restore(); }
});

test('a missing model moves to the next provider', async () => {
  const mock = mockFetch(call => call.provider === 'groq'
    ? openaiReply(null, { status: 404, detail: 'The model `openai/gpt-oss-20b` does not exist' })
    : openaiReply({ actions: [click()] }));
  try {
    const response = await worker.fetch(request(textObservation), { DB: db, GROQ_API_KEY: 'groq-key', OPENROUTER_API_KEY: 'openrouter-key' });
    assert.equal(response.status, 200);
    const out = await response.json();
    assert.equal(out.provider, 'openrouter');
    assert.equal(out.action.type, 'click');
    assert.deepEqual(mock.providers(), ['groq', 'groq', 'openrouter'], 'a missing model moves to the next model, then the next provider');
  } finally { mock.restore(); }
});

test('an empty reply moves to the next provider', async () => {
  const mock = mockFetch(call => call.provider === 'groq'
    ? openaiReply(null, { empty: true, finish: 'stop' })
    : openaiReply({ actions: [click()] }));
  try {
    const response = await worker.fetch(request(textObservation), { DB: db, GROQ_API_KEY: 'groq-key', OPENROUTER_API_KEY: 'openrouter-key' });
    assert.equal(response.status, 200);
    const out = await response.json();
    assert.equal(out.provider, 'openrouter');
    assert.equal(out.action.type, 'click');
    assert.deepEqual(mock.providers(), ['groq', 'groq', 'openrouter']);
  } finally { mock.restore(); }
});

test('a provider with no key is skipped, and no key at all gives a clear error', async () => {
  const groqOnly = mockFetch(call => openaiReply({ actions: [click()] }));
  try {
    const response = await worker.fetch(request(textObservation), { DB: db, GROQ_API_KEY: 'groq-key' });
    assert.equal(response.status, 200);
    const out = await response.json();
    assert.equal(out.provider, 'groq');
    assert.deepEqual(groqOnly.providers(), ['groq'], 'Gemini and OpenRouter have no key, so neither is called');
  } finally { groqOnly.restore(); }

  const noGroq = mockFetch(call => call.provider === 'gemini'
    ? geminiReply('', 429, 'quota exceeded')
    : openaiReply({ actions: [click()] }));
  try {
    const response = await worker.fetch(request(textObservation), { DB: db, GEMINI_API_KEY: 'gemini-key', OPENROUTER_API_KEY: 'openrouter-key' });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).provider, 'openrouter');
    assert.deepEqual(noGroq.providers(), ['gemini', 'gemini', 'openrouter'], 'Groq is skipped when GROQ_API_KEY is unset');
  } finally { noGroq.restore(); }

  const none = mockFetch(() => { throw new Error('fetch must not run without a key'); });
  try {
    const response = await worker.fetch(request(textObservation), { DB: db });
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /GEMINI_API_KEY/);
    assert.equal(none.calls.length, 0);
  } finally { none.restore(); }
});

test('vision stays Gemini first, falls back to OpenRouter vision, and names the missing capability', async () => {
  const fallback = mockFetch(call => call.provider === 'gemini'
    ? geminiReply('', 429, 'quota exceeded')
    : openaiReply({ actions: [click()] }));
  try {
    const response = await worker.fetch(request(visionObservation), { DB: db, ...keys });
    assert.equal(response.status, 200);
    const out = await response.json();
    assert.equal(out.provider, 'openrouter');
    assert.equal(out.model, 'google/gemma-4-31b-it:free', 'OpenRouter uses its vision model, not its text model');
    assert.equal(out.action.type, 'click');
    assert.deepEqual(fallback.providers(), ['gemini', 'gemini', 'openrouter'], 'Groq is never asked to take an image');
    const call = fallback.calls.at(-1);
    assert.equal(call.url, OPENROUTER_URL);
    assert.ok(Array.isArray(call.body.messages[0].content), 'the image travels as an image_url content part');
    assert.equal(call.body.messages[0].content[0].type, 'text');
    assert.deepEqual(call.body.messages[0].content[1], { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,YWJj' } });
  } finally { fallback.restore(); }

  const override = mockFetch(() => openaiReply({ actions: [click()] }));
  try {
    const response = await worker.fetch(request(visionObservation), { DB: db, OPENROUTER_API_KEY: 'openrouter-key', OPENROUTER_VISION_MODEL: 'vendor/vision-cheap' });
    assert.equal(response.status, 200);
    const out = await response.json();
    assert.equal(out.provider, 'openrouter');
    assert.equal(out.model, 'vendor/vision-cheap');
    assert.equal(override.calls[0].body.model, 'vendor/vision-cheap');
  } finally { override.restore(); }

  const groqOnly = mockFetch(() => { throw new Error('fetch must not run without a vision provider'); });
  try {
    const response = await worker.fetch(request(visionObservation), { DB: db, GROQ_API_KEY: 'groq-key' });
    assert.equal(response.status, 400);
    const message = (await response.json()).error;
    assert.match(message, /No configured provider can take an image/);
    assert.match(message, /GEMINI_API_KEY|OPENROUTER_API_KEY/);
    assert.equal(groqOnly.calls.length, 0);
  } finally { groqOnly.restore(); }
});

test('JSON actions from an OpenAI-compatible provider get the same validation and correction', async () => {
  const mock = mockFetch((call, index) => index === 0
    ? openaiReply({ actions: [click({ x: 5000 })] })
    : openaiReply({ actions: [click()] }));
  try {
    const response = await worker.fetch(request(textObservation), { DB: db, GROQ_API_KEY: 'groq-key' });
    assert.equal(response.status, 200);
    const out = await response.json();
    assert.equal(out.provider, 'groq');
    assert.equal(out.retried, true);
    assert.equal(out.action.type, 'click');
    assert.equal(out.action.x, 10);
    assert.equal(mock.calls.length, 2);
    assert.equal(mock.calls[0].body.model, 'openai/gpt-oss-20b');
    assert.match(openaiSaid(mock.calls[1]), /CORRECTION:/);
    assert.match(openaiSaid(mock.calls[1]), /viewport/);
  } finally { mock.restore(); }
});

test('GROQ_MODEL and OPENROUTER_MODEL override the default text models', async () => {
  const groq = mockFetch(() => openaiReply({ actions: [click()] }));
  try {
    const response = await worker.fetch(request(textObservation), { DB: db, GROQ_API_KEY: 'groq-key', GROQ_MODEL: 'vendor/groq-cheap' });
    assert.equal(response.status, 200);
    const out = await response.json();
    assert.equal(out.provider, 'groq');
    assert.equal(out.model, 'vendor/groq-cheap');
    assert.equal(groq.calls[0].body.model, 'vendor/groq-cheap');
  } finally { groq.restore(); }

  const openrouter = mockFetch(() => openaiReply({ actions: [click()] }));
  try {
    const response = await worker.fetch(request(textObservation), { DB: db, OPENROUTER_API_KEY: 'openrouter-key', OPENROUTER_MODEL: 'vendor/openrouter-cheap' });
    assert.equal(response.status, 200);
    const out = await response.json();
    assert.equal(out.provider, 'openrouter');
    assert.equal(out.model, 'vendor/openrouter-cheap');
    assert.equal(openrouter.calls[0].body.model, 'vendor/openrouter-cheap');
  } finally { openrouter.restore(); }
});

test('plan, skill and judge endpoints can use Groq when Gemini is not configured', async () => {
  const plan = mockFetch(() => openaiReply({ steps: ['Open the menu', 'Read the hours'] }));
  try {
    const response = await worker.fetch(request({ goal: 'Find the menu', url: 'https://example.com/' }, '/plan'), { DB: db, GROQ_API_KEY: 'groq-key' });
    assert.equal(response.status, 200);
    const out = await response.json();
    assert.equal(out.provider, 'groq');
    assert.deepEqual(out.todos.map(todo => todo.title), ['Open the menu', 'Read the hours']);
    assert.equal(plan.calls[0].body.model, 'openai/gpt-oss-20b');
  } finally { plan.restore(); }

  const judge = mockFetch(() => openaiReply({ score: 1, passed: [1], failed: [], notes: 'Proof is in the trace.' }));
  try {
    const response = await worker.fetch(request({ goal: 'Find the menu', rubric: ['Open the menu'], transcript: '1. click OK' }, '/judge'), { DB: db, GROQ_API_KEY: 'groq-key' });
    assert.equal(response.status, 200);
    const out = await response.json();
    assert.equal(out.provider, 'groq');
    assert.equal(out.score, 1);
    assert.deepEqual(out.passed, [1]);
  } finally { judge.restore(); }
});

test('/health lists configured providers without printing any key', async () => {
  const response = await worker.fetch(new Request('https://worker.example/health'), { GEMINI_API_KEY: 'secret-gemini', GROQ_API_KEY: 'secret-groq' });
  assert.equal(response.status, 200);
  const raw = await response.text();
  assert.doesNotMatch(raw, /secret-gemini|secret-groq/, 'no key value may leave the Worker');
  const out = JSON.parse(raw);
  assert.equal(out.ok, true);
  assert.deepEqual(out.providers, { gemini: true, groq: true, openrouter: false });
  assert.equal(out.provider, 'gemini');
  assert.equal(out.model, 'gemini-3.5-flash-lite');
  assert.equal(out.models.groq, 'openai/gpt-oss-20b');
  assert.equal(out.audio, true);
  assert.deepEqual(out.vision, { gemini: true, openrouter: false });

  const groqOnly = await worker.fetch(new Request('https://worker.example/health'), { GROQ_API_KEY: 'secret-groq' });
  const body = await groqOnly.json();
  assert.deepEqual(body.providers, { gemini: false, groq: true, openrouter: false });
  assert.equal(body.provider, 'groq');
  assert.equal(body.model, 'openai/gpt-oss-20b');
  assert.equal(body.audio, false);
  assert.equal(body.db, false);
});

test('/transcribe needs Gemini and returns a clear message when only another key is set', async () => {
  const mock = mockFetch(() => { throw new Error('fetch must not run without GEMINI_API_KEY'); });
  try {
    const response = await worker.fetch(request({ audio: 'AAAA', mimeType: 'audio/wav' }, '/transcribe'), { DB: db, GROQ_API_KEY: 'groq-key', OPENROUTER_API_KEY: 'openrouter-key' });
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /Transcription needs an audio-capable Gemini key\. Set GEMINI_API_KEY/);
    assert.equal(mock.calls.length, 0);
  } finally { mock.restore(); }
});

test('/write streams through Groq when Gemini is not configured', async () => {
  const chunks = ['Hello ', 'world'];
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), body: JSON.parse(options.body), headers: options.headers });
    const body = chunks.map(text => `data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: null }] })}\n\n`).join('') + 'data: [DONE]\n\n';
    return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  };
  try {
    const response = await worker.fetch(request({ goal: 'Fill the bio', brief: 'One short sentence', context: 'About', field: 'Bio' }, '/write'), { DB: db, GROQ_API_KEY: 'groq-key' });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /text\/event-stream/);
    const events = (await response.text()).split('\n\n').filter(Boolean).map(line => JSON.parse(line.replace(/^data: /, '')));
    assert.equal(events[0].provider, 'groq');
    assert.equal(events[0].model, 'openai/gpt-oss-20b');
    assert.equal(events.filter(event => event.text).map(event => event.text).join(''), 'Hello world');
    assert.equal(events.at(-1).done, true);
    assert.equal(events.at(-1).chars, 11);
    assert.equal(calls[0].url, GROQ_URL);
    assert.equal(calls[0].headers.Authorization, 'Bearer groq-key');
    assert.equal(calls[0].body.model, 'openai/gpt-oss-20b');
    assert.equal(calls[0].body.stream, true);
  } finally { globalThis.fetch = original; }
});

test('an OpenRouter vision model that is dead or rate limited moves to the next free vision model', async () => {
  const dead = mockFetch((call, index) => index === 0
    ? openaiReply(null, { status: 404, detail: 'No endpoints found for google/gemma-4-31b-it:free.' })
    : openaiReply({ actions: [click()] }));
  try {
    const response = await worker.fetch(request(visionObservation), { DB: db, OPENROUTER_API_KEY: 'openrouter-key' });
    assert.equal(response.status, 200);
    const out = await response.json();
    assert.equal(out.provider, 'openrouter');
    assert.equal(out.model, 'nvidia/nemotron-3.5-super-vl:free', 'the next OpenRouter vision model answers');
    assert.equal(out.action.type, 'click');
    assert.deepEqual(dead.calls.map(call => call.body.model), ['google/gemma-4-31b-it:free', 'nvidia/nemotron-3.5-super-vl:free']);
    assert.deepEqual(dead.providers(), ['openrouter', 'openrouter']);
    assert.ok(Array.isArray(dead.calls[1].body.messages[0].content), 'the fallback call still carries the image');
  } finally { dead.restore(); }

  const rate = mockFetch((call, index) => index === 0
    ? openaiReply(null, { status: 429, detail: 'rate limit exceeded' })
    : openaiReply({ actions: [click()] }));
  try {
    const response = await worker.fetch(request(visionObservation), { DB: db, OPENROUTER_API_KEY: 'openrouter-key' });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).model, 'nvidia/nemotron-3.5-super-vl:free');
    assert.deepEqual(rate.calls.map(call => call.body.model), ['google/gemma-4-31b-it:free', 'nvidia/nemotron-3.5-super-vl:free']);
  } finally { rate.restore(); }
});

test('an env override is obeyed exactly, with no fallback models', async () => {
  const mock = mockFetch(call => openaiReply(null, { status: 404, detail: `The model \`${call.body.model}\` does not exist` }));
  try {
    const response = await worker.fetch(request(textObservation), { DB: db, OPENROUTER_API_KEY: 'openrouter-key', OPENROUTER_MODEL: 'vendor/paid-model' });
    assert.equal(response.status, 400, 'a 404 is a rejected request, not a 5xx or 429 retry');
    const out = await response.json();
    assert.equal(out.code, 'NO_PROVIDER');
    assert.equal(mock.calls.length, 1, 'only the overridden model is tried');
    assert.equal(mock.calls[0].body.model, 'vendor/paid-model');
    assert.match(out.error, /OpenRouter \(vendor\/paid-model\): 404 /);
  } finally { mock.restore(); }
});

test('a paid-model 402 moves on and is never retried as a loop', async () => {
  const single = mockFetch(() => openaiReply(null, { status: 402, detail: 'Insufficient credits' }));
  try {
    const response = await worker.fetch(request(textObservation), { DB: db, OPENROUTER_API_KEY: 'openrouter-key', OPENROUTER_MODEL: 'meta-llama/llama-3.1-8b-instruct' });
    assert.equal(response.status, 400, 'a 402 is a rejected request, not a 5xx or 429 retry');
    const out = await response.json();
    assert.equal(out.code, 'NO_PROVIDER');
    assert.equal(single.calls.length, 1, 'a 402 is final, so the same model is not called again');
    assert.equal(out.error, 'No model provider answered. OpenRouter (meta-llama/llama-3.1-8b-instruct): 402 Insufficient credits.');
  } finally { single.restore(); }

  const chain = mockFetch((call, index) => index === 0
    ? openaiReply(null, { status: 402, detail: 'Insufficient credits' })
    : openaiReply({ actions: [click()] }));
  try {
    const response = await worker.fetch(request(textObservation), { DB: db, OPENROUTER_API_KEY: 'openrouter-key' });
    assert.equal(response.status, 200);
    const out = await response.json();
    assert.equal(out.model, 'prime-intellect/intellect-4:free');
    assert.equal(chain.calls.length, 2, 'a 402 on the first candidate moves to the next candidate, not a retry');
    assert.deepEqual(chain.calls.map(call => call.body.model), ['z-ai/glm-5.3:free', 'prime-intellect/intellect-4:free']);
  } finally { chain.restore(); }
});

test('when every candidate fails the error lists each provider, model and reason', async () => {
  const mock = mockFetch(call => call.provider === 'groq'
    ? openaiReply(null, { status: 401, detail: 'Invalid API key' })
    : openaiReply(null, { status: 429, detail: 'rate limit exceeded' }));
  try {
    const response = await worker.fetch(request(textObservation), { DB: db, GROQ_API_KEY: 'groq-key', OPENROUTER_API_KEY: 'openrouter-key' });
    assert.equal(response.status, 429, 'the last failure was a rate limit');
    const out = await response.json();
    assert.equal(out.code, 'NO_PROVIDER');
    assert.equal(out.error, 'No model provider answered. Groq (openai/gpt-oss-20b): 401 Invalid API key; Groq (openai/gpt-oss-120b): 401 Invalid API key; OpenRouter (z-ai/glm-5.3:free): 429 rate limit exceeded; OpenRouter (prime-intellect/intellect-4:free): 429 rate limit exceeded; OpenRouter (recursive/flint-v1.1:free): 429 rate limit exceeded.');
    assert.deepEqual(mock.calls.map(call => [call.provider, call.body.model]), [
      ['groq', 'openai/gpt-oss-20b'],
      ['groq', 'openai/gpt-oss-120b'],
      ['openrouter', 'z-ai/glm-5.3:free'],
      ['openrouter', 'prime-intellect/intellect-4:free'],
      ['openrouter', 'recursive/flint-v1.1:free']
    ]);
  } finally { mock.restore(); }
});

test('/write reports every failed candidate and keeps the last failure status', async () => {
  const mock = mockFetch(call => call.provider === 'groq'
    ? openaiReply(null, { status: 401, detail: 'Invalid API key' })
    : openaiReply(null, { status: 429, detail: 'quota exceeded' }));
  try {
    const response = await worker.fetch(request({ goal: 'Write it', brief: 'One line' }, '/write'), { DB: db, GROQ_API_KEY: 'groq-key', OPENROUTER_API_KEY: 'openrouter-key' });
    assert.equal(response.status, 429);
    const out = await response.json();
    assert.equal(out.code, 'NO_PROVIDER');
    assert.equal(out.error, 'No model provider could write that text. Groq (openai/gpt-oss-20b): 401 Invalid API key; Groq (openai/gpt-oss-120b): 401 Invalid API key; OpenRouter (z-ai/glm-5.3:free): 429 quota exceeded; OpenRouter (prime-intellect/intellect-4:free): 429 quota exceeded; OpenRouter (recursive/flint-v1.1:free): 429 quota exceeded.');
  } finally { mock.restore(); }
});

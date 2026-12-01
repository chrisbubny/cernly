/**
 * Resilience tests for /api/ask model fallback and error handling.
 *
 * Converted 2026-11-29 (Phase 0). The previous version re-implemented the
 * route's helpers (classifyHttpError, extractAnswer, a stale MODEL_PREFERENCE
 * list naming claude-3-5-haiku / claude-3-haiku, which production no longer
 * uses). It now drives the real POST handler in app/api/ask/route.js with
 * Clerk, lib/store.js and the Anthropic transport mocked, and asserts on what
 * the handler actually sends and returns.
 *
 * Intended behavior preserved (scenarios 1–6 of the original):
 *   1. success → answer returned; measured evidence in the system prompt
 *   2. 401/403 → loop aborted after one call; 400/404/429/503/529 → next model
 *   3. 200 with empty content → next model
 *   4. timeout → next model (not abort)
 *   5. recommendation lookup failure → request proceeds with report context, logged
 *   6. invalid payloads → no crash; next model; all-failed response
 *   + model chain order matches CLAUDE.md §5; reqId is a unique log key
 *
 * Newly exposed (characterization; flip when fixed):
 *   KI-17 (fixed in Step 2 PR 1): `_debug` carries fixed codes only — asserted below.
 *   KI-18 (fixed in Step 2 PR 3): no usable answer → slot released once — asserted below.
 *   D8: temporary AI failures are HTTP 503; provider rejections 500; never 200.
 */
import { test, mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

let report, recs, recsThrow, calls, script, reservations, releases;
mock.module('@clerk/nextjs/server', { namedExports: { auth: async () => ({ userId: 'owner' }) } });
mock.module(new URL('../lib/store.js', import.meta.url).href, { namedExports: {
  getReportBySlug: async () => structuredClone(report), getReport: async () => structuredClone(report),
  getRecommendationsByReport: async () => { if (recsThrow) throw new Error('DB connection timeout'); return structuredClone(recs); },
  reserveAskSlot: async () => { reservations++; return { allowed: true, count: 1, limit: 100, month: '2026-11-01' }; },
  releaseAskSlot: async (uid, month) => { releases.push([uid, month]); return true; },
} });
const { buildBaseRecommendations } = await import('../lib/recommendations.js');
const { assignIssueFingerprintIds } = await import('../lib/scoring.js');
const { POST } = await import('../app/api/ask/route.js');

const ok = text => Response.json({ stop_reason: 'end_turn', content: [{ type: 'text', text }] });
const status = (s, type = 'error') => new Response(JSON.stringify({ error: { type, message: 'x' } }), { status: s });
const timeout = () => { const e = new Error('The operation was aborted due to timeout'); e.name = 'TimeoutError'; throw e; };

beforeEach(() => {
  process.env.ANTHROPIC_API_KEY = 'sk-test-fake';
  report = { id: 1, userId: 'owner', url: 'https://site.test', scores: {}, issues: assignIssueFingerprintIds([{
    source: 'lighthouse', auditId: 'font-display-insight', area: 'Performance', severity: 'warning', message: 'Font display',
    items: [{ url: 'https://use.typekit.net/Omnes-Regular.ttf', label: 'Omnes-Regular.ttf', wastedMs: 60 }],
  }]) };
  recs = buildBaseRecommendations(report.issues, {});
  recsThrow = false; calls = []; reservations = 0; releases = [];
  script = [() => ok('Answer')];
  mock.method(console, 'error', () => {}); mock.method(console, 'log', () => {}); mock.method(console, 'warn', () => {});
  global.fetch = async (_u, o) => { const body = JSON.parse(o.body); calls.push(body); const step = script[Math.min(calls.length - 1, script.length - 1)]; return step(); };
});
const ask = (extra = {}) => POST(new Request('https://cernly.test/api/ask', { method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ question: 'Why is this happening?', reportId: 'slug', findingFingerprintId: report.issues[0].fingerprintId, ...extra }) }));

test('1. success: answer returned; measured evidence reaches the system prompt', async () => {
  const body = await (await ask()).json();
  assert.equal(body.answer, 'Answer');
  assert.equal(calls.length, 1);
  assert.match(calls[0].system, /Omnes-Regular\.ttf/);
});

test('model chain order matches CLAUDE.md §5 (haiku-5-5 → sonnet-5-5)', async () => {
  script = [() => status(529, 'overloaded_error'), () => ok('Answer')];
  await ask();
  assert.deepEqual(calls.map(c => c.model), ['claude-haiku-5-5', 'claude-sonnet-5-5']);
});

for (const s of [401, 403]) {
  test(`2. ${s} aborts the loop after one call`, async () => {
    script = [() => status(s, 'authentication_error')];
    const body = await (await ask()).json();
    assert.equal(calls.length, 1);
    assert.equal(body._debug.stage, 'anthropic_error');
    assert.equal(body._debug.status, s);
  });
  test(`D8: ${s} from the provider → HTTP 500, not retryable, no answer field, allowance released`, async () => {
    script = [() => status(s, 'authentication_error')];
    const res = await ask();
    assert.equal(res.status, 500);
    const body = await res.json();
    assert.equal(body.error, 'ai_request_rejected');
    assert.equal(body.retryable, false);
    assert.ok(!('answer' in body), 'a failure is never presented as an answer');
    assert.equal(body.allowanceReleased, true);
    assert.deepEqual(releases, [['owner', '2026-11-01']]);
  });
}
for (const s of [400, 404, 429, 503, 529]) {
  test(`2. ${s} retries the next model`, async () => {
    script = [() => status(s), () => ok('Answer')];
    const body = await (await ask()).json();
    assert.equal(calls.length, 2);
    assert.equal(body.answer, 'Answer');
  });
}

test('3. 200 with empty content tries the next model', async () => {
  script = [() => Response.json({ stop_reason: 'end_turn', content: [] }), () => ok('Answer')];
  assert.equal((await (await ask()).json()).answer, 'Answer');
  assert.equal(calls.length, 2);
});

test('4. timeout tries the next model', async () => {
  script = [timeout, () => ok('Answer')];
  assert.equal((await (await ask()).json()).answer, 'Answer');
  assert.equal(calls.length, 2);
});

test('5. recommendation lookup failure: request proceeds with report context', async () => {
  recsThrow = true;
  const body = await (await ask({ findingFingerprintId: undefined })).json();
  assert.equal(body.answer, 'Answer');
  assert.equal(calls.length, 1);
});

test('6. invalid payloads never crash; all models tried; all-failed response', async () => {
  for (const bad of [() => new Response('plain string', { status: 200 }), () => Response.json({ content: 'not an array' }), () => Response.json({ content: [{ type: 'image', source: {} }] }), () => Response.json(null)]) {
    calls = []; script = [bad];
    const res = await ask();
    assert.equal(res.status, 503, 'D8: temporary AI failure');
    const body = await res.json();
    assert.equal(body._debug.stage, 'all_models_failed');
    assert.ok(!('answer' in body));
    assert.equal(calls.length, 2, 'both models tried');
  }
});

test('reqId is a unique, log-searchable key on error responses', async () => {
  script = [() => status(401)];
  const ids = new Set();
  for (let i = 0; i < 20; i++) { const b = await (await ask()).json(); assert.match(b._debug.reqId, /^[a-z0-9]{8,}$/); ids.add(b._debug.reqId); }
  assert.equal(ids.size, 20);
});

// KI-17 fixed (Step 2 PR 1): _debug carries fixed codes only; detail stays in server logs.
const DEBUG_KEYS = new Set(['reqId', 'stage', 'status', 'errorType', 'lastFailure', 'lastStatus']);
const assertSafeDebug = (d, secret) => {
  for (const k of Object.keys(d)) assert.ok(DEBUG_KEYS.has(k), `unexpected _debug key ${k}`);
  assert.ok(!JSON.stringify(d).includes(secret), `_debug leaks ${secret}`);
};

test('KI-17: network error → _debug has a failure code, not the error text', async () => {
  script = [() => { throw new Error('connect ECONNREFUSED 10.0.0.5:443'); }];
  const body = await (await ask()).json();
  assert.deepEqual({ stage: body._debug.stage, lastFailure: body._debug.lastFailure }, { stage: 'all_models_failed', lastFailure: 'network_error' });
  assertSafeDebug(body._debug, 'ECONNREFUSED');
});

test('KI-17: provider error message never reaches _debug; its type identifier does', async () => {
  script = [() => new Response(JSON.stringify({ error: { type: 'overloaded_error', message: 'PROVIDER-SECRET-TEXT' } }), { status: 529 })];
  const body = await (await ask()).json();
  assert.equal(body._debug.lastFailure, 'status_529');
  assert.equal(body._debug.lastStatus, 529);
  assert.equal(body._debug.errorType, 'overloaded_error');
  assertSafeDebug(body._debug, 'PROVIDER-SECRET-TEXT');
});

test('KI-17: a non-identifier error type is replaced, never echoed', async () => {
  script = [() => new Response(JSON.stringify({ error: { type: 'Bad thing <script>' } }), { status: 401 })];
  const body = await (await ask()).json();
  assert.equal(body._debug.stage, 'anthropic_error');
  assert.equal(body._debug.errorType, 'unknown');
});

test('KI-17: timeout and empty content map to fixed codes', async () => {
  script = [timeout];
  assert.equal((await (await ask()).json())._debug.lastFailure, 'timeout');
  calls = []; script = [() => Response.json({ stop_reason: 'end_turn', content: [{ type: 'text', text: '   ' }] })];
  assert.equal((await (await ask()).json())._debug.lastFailure, 'empty_content');
});

// KI-18 fixed (Step 2 PR 3): a request that delivers no answer releases its slot, once.
test('KI-18: every model failing → 503 and the reserved slot is released exactly once', async () => {
  script = [() => status(529)];
  const res = await ask();
  assert.equal(res.status, 503);
  const body = await res.json();
  assert.equal(body.error, 'ai_unavailable');
  assert.equal(body.retryable, true);
  assert.equal(body.allowanceReleased, true);
  assert.match(body.message, /didn't count toward your monthly allowance/);
  assert.equal(reservations, 1);
  assert.deepEqual(releases, [['owner', '2026-11-01']]);
});

test('KI-18: a delivered answer is never released', async () => {
  script = [() => status(529), () => ok('Answer')];
  assert.equal((await (await ask()).json()).answer, 'Answer');
  assert.equal(releases.length, 0);
});

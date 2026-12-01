/**
 * __tests__/release1-auth-regression.mjs
 *
 * Release 1 security regressions — library level. Every assertion runs PRODUCTION
 * code (ADR-018; this file was source-text greps of routes and lib files — KI-25):
 *
 *   lib/stripe-session.js  isValidPaidStripeSession   (Stripe SDK mocked)
 *   lib/store.js           getReportsByDomain, reserveAskSlot, limit constants
 *                          (pg mocked via __tests__/helpers/pg-mock.mjs; the SQL and
 *                          bound parameters asserted are the ones actually executed)
 *   lib/analyzers/ai.js, lib/recommendations.js, lib/guidance.js
 *                          cost instrumentation (fetch mocked; console captured)
 *
 * Route-level gates (401 before work, PDF/report purchase checks, Ask quota order,
 * Pro scan limit) are in __tests__/release1-runtime-auth.mjs.
 *
 * Limits: pg is mocked, so the ON CONFLICT … WHERE ceiling is exercised against an
 * in-memory emulation of that statement. Real PostgreSQL concurrency is covered only
 * by __tests__/ask-quota-integration.mjs (npm test -- --with-db, non-production DB).
 */
import { test, mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { installPgMock } from './helpers/pg-mock.mjs';

// ── Mocks ────────────────────────────────────────────────────────────────────
const SESSIONS = {};
let stripeCalls = [];
class StripeStub {
  constructor(key) { this.key = key; }
  checkout = { sessions: { retrieve: async id => {
    stripeCalls.push(id);
    const s = SESSIONS[id];
    if (s instanceof Error) throw s;
    if (!s) { const e = new Error(`No such checkout.session: '${id}'`); e.type = 'StripeInvalidRequestError'; throw e; }
    return s;
  } } };
}
mock.module('stripe', { defaultExport: StripeStub });
const db = installPgMock();

const { isValidPaidStripeSession } = await import('../lib/stripe-session.js');
const store = await import('../lib/store.js');
const { runAssessment } = await import('../lib/analyzers/ai.js');
const { enrichRecommendationsWithAI, buildBaseRecommendations } = await import('../lib/recommendations.js');
const { generateGuidancePlan } = await import('../lib/guidance.js');

beforeEach(() => { db.reset(); stripeCalls = []; process.env.STRIPE_SECRET_KEY = 'sk_test_stub'; process.env.ANTHROPIC_API_KEY = 'sk-test-fake'; });
const quiet = async fn => { const saved = {}, logs = []; for (const m of ['log', 'warn', 'error', 'info']) { saved[m] = console[m]; console[m] = (...a) => logs.push(a.join(' ')); } try { return { value: await fn(), logs }; } finally { Object.assign(console, saved); } };

// ── Stripe session validation (fails closed) ─────────────────────────────────
const PAID = { payment_status: 'paid', mode: 'payment', metadata: { reportSlug: 'abc-123', reportId: '42' } };
Object.assign(SESSIONS, {
  cs_valid: PAID,
  cs_unpaid: { ...PAID, payment_status: 'unpaid' },
  cs_subscription: { ...PAID, mode: 'subscription' },
  cs_no_meta: { ...PAID, metadata: {} },
  cs_other_id: { ...PAID, metadata: { reportId: '99' } },
  cs_throws: new Error('stripe network down'),
  cs_getter_throws: { get payment_status() { throw new Error('boom'); }, mode: 'payment', metadata: PAID.metadata },
});

test('Stripe: a paid one-time session for this report passes', async () => {
  assert.equal(await isValidPaidStripeSession('cs_valid', 'abc-123', 42), true);
  assert.deepEqual(stripeCalls, ['cs_valid'], 'validated against Stripe, not trusted from the query string');
});

for (const [name, args] of [
  ['missing session id', [null, 'abc-123', 42]],
  ['non-string session id', [{ id: 'cs_valid' }, 'abc-123', 42]],
  ['arbitrary string that is not a Stripe session', ['arbitrary-string', 'abc-123', 42]],
  ['unpaid session', ['cs_unpaid', 'abc-123', 42]],
  ['subscription-mode session', ['cs_subscription', 'abc-123', 42]],
  ['session with no report metadata', ['cs_no_meta', 'abc-123', 42]],
  ['cross-report: different slug', ['cs_valid', 'different-slug', 42]],
  ['cross-report: different integer id', ['cs_other_id', null, 42]],
  ['Stripe API error', ['cs_throws', 'abc-123', 42]],
  ['exception while reading the session', ['cs_getter_throws', 'abc-123', 42]],
]) {
  test(`Stripe: ${name} → false (fail closed)`, async () => {
    const { value } = await quiet(() => isValidPaidStripeSession(...args));
    assert.equal(value, false);
  });
}

test('Stripe: no STRIPE_SECRET_KEY → false without calling Stripe', async () => {
  delete process.env.STRIPE_SECRET_KEY;
  const { value } = await quiet(() => isValidPaidStripeSession('cs_valid', 'abc-123', 42));
  assert.equal(value, false);
  assert.equal(stripeCalls.length, 0);
});

// ── Scan history isolation ───────────────────────────────────────────────────
for (const uid of [null, undefined, '']) {
  test(`getReportsByDomain(${JSON.stringify(uid)}) fails closed with no query`, async () => {
    assert.deepEqual(await store.getReportsByDomain('site.test', uid), []);
    assert.equal(db.calls.length, 0);
  });
}

test('getReportsByDomain filters by the caller with a bound parameter, never interpolation', async () => {
  db.onQuery(/FROM reports/, () => ({ rows: [{ id: 1, slug: 's', url: 'https://site.test/', scores: '{"performance":50}', ai_summary: null, created_at: '2026-11-01' }] }));
  const rows = await store.getReportsByDomain('www.site.test', "user_a' OR '1'='1");
  assert.equal(rows.length, 1);
  const { sql, params } = db.calls.find(c => /FROM reports/.test(c.sql));
  assert.match(sql, /AND user_id = \$2/);
  assert.equal(params[1], "user_a' OR '1'='1", 'user id travels as a parameter');
  assert.ok(!sql.includes('user_a'), 'user id never appears in SQL text');
});

// ── Limits ───────────────────────────────────────────────────────────────────
test('store exports FREE_SCAN_LIMIT=3, PRO_SCAN_LIMIT=15, ASK_LIMIT=100', () => {
  assert.equal(store.FREE_SCAN_LIMIT, 3);
  assert.equal(store.PRO_SCAN_LIMIT, 15);
  assert.equal(store.ASK_LIMIT, 100);
});

// ── Atomic Ask quota reservation ─────────────────────────────────────────────
// In-memory emulation of the executed statement: INSERT … ON CONFLICT DO UPDATE
// SET ask_count = ask_count + 1 WHERE ask_count < $2 RETURNING ask_count.
function emulateAskUsage(start = 0) {
  const state = { count: start };
  db.onQuery(/INSERT INTO ask_usage/, (sql, [, limit]) => {
    assert.match(sql, /WHERE ask_usage\.ask_count < \$2/, 'ceiling enforced in the UPDATE');
    assert.match(sql, /RETURNING ask_count/);
    assert.match(sql, /RETURNING ask_count, month::text AS month/, 'returns the charged month');
    if (state.count === 0) { state.count = 1; return { rows: [{ ask_count: 1, month: '2026-11-01' }] }; }
    if (state.count < limit) { state.count += 1; return { rows: [{ ask_count: state.count, month: '2026-11-01' }] }; }
    return { rows: [] };
  });
  return state;
}

test('reserveAskSlot: executes the ceiling statement with the user and ASK_LIMIT as parameters', async () => {
  emulateAskUsage();
  const r = await store.reserveAskSlot('user_a');
  assert.deepEqual(r, { allowed: true, count: 1, limit: 100, month: '2026-11-01' });
  const { params } = db.calls.find(c => /INSERT INTO ask_usage/.test(c.sql));
  assert.deepEqual(params, ['user_a', 100]);
});

test('reserveAskSlot: 0 rows returned (ceiling hit) → allowed:false', async () => {
  emulateAskUsage(100);
  assert.deepEqual(await store.reserveAskSlot('user_a'), { allowed: false, count: 100, limit: 100 });
});

test('reserveAskSlot: 120 concurrent requests → exactly 100 allowed (emulated statement)', async () => {
  const state = emulateAskUsage();
  const results = await Promise.all(Array.from({ length: 120 }, () => store.reserveAskSlot('user_a')));
  assert.equal(results.filter(r => r.allowed).length, 100);
  assert.equal(results.filter(r => !r.allowed).length, 20);
  assert.equal(state.count, 100, 'counter never exceeds the limit');
});

// ── Allowance release (KI-18 / D6) — statement shape; real-DB behaviour in ask-allowance-db
test('releaseAskSlot: one statement, scoped to the user AND the charged month, never below zero', async () => {
  db.onQuery(/UPDATE ask_usage/, () => ({ rows: [{ ask_count: 4 }], rowCount: 1 }));
  assert.equal(await store.releaseAskSlot('user_a', '2026-11-01'), true);
  const { sql, params } = db.calls.find(c => /UPDATE ask_usage/.test(c.sql));
  assert.match(sql, /SET ask_count = ask_count - 1/);
  assert.match(sql, /WHERE user_id = \$1 AND month = \$2::date AND ask_count > 0/);
  assert.deepEqual(params, ['user_a', '2026-11-01']);
});

test('releaseAskSlot: invalid month or user → false without a query', async () => {
  for (const [u, m] of [['user_a', undefined], ['user_a', 'November'], ['user_a', "2026-11-01'; drop"], ['', '2026-11-01']]) {
    assert.equal(await store.releaseAskSlot(u, m), false);
  }
  assert.equal(db.calls.length, 0);
});

// ── Cost instrumentation in every AI caller ──────────────────────────────────
// (AI Summary: __tests__/ai-summary-token-budget.mjs; Ask: release1-runtime-auth.mjs)
const usageReply = text => async () => Response.json({ model: 'claude-haiku-5-5', stop_reason: 'end_turn', usage: { input_tokens: 1234, output_tokens: 321 }, content: [{ type: 'text', text }] });
const ISSUES = [{ fingerprintId: 'seo:meta_desc_missing', canonicalFingerprintId: 'seo:meta_desc_missing', source: 'seo', checkId: 'meta_desc_missing', severity: 'critical', area: 'SEO', message: 'Meta description is missing', fix: 'Add one.' }];
const RECS = buildBaseRecommendations(ISSUES, {});
const SCORES = { performance: 50, seo: 60, security: 70, accessibility: 80 };
const STATUSES = { performance: { status: 'completed' }, seo: { status: 'completed' }, security: { status: 'completed' }, accessibility: { status: 'completed' } };

// Guidance logs cost on ai_success only (after validation), so it gets a valid plan;
// the others log on api_success, before parsing.
const VALID_PLAN = JSON.stringify({ evidenceSummary: 'Meta description is missing on this page.', steps: [{ title: 'Add a meta description', owner: { action: 'Write one sentence describing the page.' }, developer: { action: 'Add <meta name="description"> to the head.' } }] });
for (const [label, run, text] of [
  ['Assessment (lib/analyzers/ai.js)', () => runAssessment({ url: 'https://site.test/', recommendations: RECS, scores: SCORES, auditStatuses: STATUSES, issues: ISSUES }), 'not json'],
  ['Recommendation enrichment (lib/recommendations.js)', () => enrichRecommendationsWithAI(RECS, { url: 'https://site.test/', scores: SCORES, auditStatuses: STATUSES }), 'not json'],
  ['Guidance (lib/guidance.js)', () => generateGuidancePlan(RECS[0], 'site.test', 'owner', null, null, 'https://site.test/'), VALID_PLAN],
]) {
  test(`${label}: logs input_tokens, output_tokens and est_cost_usd; never the API key`, async () => {
    globalThis.fetch = usageReply(text);
    const { logs } = await quiet(async () => { try { await run(); } catch { /* output validity is not under test */ } });
    const line = logs.find(l => /input_tokens\D+1234/.test(l));
    assert.ok(line, `a cost line is logged (got: ${logs.slice(0, 3).join(' | ')})`);
    assert.match(line, /output_tokens\D+321/);
    assert.match(line, /est_cost_usd/);
    assert.ok(!logs.some(l => l.includes('sk-test-fake')), 'API key never logged');
  });
}

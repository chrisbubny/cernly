/**
 * __tests__/release1-runtime-auth.mjs
 *
 * Release 1 authorization and quota behaviour at the ROUTE level. Every test calls a
 * PRODUCTION route handler (ADR-018; this file previously re-implemented each
 * decision as a local function and grepped lib/store.js — KI-25):
 *
 *   POST /api/analyze            app/api/analyze/route.js
 *   POST /api/ask                app/api/ask/route.js
 *   GET  /api/scan-history       app/api/scan-history/route.js
 *   GET  /api/report             app/api/report/route.js
 *   GET  /api/report/[slug]/pdf  app/api/report/[slug]/pdf/route.js
 *
 * Mocked (I/O only): Clerk auth, lib/store.js, lib/stripe-session.js, network fetch
 * (Anthropic and analyzers), lib/proxy-fetch.js, and the PDF JSX render boundary.
 * lib/report-access.js runs for real.
 *
 * Library-level checks (Stripe session validation, SQL isolation, quota ceiling,
 * cost logging in non-route AI callers) are in __tests__/release1-auth-regression.mjs.
 * Not established here: a running Next.js server, real PostgreSQL concurrency
 * (ask-quota-integration.mjs, --with-db), live Clerk/Stripe/Anthropic.
 */
import { test, mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

// ── State + mocks ────────────────────────────────────────────────────────────
let viewer, authThrows, report, subscription, monthly, validSession, reservation, reserveThrows, releaseBehavior, lockOk, calls, fetches, anthropic;
const rec = (name, ...a) => calls.push([name, ...a]);

mock.module('@clerk/nextjs/server', { namedExports: { auth: async () => { if (authThrows) throw new Error('clerk down'); return { userId: viewer }; } } });
mock.module(new URL('../lib/store.js', import.meta.url).href, { namedExports: {
  FREE_SCAN_LIMIT: 3, PRO_SCAN_LIMIT: 15, ASK_LIMIT: 100,
  getReport:                  async id => { rec('getReport', id); return report && structuredClone(report); },
  getReportBySlug:            async s => { rec('getReportBySlug', s); return report && structuredClone(report); },
  getRecommendationsByReport: async id => { rec('getRecommendationsByReport', id); return []; },
  reserveAskSlot:             async uid => { rec('reserveAskSlot', uid); if (reserveThrows) throw new Error('db down'); return reservation; },
  releaseAskSlot:             async (uid, month) => { rec('releaseAskSlot', uid, month); return releaseBehavior(); },
  getReportsByDomain:         async (...a) => { rec('getReportsByDomain', ...a); return []; },
  getReportsByDomainFull:     async (...a) => { rec('getReportsByDomainFull', ...a); return []; },
  getUserSubscription:        async uid => { rec('getUserSubscription', uid); return subscription; },
  getMonthlyScansCount:       async uid => { rec('getMonthlyScansCount', uid); return monthly; },
  tryScanLock:                async uid => { rec('tryScanLock', uid); return lockOk ? { release: async () => {} } : null; },
  saveReport: async () => { rec('saveReport'); throw new Error('not under test'); },
  saveRecommendations: async () => rec('saveRecommendations'), ensureRecommendationsTable: async () => {}, ensureAssessmentColumns: async () => {}, updateReportAssessment: async () => {},
} });
mock.module(new URL('../lib/stripe-session.js', import.meta.url).href, { namedExports: {
  isValidPaidStripeSession: async (...a) => { rec('isValidPaidStripeSession', ...a); return validSession; },
} });
mock.module(new URL('../lib/proxy-fetch.js', import.meta.url).href, { namedExports: {
  proxyFetch: async (...a) => { rec('proxyFetch', ...a); throw new Error('analyzer network not under test'); },
} });
function ReportPDFStub() { rec('render'); return null; }
mock.module(new URL('../app/api/report/[slug]/pdf/ReportPDF.js', import.meta.url).href, {
  defaultExport: ReportPDFStub, namedExports: { resolvePageSize: s => (s === 'a4' ? 'A4' : 'LETTER') },
});
mock.module('@react-pdf/renderer', { namedExports: { renderToBuffer: async el => { el.type(el.props); return Buffer.from('%PDF-stub'); } } });

const analyze     = await import('../app/api/analyze/route.js');
const ask         = await import('../app/api/ask/route.js');
const scanHistory = await import('../app/api/scan-history/route.js');
const reportRoute = await import('../app/api/report/route.js');
const pdfRoute    = await import('../app/api/report/[slug]/pdf/route.js');

let logs;
beforeEach(() => {
  viewer = 'owner'; authThrows = false; subscription = null; monthly = 0; validSession = false;
  reservation = { allowed: true, count: 1, limit: 100, month: '2026-11-01' }; reserveThrows = false; lockOk = false;
  releaseBehavior = async () => true;
  delete process.env.BYPASS_SCAN_LIMIT;
  calls = []; fetches = []; logs = [];
  report = { id: 42, slug: 'abc-123', userId: 'owner', url: 'https://site.test/', isPublic: false, paid: false, scores: {}, issues: [] };
  anthropic = () => Response.json({ model: 'claude-haiku-5-5', usage: { input_tokens: 700, output_tokens: 90 }, content: [{ type: 'text', text: 'Answer' }] });
  process.env.ANTHROPIC_API_KEY = 'sk-test-fake';
  delete process.env.BYPASS_SCAN_LIMIT;
  globalThis.fetch = async (u, o) => { fetches.push(String(u)); rec('fetch', String(u)); return anthropic(u, o); };
  for (const m of ['log', 'warn', 'error', 'info']) mock.method(console, m, (...a) => logs.push(a.join(' ')));
});
const json = (path, body) => new Request(`https://cernly.test${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const askPost = body => ask.POST(json('/api/ask', { question: 'What should I fix?', reportId: 'abc-123', messages: [], ...body }));
const get = (route, path, ctx) => route.GET(new Request(`https://cernly.test${path}`), ctx);
const names = () => calls.map(c => c[0]);

// ── 1. Authentication gates: 401 before any work ─────────────────────────────
for (const [label, who] of [['anonymous', () => { viewer = null; }], ['empty user id', () => { viewer = ''; }], ['auth provider error', () => { authThrows = true; }]]) {
  test(`analyze: ${label} → 401 before limits, analyzers or AI`, async () => {
    who();
    const res = await analyze.POST(json('/api/analyze', { url: 'https://site.test' }));
    assert.equal(res.status, 401);
    assert.deepEqual(calls, [], 'no store, analyzer or network call');
  });
  test(`ask: ${label} → 401 before report, quota or AI`, async () => {
    who();
    const res = await askPost({});
    assert.equal(res.status, 401);
    assert.ok(!names().includes('reserveAskSlot') && !names().includes('fetch') && !names().includes('getReportBySlug'));
  });
  test(`scan-history: ${label} → 401 for both slim and full lists`, async () => {
    who();
    assert.equal((await get(scanHistory, '/api/scan-history?domain=site.test')).status, 401);
    assert.equal((await get(scanHistory, '/api/scan-history?full=true&url=https%3A%2F%2Fsite.test%2F')).status, 401);
    assert.deepEqual(calls, []);
  });
}

test('scan-history: the authenticated caller id is what reaches the store', async () => {
  viewer = 'user_a';
  assert.equal((await get(scanHistory, '/api/scan-history?domain=site.test')).status, 200);
  assert.deepEqual(calls.find(c => c[0] === 'getReportsByDomain'), ['getReportsByDomain', 'site.test', 'user_a']);
});

// ── 2. /api/report: an arbitrary session_id is never trusted ─────────────────
test('report: non-owner of a private report with an unvalidated session_id → 403', async () => {
  viewer = 'someone-else'; validSession = false;
  const res = await get(reportRoute, '/api/report?slug=abc-123&session_id=anything');
  assert.equal(res.status, 403);
  assert.deepEqual(calls.find(c => c[0] === 'isValidPaidStripeSession'), ['isValidPaidStripeSession', 'anything', 'abc-123', 42]);
  assert.ok(!names().includes('getRecommendationsByReport'), 'no report data read');
});

test('report: a session validated against Stripe for this report grants read access', async () => {
  viewer = null; validSession = true;
  assert.equal((await get(reportRoute, '/api/report?slug=abc-123&session_id=cs_valid')).status, 200);
});

test('report: owner reads without any Stripe call', async () => {
  assert.equal((await get(reportRoute, '/api/report?slug=abc-123&session_id=anything')).status, 200);
  assert.ok(!names().includes('isValidPaidStripeSession'));
});

// ── 3. PDF purchase gate ─────────────────────────────────────────────────────
// The previous copy of this decision returned 402 for an owner without Pro or a
// session; production returns 403 { purchaseRequired: true } (asserted below).
for (const [label, setup, qs, status] of [
  ['owner with Pro', () => { subscription = { status: 'active' }; }, '', 200],
  ['owner with a validated purchase session', () => { validSession = true; }, '?session_id=cs_valid', 200],
  ['non-owner with a validated purchase session', () => { viewer = 'buyer'; validSession = true; }, '?session_id=cs_valid', 200],
  ['webhook-confirmed paid report, anonymous', () => { viewer = null; report.paid = true; }, '', 200],
  ['non-owner Pro subscriber, no session', () => { viewer = 'pro-other'; subscription = { status: 'active' }; }, '', 403],
  ['anonymous, no session', () => { viewer = null; }, '', 403],
  ['owner without Pro or session', () => {}, '', 403],
  ['owner without Pro, unvalidated session_id', () => { validSession = false; }, '?session_id=anything', 403],
]) {
  test(`pdf: ${label} → ${status}`, async () => {
    setup();
    const res = await get(pdfRoute, `/api/report/abc-123/pdf${qs}`, { params: { slug: 'abc-123' } });
    assert.equal(res.status, status);
    if (status === 403) {
      assert.equal((await res.json()).purchaseRequired, true);
      assert.ok(!names().includes('render'), 'nothing rendered');
    } else {
      assert.ok(names().includes('render'));
    }
  });
}

test('pdf: a non-owner’s Pro subscription is never consulted', async () => {
  viewer = 'pro-other'; subscription = { status: 'active' };
  await get(pdfRoute, '/api/report/abc-123/pdf', { params: { slug: 'abc-123' } });
  assert.ok(!names().includes('getUserSubscription'));
});

// ── 4. Ask quota: atomic reservation before the model call ───────────────────
test('ask: limit reached → 429 ask_limit_reached and no AI call', async () => {
  reservation = { allowed: false, count: 100, limit: 100 };
  const res = await askPost({});
  assert.equal(res.status, 429);
  const body = await res.json();
  assert.equal(body.error, 'ask_limit_reached');
  assert.equal(body.limit, 100);
  assert.equal(fetches.length, 0);
});

test('ask: the slot is reserved exactly once, before the first model call; no post-success counter write', async () => {
  const res = await askPost({});
  assert.equal(res.status, 200);
  const order = names();
  assert.equal(order.filter(n => n === 'reserveAskSlot').length, 1);
  assert.ok(order.indexOf('reserveAskSlot') < order.indexOf('fetch'), 'reserve precedes the Anthropic call');
  assert.deepEqual(calls.find(c => c[0] === 'reserveAskSlot'), ['reserveAskSlot', 'owner']);
});

test('ask: cost instrumentation logs tokens and estimate; the API key is never logged', async () => {
  await askPost({});
  const line = logs.find(l => l.includes('ai_success'));
  assert.match(line, /input_tokens=700/);
  assert.match(line, /output_tokens=90/);
  assert.match(line, /est_cost_usd_estimate=/);
  assert.match(line, /quota_slot=consumed/);
  assert.ok(!logs.some(l => l.includes('sk-test-fake')));
});

// ── KI-18 / D6 / D8: allowance release and failure statuses (Step 2 PR 3) ─────
const releases = () => calls.filter(c => c[0] === 'releaseAskSlot');
const FAILS = {
  'every model fails (529)':  { model: () => new Response(JSON.stringify({ error: { type: 'overloaded_error' } }), { status: 529 }), status: 503, error: 'ai_unavailable', retryable: true },
  'empty answer from every model': { model: () => Response.json({ stop_reason: 'end_turn', content: [] }), status: 503, error: 'ai_unavailable', retryable: true },
  'timeout on every model':   { model: () => { const e = new Error('t'); e.name = 'TimeoutError'; throw e; }, status: 503, error: 'ai_unavailable', retryable: true },
  'network error':            { model: () => { throw new TypeError('fetch failed'); }, status: 503, error: 'ai_unavailable', retryable: true },
  'provider rejects the key (401)': { model: () => new Response(JSON.stringify({ error: { type: 'authentication_error' } }), { status: 401 }), status: 500, error: 'ai_request_rejected', retryable: false },
};
for (const [label, f] of Object.entries(FAILS)) {
  test(`ask: ${label} → ${f.status} ${f.error}; slot released exactly once, on the charged month`, async () => {
    anthropic = f.model;
    const res = await askPost({});
    assert.equal(res.status, f.status);
    const body = await res.json();
    assert.equal(body.error, f.error);
    assert.equal(body.retryable, f.retryable);
    assert.equal(body.allowanceReleased, true);
    assert.match(body.message, /didn't count toward your monthly allowance/);
    assert.ok(!('answer' in body), 'no failure presented as an answer');
    assert.deepEqual(releases(), [['releaseAskSlot', 'owner', '2026-11-01']]);
  });
}

test('ask: success consumes the slot — no release', async () => {
  assert.equal((await askPost({})).status, 200);
  assert.equal(releases().length, 0);
});

test('ask: an error thrown after reservation (while building context) still releases once', async () => {
  // A report whose issues cannot be read: the route throws after the reservation.
  report = new Proxy(structuredClone(report), { get(t, k) { if (k === 'issues') throw new Error('corrupt issues'); return t[k]; } });
  const saved = globalThis.structuredClone; globalThis.structuredClone = v => v;
  try { await askPost({}).then(r => r.status, e => 'threw'); } finally { globalThis.structuredClone = saved; }
  assert.deepEqual(releases(), [['releaseAskSlot', 'owner', '2026-11-01']]);
});

test('ask: month boundary — the release targets the month that was charged, not the current one', async () => {
  reservation = { ...reservation, month: '2026-10-01' };   // charged in October
  anthropic = FAILS['every model fails (529)'].model;         // finishes "in November"
  await askPost({});
  assert.deepEqual(releases(), [['releaseAskSlot', 'owner', '2026-10-01']]);
});

test('ask: release fails (DB error) → still an honest 503; allowanceReleased false; no "didn\'t count" claim', async () => {
  releaseBehavior = async () => { throw new Error('db down'); };
  anthropic = FAILS['every model fails (529)'].model;
  const res = await askPost({});
  assert.equal(res.status, 503);
  const body = await res.json();
  assert.equal(body.allowanceReleased, false);
  assert.doesNotMatch(body.message, /didn't count/);
  assert.equal(releases().length, 1, 'not retried in the same request');
  assert.ok(logs.some(l => l.includes('allowance_release failed')));
});

test('ask: release finds no row → allowanceReleased false', async () => {
  releaseBehavior = async () => false;
  anthropic = FAILS['every model fails (529)'].model;
  assert.equal((await (await askPost({})).json()).allowanceReleased, false);
});

test('ask: 20 concurrent requests, every other one failing → one release per failed request, none for answers', async () => {
  let n = 0;
  anthropic = () => (n++ % 4 < 2 ? FAILS['every model fails (529)'].model() : Response.json({ usage: {}, content: [{ type: 'text', text: 'A' }] }));
  const results = await Promise.all(Array.from({ length: 20 }, () => askPost({}).then(r => r.status)));
  const failed = results.filter(s => s === 503).length;
  assert.ok(failed > 0 && failed < 20, `mixed outcomes (${failed} failed)`);
  assert.equal(releases().length, failed);
  assert.equal(calls.filter(c => c[0] === 'reserveAskSlot').length, 20);
});

test('ask: client retry after a failure is a new request — its own reservation; the failed one released once', async () => {
  anthropic = FAILS['every model fails (529)'].model;
  assert.equal((await askPost({})).status, 503);
  anthropic = () => Response.json({ usage: {}, content: [{ type: 'text', text: 'A' }] });
  assert.equal((await askPost({})).status, 200);
  assert.equal(calls.filter(c => c[0] === 'reserveAskSlot').length, 2);
  assert.equal(releases().length, 1);
});

test('ask: rejected before reservation (401, 422, 429) → nothing reserved, nothing released', async () => {
  viewer = null; assert.equal((await askPost({})).status, 401);
  viewer = 'owner'; assert.equal((await askPost({ findingFingerprintId: 'lh:not-in-report' })).status, 422);
  reservation = { allowed: false, count: 100, limit: 100 }; assert.equal((await askPost({})).status, 429);
  assert.equal(releases().length, 0);
});

test('ask: no API key → HTTP 500 ai_unconfigured, before any reservation (D8)', async () => {
  delete process.env.ANTHROPIC_API_KEY;
  const res = await askPost({});
  assert.equal(res.status, 500);
  assert.equal((await res.json()).error, 'ai_unconfigured');
  assert.equal(calls.filter(c => c[0] === 'reserveAskSlot').length, 0);
});

test('ask: BYPASS_SCAN_LIMIT → unmetered: no reservation, no release, allowanceReleased null', async () => {
  process.env.BYPASS_SCAN_LIMIT = 'true';
  anthropic = FAILS['every model fails (529)'].model;
  const body = await (await askPost({})).json();
  assert.equal(body.allowanceReleased, null);
  assert.equal(calls.filter(c => /AskSlot/.test(c[0])).length, 0);
});

// KI-31: documented existing behaviour (not changed without owner approval).
test('ask: quota DB error fails open (KI-31) and is logged; a later failure has nothing to release', async () => {
  reserveThrows = true;
  const res = await askPost({});
  assert.equal(res.status, 200);
  assert.ok(logs.some(l => l.includes('reserveAskSlot DB error') && l.includes('KI-31')));
  calls = []; anthropic = FAILS['every model fails (529)'].model;
  const body = await (await askPost({})).json();
  assert.equal(body.allowanceReleased, null, 'nothing was charged, so nothing is claimed');
  assert.equal(releases().length, 0);
});

// ── 5. Scan limits ───────────────────────────────────────────────────────────
for (const [label, sub, count, limit] of [['free plan at 3', null, 3, 3], ['Pro plan at 15', { status: 'active' }, 15, 15]]) {
  test(`analyze: ${label} → 429 scan_limit_reached before any analyzer`, async () => {
    subscription = sub; monthly = count;
    const res = await analyze.POST(json('/api/analyze', { url: 'https://site.test' }));
    assert.equal(res.status, 429);
    const body = await res.json();
    assert.equal(body.error, 'scan_limit_reached');
    assert.equal(body.limit, limit);
    assert.ok(!names().includes('tryScanLock') && !names().includes('proxyFetch') && fetches.length === 0);
  });
}

test('analyze: a Pro user at 3 scans is not held to the free limit (reaches the scan lock)', async () => {
  subscription = { status: 'active' }; monthly = 3; lockOk = false;
  const res = await analyze.POST(json('/api/analyze', { url: 'https://site.test' }));
  assert.equal(res.status, 429);
  assert.equal((await res.json()).error, 'scan_in_progress', 'stopped by the lock stub, not by the limit');
  assert.ok(names().includes('tryScanLock'));
});

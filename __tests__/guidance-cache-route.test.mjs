// /api/guide-plan cache reliability (Step 2 PR 2 — KI-16, D9).
//
// Drives the PRODUCTION route (app/api/guide-plan/route.js), lib/guidance.js and
// lib/guidance-cache.js. Mocked I/O: Clerk, report access, the model transport and
// lib/store.js — the store is an in-memory row that applies the same rules as the
// SQL in setGuidancePlanEntry / claim / release (those statements are exercised on a
// real database in __tests__/guidance-cache-db.mjs, --with-db). The clock is mocked.
import { test, mock, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { isValidAiEntry, COOLDOWN_BASE_MS, RETRY_FLOOR_MS } from '../lib/guidance-cache.js';

const T0 = Date.parse('2026-11-29T12:00:00Z');
let row, aiCalls, model, writes, refusedWrites, leaseHeldElsewhere, report, fault, calls, logs, claimTokens;
// fault[name] = Error → that store function throws it (a DB failure); calls[name] counts calls.
const io = name => { calls[name] = (calls[name] || 0) + 1; if (fault[name]) throw fault[name]; };

mock.module('@clerk/nextjs/server', { namedExports: { auth: async () => ({ userId: 'u1' }) } });
mock.module(new URL('../lib/report-access.js', import.meta.url).href, { namedExports: {
  authorizeReport: async () => ({ report: structuredClone(report) }),
} });
mock.module(new URL('../lib/store.js', import.meta.url).href, { namedExports: {
  ensureGuidanceColumns: async () => {},
  getRecommendationsByReport: async () => { io('getRecommendationsByReport'); return structuredClone(recs); },
  getGuidancePlan: async () => { io('getGuidancePlan'); return row === null ? null : { plan: structuredClone(row.map) }; },
  // Same ownership contract as lib/store.js (exercised on real PostgreSQL in
  // guidance-cache-db): writes and releases need the current lease token.
  setGuidancePlanEntry: async (_fp, _u, _r, key, entry, { planFingerprint, protectAi, leaseToken }) => {
    io('setGuidancePlanEntry');
    if (row === null) return false;
    if (!leaseToken || row.leases[key]?.token !== leaseToken) { refusedWrites++; return false; }
    const cur = row.map[key];
    if (protectAi && cur?.planFingerprint === planFingerprint && isValidAiEntry(cur)) { refusedWrites++; return false; }
    const next = {};
    for (const [k, v] of Object.entries(row.map)) if (!k.startsWith('__') && v?.planFingerprint === planFingerprint) next[k] = v;
    next[key] = structuredClone(entry);
    delete row.leases[key];
    row.map = next;
    writes.push({ key, entry: structuredClone(entry) });
    return true;
  },
  // Same tri-state contract as lib/store.js claimGuidanceGeneration (DB errors throw).
  claimGuidanceGeneration: async (_fp, _u, _r, key, until, token) => {
    io('claimGuidanceGeneration');
    if (!token) throw new Error('ownership token required');
    if (row === null) return 'no_row';
    if (leaseHeldElsewhere) return 'held';
    if (row.leases[key] && Date.parse(row.leases[key].until) > Date.now()) return 'held';
    row.leases[key] = { until, token };
    claimTokens.push(token);
    return 'claimed';
  },
  releaseGuidanceGeneration: async (_fp, _u, _r, key, token) => {
    io('releaseGuidanceGeneration');
    if (!row || !token || row.leases[key]?.token !== token) return false;
    delete row.leases[key];
    return true;
  },
} });

const { buildBaseRecommendations } = await import('../lib/recommendations.js');
const { assignIssueFingerprintIds } = await import('../lib/scoring.js');
const { derivePlanFingerprint } = await import('../lib/guidance.js');
const route = await import('../app/api/guide-plan/route.js');

const issues = assignIssueFingerprintIds([
  { source: 'lighthouse', auditId: 'image-delivery-insight', area: 'Performance', severity: 'warning', message: 'Improve image delivery', items: [{ url: 'https://site.test/hero.jpg' }] },
  // Template-less per-finding rec (KI-3): AI failure yields a bare fallback.
  { source: 'lighthouse', auditId: 'lcp-breakdown-insight', area: 'Performance', severity: 'critical', message: 'LCP breakdown' },
]);
const recs = buildBaseRecommendations(issues, {});
const rec = recs.find(r => r.rec_type === 'group');
const FP = derivePlanFingerprint(rec);
const PLAN = { evidenceSummary: 'Images can be delivered more efficiently.', steps: [{ title: 'Compress hero image', owner: { action: 'a' }, developer: { action: 'b' } }] };

const MODEL = {
  ok:       () => Response.json({ stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(PLAN) }] }),
  overload: () => new Response(JSON.stringify({ error: { type: 'overloaded_error' } }), { status: 529 }),
  denied:   () => new Response(JSON.stringify({ error: { type: 'authentication_error' } }), { status: 401 }),
};

beforeEach(() => {
  mock.timers.enable({ apis: ['Date'], now: T0 });
  process.env.ANTHROPIC_API_KEY = 'sk-test-fake';
  report = { id: 9, slug: 's', url: 'https://site.test/', userId: 'u1', seoData: null };
  row = { map: {}, leases: {} };
  aiCalls = 0; writes = []; refusedWrites = 0; leaseHeldElsewhere = false; fault = {}; calls = {}; logs = []; claimTokens = [];
  model = MODEL.ok;
  for (const m of ['info', 'warn', 'error', 'log']) mock.method(console, m, (...a) => logs.push(a.join(' ')));
  globalThis.fetch = async () => { aiCalls++; return model(); };
});
afterEach(() => mock.timers.reset());

const advance = ms => mock.timers.setTime(Date.now() + ms);
async function open(extra = {}) {
  const res = await route.POST(new Request('https://x/api/guide-plan', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ recFingerprint: rec.fingerprint, reportId: 's', persona: 'owner', ...extra }) }));
  assert.equal(res.status, 200);
  return res.json();
}

// ── Transient outage → standard guidance → cooldown → recovery ───────────────
test('outage: standard guidance is served and cached with a failure marker (usable during the outage)', async () => {
  model = MODEL.overload;
  const body = await open();
  assert.equal(body.plan.planSource, 'static');
  assert.ok(body.plan.steps.length > 0, 'usable standard guidance');
  assert.deepEqual({ aiStatus: body.aiStatus, reasonCode: body.reasonCode, retryable: body.retryable }, { aiStatus: 'failed', reasonCode: 'transient:api_529', retryable: true });
  const e = row.map.owner;
  assert.equal(e.aiStatus, 'failed');
  assert.equal(e.planFingerprint, FP, 'cache identity unchanged');
  assert.equal(Date.parse(e.retryAfter) - T0 >= COOLDOWN_BASE_MS * 0.8, true);
  assert.ok(!('aiFailure' in body.plan) && !('aiFailure' in e), 'internal fields never leave the server');
});

test('cooldown: reopening before retryAfter serves the cached standard plan with no AI call', async () => {
  model = MODEL.overload;
  await open();
  const retryAt = Date.parse(row.map.owner.retryAfter);
  aiCalls = 0; model = MODEL.ok;
  mock.timers.setTime(retryAt - 1000);
  const body = await open();
  assert.equal(aiCalls, 0);
  assert.equal(body.cached, true);
  assert.equal(body.aiStatus, 'failed');
  assert.equal(body.retryAfterSeconds, 1);
});

test('provider recovery: after the cooldown the next open personalises and replaces the fallback', async () => {
  model = MODEL.overload;
  await open();
  mock.timers.setTime(Date.parse(row.map.owner.retryAfter));
  model = MODEL.ok; aiCalls = 0;
  const body = await open();
  assert.equal(aiCalls, 1);
  assert.equal(body.plan.planSource, 'ai');
  assert.equal(body.aiStatus, 'ok');
  assert.equal(row.map.owner.aiStatus, 'ok');
  aiCalls = 0;
  assert.equal((await open()).cached, true);
  assert.equal(aiCalls, 0, 'personalised plan now served from cache');
});

test('still failing after the cooldown: attempts grow and the cooldown doubles', async () => {
  model = MODEL.overload;
  await open();
  mock.timers.setTime(Date.parse(row.map.owner.retryAfter));
  const t1 = Date.now();
  await open();
  assert.equal(row.map.owner.attempts, 2);
  const wait = Date.parse(row.map.owner.retryAfter) - t1;
  assert.ok(wait >= 2 * COOLDOWN_BASE_MS * 0.8 && wait <= 2 * COOLDOWN_BASE_MS * 1.2, `wait ${wait}`);
});

test('user Retry skips the cooldown; a second Retry within 30 s does not call the model', async () => {
  model = MODEL.overload;
  await open();
  advance(RETRY_FLOOR_MS);
  model = MODEL.ok; aiCalls = 0;
  assert.equal((await open({ retry: true })).aiStatus, 'ok');
  assert.equal(aiCalls, 1);
  // Fallback again, then an immediate double Retry.
  row.map = {}; model = MODEL.overload; await open();
  aiCalls = 0; advance(RETRY_FLOOR_MS - 5000);
  const tooSoon = await open({ retry: true });
  assert.equal(aiCalls, 0);
  assert.equal(tooSoon.retryAfterSeconds, 5);
});

// ── Never overwrite personalised guidance ────────────────────────────────────
test('valid AI guidance is served during an outage and never replaced by a fallback', async () => {
  await open();
  assert.equal(row.map.owner.aiStatus, 'ok');
  model = MODEL.overload; aiCalls = 0;
  advance(7 * 24 * 3600 * 1000);
  assert.equal((await open({ retry: true })).plan.planSource, 'ai');
  assert.equal(aiCalls, 0);
  assert.equal(row.map.owner.aiStatus, 'ok');
});

test('race: AI guidance written by another request while this one failed → the fallback write is refused and AI is served', async () => {
  model = async () => {
    // Another instance stores personalised guidance while this request's model call fails.
    row.map.owner = { ...PLAN, planFingerprint: FP, planSource: 'ai', aiStatus: 'ok', platformKey: 'none' };
    return MODEL.overload();
  };
  const body = await open();
  assert.equal(refusedWrites, 1);
  assert.equal(body.plan.planSource, 'ai');
  assert.equal(row.map.owner.aiStatus, 'ok');
});

// ── Legacy entries (D9) ──────────────────────────────────────────────────────
test('legacy AI entry (no aiStatus) is served unchanged with no AI call', async () => {
  row.map.owner = { ...PLAN, planFingerprint: FP, planSource: 'ai', generatedAt: '2026-10-01T00:00:00Z' };
  const body = await open();
  assert.equal(aiCalls, 0);
  assert.equal(body.plan.generatedAt, '2026-10-01T00:00:00Z');
  assert.equal(writes.length, 0, 'legacy entry not rewritten');
});

test('legacy static entry: one controlled retry; success personalises', async () => {
  row.map.owner = { planFingerprint: FP, planSource: 'static', isStatic: true, evidenceSummary: 'Legacy standard', steps: [{ title: 'Legacy step' }] };
  const body = await open();
  assert.equal(aiCalls, 1);
  assert.equal(body.plan.planSource, 'ai');
});

test('legacy static entry: a failed retry keeps the legacy plan and stops repeated retries', async () => {
  row.map.owner = { planFingerprint: FP, planSource: 'static', isStatic: true, evidenceSummary: 'Legacy standard', steps: [{ title: 'Legacy step' }] };
  model = MODEL.overload;
  const body = await open();
  assert.equal(body.plan.evidenceSummary, 'Legacy standard', 'usable legacy guidance preserved');
  assert.equal(row.map.owner.evidenceSummary, 'Legacy standard');
  assert.equal(row.map.owner.aiStatus, 'failed');
  aiCalls = 0; advance(60_000);
  await open();
  assert.equal(aiCalls, 0, 'cooldown applies after the controlled retry');
});

// ── Configuration recovery ───────────────────────────────────────────────────
test('missing API key: standard guidance cached as a config failure; key restored → personalised on next open', async () => {
  delete process.env.ANTHROPIC_API_KEY;
  const first = await open();
  assert.equal(first.reasonCode, 'config:no_api_key');
  assert.equal(aiCalls, 0);
  process.env.ANTHROPIC_API_KEY = 'sk-test-fake';
  advance(1000);
  const second = await open();
  assert.equal(aiCalls, 1);
  assert.equal(second.aiStatus, 'ok');
});

test('rejected key (401): retried after the config interval, not held indefinitely', async () => {
  model = MODEL.denied;
  await open();
  assert.equal(row.map.owner.failureClass, 'config');
  aiCalls = 0; model = MODEL.ok;
  advance(6 * 3600 * 1000 - 1000); await open(); assert.equal(aiCalls, 0);
  advance(1000); assert.equal((await open()).aiStatus, 'ok'); assert.equal(aiCalls, 1);
});

test('platform confirmed by the user after personalisation → a fresh plan for that platform', async () => {
  await open();
  aiCalls = 0;
  const body = await open({ userPlatform: { name: 'WordPress', category: 'cms' } });
  assert.equal(aiCalls, 1);
  assert.equal(row.map.owner.platformKey, 'user:wordpress');
  assert.equal(body.aiStatus, 'ok');
});

// ── Concurrency ──────────────────────────────────────────────────────────────
test('10 concurrent opens in one instance → one model call, one write, same plan for all', async () => {
  let release;
  const gate = new Promise(r => { release = r; });
  model = async () => { await gate; return MODEL.ok(); };
  const started = performance.now();
  const pending = Array.from({ length: 10 }, () => open());
  await new Promise(r => setImmediate(r));
  release();
  const bodies = await Promise.all(pending);
  // Shared in-process: nobody falls back to polling the cross-instance lease (1 s).
  assert.ok(performance.now() - started < 800, `requests shared the generation without waiting (${Math.round(performance.now() - started)} ms)`);
  assert.equal(aiCalls, 1);
  assert.equal(writes.length, 1);
  assert.ok(bodies.every(b => b.plan.planSource === 'ai'));
});

test('another instance holds the lease → this request waits for its result instead of generating', async () => {
  leaseHeldElsewhere = true;
  setTimeout(() => { row.map.owner = { ...PLAN, planFingerprint: FP, planSource: 'ai', aiStatus: 'ok', platformKey: 'none' }; }, 50);
  const body = await open();
  assert.equal(aiCalls, 0);
  assert.equal(body.plan.planSource, 'ai');
});

test('concurrent personas both persist (no read-merge-write loss)', async () => {
  await Promise.all([open({ persona: 'owner' }), open({ persona: 'developer' }), open({ persona: 'cms-admin' })]);
  assert.deepEqual(Object.keys(row.map).sort(), ['cms-admin', 'developer', 'owner']);
});

test('no cache row for this user (public viewer) → no lease wait, plan still returned', async () => {
  row = null;
  const started = performance.now();
  const body = await open();
  assert.ok(performance.now() - started < 900, 'did not wait for a lease');
  assert.equal(body.aiStatus, 'ok');
});

test('bare fallback (no standard template) is not cached and releases the lease', async () => {
  const findingRec = recs.find(r => r.fingerprint === 'lh:lcp-breakdown-insight');
  assert.equal(findingRec?.rec_type, 'finding');
  model = MODEL.overload;
  const res = await route.POST(new Request('https://x/api/guide-plan', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ recFingerprint: findingRec.fingerprint, reportId: 's', persona: 'owner' }) }));
  const body = await res.json();
  assert.equal(body.fallback, true);
  assert.equal(body.reasonCode, 'transient:api_529');
  assert.deepEqual(row.leases, {});
});

// ── Lease and cache-read failures (review of PR #8) ──────────────────────────
// A failed DB operation is never permission to generate. Usable static guidance is
// still served, labelled as not personalised, with no AI call and nothing cached.
const SENT_DB = 'SENTINEL-DB-ERROR-TEXT-3e91';
const dbError = () => Object.assign(new Error(`connection terminated: ${SENT_DB}`), { code: 'ECONNRESET' });
function assertDegraded(body, reason) {
  assert.equal(body.plan.planSource, 'static');
  assert.ok(body.plan.steps.length > 0, 'usable standard guidance');
  assert.deepEqual({ aiStatus: body.aiStatus, reasonCode: body.reasonCode, retryable: body.retryable, cached: body.cached },
    { aiStatus: 'unavailable', reasonCode: `transient:${reason}`, retryable: true, cached: false });
  assert.equal(body.plan.aiStatus, 'unavailable', 'plan is not labelled as a failed AI attempt');
}
const assertNoDbText = () => assert.ok(!logs.some(l => l.includes(SENT_DB)), 'DB error text never logged');

test('lease claim fails (DB error) → static guidance, no AI call, nothing cached, no release', async () => {
  fault.claimGuidanceGeneration = dbError();
  const body = await open();
  assertDegraded(body, 'cache_unavailable');
  assert.equal(aiCalls, 0);
  assert.equal(writes.length, 0);
  assert.equal(calls.releaseGuidanceGeneration, undefined, 'a lease that was never held is not released');
  assert.ok(logs.some(l => /lease claim failed .*Error code=ECONNRESET/.test(l)));
  assertNoDbText();
});

test('cache read fails (DB error) → static guidance, no lease attempt, no AI call', async () => {
  fault.getGuidancePlan = dbError();
  const body = await open();
  assertDegraded(body, 'cache_unavailable');
  assert.equal(aiCalls, 0);
  assert.equal(calls.claimGuidanceGeneration, undefined);
  assertNoDbText();
});

test('cache read failure is not mistaken for "no row" (which would generate without a lease)', async () => {
  fault.getGuidancePlan = dbError();
  row = null;   // even when the user truly has no row, a failed read must not generate
  assertDegraded(await open(), 'cache_unavailable');
  assert.equal(aiCalls, 0);
});

test('recommendations cannot be loaded (DB error) → 503 retryable, not a misleading 404', async () => {
  fault.getRecommendationsByReport = dbError();
  const res = await route.POST(new Request('https://x/api/guide-plan', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ recFingerprint: rec.fingerprint, reportId: 's', persona: 'owner' }) }));
  assert.equal(res.status, 503);
  const body = await res.json();
  assert.deepEqual({ reasonCode: body.reasonCode, retryable: body.retryable }, { reasonCode: 'transient:db_unavailable', retryable: true });
  assert.equal(aiCalls, 0);
  assertNoDbText();
});

test('template-less rec + claim failure → bare fallback with a fixed reason, no AI call', async () => {
  fault.claimGuidanceGeneration = dbError();
  const findingRec = recs.find(r => r.fingerprint === 'lh:lcp-breakdown-insight');
  const res = await route.POST(new Request('https://x/api/guide-plan', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ recFingerprint: findingRec.fingerprint, reportId: 's', persona: 'owner' }) }));
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.deepEqual({ fallback: body.fallback, reason: body.reason, reasonCode: body.reasonCode }, { fallback: true, reason: 'cache_unavailable', reasonCode: 'transient:cache_unavailable' });
  assert.equal(aiCalls, 0);
});

test('10 concurrent requests while every claim fails → 0 AI calls, all get usable guidance', async () => {
  fault.claimGuidanceGeneration = dbError();
  const bodies = await Promise.all(Array.from({ length: 10 }, (_, i) => open({ persona: ['owner', 'developer', 'cms-admin'][i % 3] })));
  assert.equal(aiCalls, 0);
  assert.ok(bodies.every(b => b.plan.planSource === 'static' && b.reasonCode === 'transient:cache_unavailable'));
});

test('lease held, then the cache read fails while waiting → static guidance, no AI call', async () => {
  leaseHeldElsewhere = true;
  setTimeout(() => { fault.getGuidancePlan = dbError(); }, 10);
  assertDegraded(await open(), 'cache_unavailable');
  assert.equal(aiCalls, 0);
});

test('lease held and never released → after the lease wait, static guidance (no AI, no takeover)', async () => {
  mock.timers.reset();
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: T0 });
  leaseHeldElsewhere = true;
  let done = false;
  const pending = open().then(b => { done = true; return b; });
  for (let i = 0; i < 40 && !done; i++) {
    for (let j = 0; j < 5; j++) await new Promise(r => setImmediate(r));
    mock.timers.tick(1000);
  }
  const body = await pending;
  assertDegraded(body, 'generation_in_progress');
  assert.equal(aiCalls, 0);
  assert.ok(calls.claimGuidanceGeneration >= 30, `kept polling the lease (${calls.claimGuidanceGeneration} claims)`);
});

test('lease release fails after a bare fallback → response still served; failure logged without DB text', async () => {
  fault.releaseGuidanceGeneration = dbError();
  const findingRec = recs.find(r => r.fingerprint === 'lh:lcp-breakdown-insight');
  model = MODEL.overload;
  const res = await route.POST(new Request('https://x/api/guide-plan', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ recFingerprint: findingRec.fingerprint, reportId: 's', persona: 'owner' }) }));
  assert.equal(res.status, 200);
  assert.equal((await res.json()).fallback, true);
  assert.equal(calls.releaseGuidanceGeneration, 1);
  assert.ok(logs.some(l => /lease release failed \(expires in 30s\).*Error code=ECONNRESET/.test(l)));
  assertNoDbText();
});

test('cache write fails after a successful generation → plan still served, lease released, no DB text', async () => {
  fault.setGuidancePlanEntry = dbError();
  const body = await open();
  assert.equal(body.plan.planSource, 'ai');
  assert.equal(aiCalls, 1);
  assert.equal(calls.releaseGuidanceGeneration, 1);
  assert.deepEqual(row.leases, {});
  assertNoDbText();
});

test('three server instances × concurrent opens share one lease → exactly one model call', async () => {
  // Separate module instances of the production route = separate in-process INFLIGHT
  // maps, as on separate servers; only the (emulated) row lease is shared.
  const instances = [route, await import('../app/api/guide-plan/route.js?instance=2'), await import('../app/api/guide-plan/route.js?instance=3')];
  let release;
  const gate = new Promise(r => { release = r; });
  model = async () => { await gate; return MODEL.ok(); };
  setTimeout(() => release(), 20);
  const bodies = await Promise.all(instances.flatMap(r => Array.from({ length: 4 }, () =>
    r.POST(new Request('https://x/api/guide-plan', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ recFingerprint: rec.fingerprint, reportId: 's', persona: 'owner' }) })).then(x => x.json()))));
  assert.equal(aiCalls, 1, 'one generation across instances');
  assert.ok(bodies.every(b => b.plan.planSource === 'ai'), 'waiters were served the generated plan');
});

test('ownership: lease taken over during a slow generation → this request writes nothing and leaves the new lease alone', async () => {
  // A's lease expires while the model is slow; B claims. A's write and release must
  // both be refused by the store; A still serves its plan (uncached).
  const takeover = 'token-of-request-B';
  model = async () => {
    const key = Object.keys(row.leases)[0];
    row.leases[key] = { until: new Date(Date.now() + 30_000).toISOString(), token: takeover };   // B took over
    return MODEL.ok();
  };
  const body = await open();
  assert.equal(body.plan.planSource, 'ai', 'A still answers with its plan');
  assert.equal(writes.length, 0, "A's cache write was refused");
  assert.equal(refusedWrites, 1);
  assert.equal(calls.releaseGuidanceGeneration, 1, 'A attempted to release its own lease…');
  assert.deepEqual(Object.values(row.leases).map(l => l.token), [takeover], "…and B's lease is intact");
});

test('ownership: each request claims with its own random token', async () => {
  await Promise.all([open({ persona: 'owner' }), open({ persona: 'developer' })]);
  assert.equal(claimTokens.length, 2);
  assert.notEqual(claimTokens[0], claimTokens[1]);
  assert.ok(claimTokens.every(t => /^[0-9a-f-]{36}$/.test(t)), 'UUIDs');
});

// ── Found in visual QA: static fallback crashed on recommendations with evidence: null ──
test('AI outage on a template rec with evidence: null → standard guidance (not a 500), placeholders stated as not measured', async () => {
  const seoRec = buildBaseRecommendations(assignIssueFingerprintIds([
    { source: 'seo', checkId: 'meta_desc_missing', area: 'SEO', severity: 'critical', message: 'Meta description is missing' }]), {})
    .find(r => r.fingerprint === 'seo-meta');
  assert.ok(seoRec, 'production code builds the seo-meta rec');
  assert.equal(seoRec.evidence ?? null, null, 'and it carries no evidence object');
  recs.push(seoRec);
  try {
    model = MODEL.overload;
    const res = await route.POST(new Request('https://x/api/guide-plan', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ recFingerprint: 'seo-meta', reportId: 's', persona: 'owner' }) }));
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.plan.planSource, 'static');
    assert.ok(body.plan.steps.length > 0);
    assert.match(JSON.stringify(body.plan), /\[not measured in this scan\]/);
    // the DB-failure path uses the same builder
    fault.claimGuidanceGeneration = new Error('down');
    const res2 = await route.POST(new Request('https://x/api/guide-plan', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ recFingerprint: 'seo-meta', reportId: 's', persona: 'developer' }) }));
    assert.equal(res2.status, 200);
    assert.equal((await res2.json()).reasonCode, 'transient:cache_unavailable');
  } finally { recs.pop(); }
});

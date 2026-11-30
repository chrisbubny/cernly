// KI-24 / KI-17 (Step 2 PR 1): no model output, provider error text or API key in
// logs or in what an AI caller returns towards the browser.
//
// Every production AI caller is driven through each failure path with sentinel
// strings planted where leaks used to come from:
//   SENT_OUT  — inside model output (unparseable, truncated, invalid, wrong shape)
//   SENT_PROV — inside a provider error body (`error.message`)
//   SENT_NET  — inside a network error message
//   SENT_EXC  — inside an exception message (DB driver errors, unexpected throws
//               reaching the Ask route's outer catch)
// All console output and every returned object are scanned for the sentinels.
//
// Callers: app/api/ask/route.js POST · lib/guidance.js generateGuidancePlan ·
// lib/analyzers/ai.js runAiSummary, runAssessment · lib/recommendations.js
// enrichRecommendationsWithAI · lib/analyzers/vision.js runVisionAnalysis.
import { test, mock, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';

const SENT_OUT = 'SENTINEL-MODEL-OUTPUT-7f3a', SENT_PROV = 'SENTINEL-PROVIDER-TEXT-91c2', SENT_NET = 'SENTINEL-NETWORK-55d0';
const SENT_EXC = 'SENTINEL-EXCEPTION-MESSAGE-c4e8';
const KEY = 'sk-test-SENTINEL-KEY-0b1d';
const SENTINELS = [SENT_OUT, SENT_PROV, SENT_NET, SENT_EXC, KEY];

mock.module('@clerk/nextjs/server', { namedExports: { auth: async () => ({ userId: 'owner' }) } });
let report;
let storeFault = {};   // name → Error to throw from that store function
const maybeThrow = name => { if (storeFault[name]) throw storeFault[name]; };
mock.module(new URL('../lib/store.js', import.meta.url).href, { namedExports: {
  getReportBySlug: async () => structuredClone(report), getReport: async () => structuredClone(report),
  getRecommendationsByReport: async () => { maybeThrow('getRecommendationsByReport'); return []; },
  reserveAskSlot: async () => { maybeThrow('reserveAskSlot'); return { allowed: true, count: 1, limit: 100 }; },
  releaseAskSlot: async () => true,
} });
const { POST: askPOST } = await import('../app/api/ask/route.js');
const { generateGuidancePlan } = await import('../lib/guidance.js');
const { runAiSummary, runAssessment } = await import('../lib/analyzers/ai.js');
const { enrichRecommendationsWithAI, buildBaseRecommendations } = await import('../lib/recommendations.js');
const { runVisionAnalysis } = await import('../lib/analyzers/vision.js');
const { assignIssueFingerprintIds } = await import('../lib/scoring.js');

// ── Failure scripts (each returns a fetch implementation) ─────────────────────
const anth = (body, status = 200) => async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const text = (t, stop = 'end_turn') => anth({ model: 'claude-haiku-5-5', stop_reason: stop, usage: { input_tokens: 10, output_tokens: 20 }, content: [{ type: 'text', text: t }] });
const SCRIPTS = {
  'provider 529 with message':      anth({ type: 'error', error: { type: 'overloaded_error', message: SENT_PROV } }, 529),
  'provider 401 with message':      anth({ type: 'error', error: { type: 'authentication_error', message: SENT_PROV } }, 401),
  'provider error, free-text type': anth({ error: { type: SENT_PROV, message: SENT_PROV } }, 500),
  'unparseable output':             text(`Sure! Here you go: ${SENT_OUT} {`),
  'truncated output':               text(`{"summary": "${SENT_OUT}`, 'max_tokens'),
  'valid JSON, wrong shape':        text(JSON.stringify({ [SENT_OUT]: 1, unexpected: SENT_OUT, confidence: { level: SENT_OUT }, top_opportunity: { recommendation_fingerprints: [SENT_OUT], rationale: 'x' } })),
  'empty text with other blocks':   anth({ stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: SENT_OUT }] }),
  'network error':                  async () => { const e = new TypeError(`fetch failed ${SENT_NET}`); e.cause = { code: 'ECONNRESET', message: SENT_NET }; throw e; },
};

let logs;
beforeEach(() => {
  logs = [];
  process.env.ANTHROPIC_API_KEY = KEY;
  for (const m of ['log', 'info', 'warn', 'error', 'debug']) mock.method(console, m, (...a) => logs.push(a.map(x => typeof x === 'string' ? x : JSON.stringify(x)).join(' ')));
  report = { id: 1, slug: 's', userId: 'owner', url: 'https://site.test/', scores: { performance: 50 }, issues: [] };
  storeFault = {};
});

function assertClean(label, returned) {
  const haystacks = [...logs, JSON.stringify(returned ?? null)];
  for (const s of SENTINELS) {
    const hit = haystacks.find(h => h.includes(s));
    assert.ok(!hit, `${label}: "${s}" leaked in: ${hit?.slice(0, 160)}`);
  }
}

// ── Fixtures for the callers ──────────────────────────────────────────────────
const ISSUES = assignIssueFingerprintIds([
  { source: 'lighthouse', auditId: 'network-dependency-tree-insight', area: 'Performance', severity: 'critical', message: 'Network dependency tree' },
  { source: 'lighthouse', auditId: 'lcp-breakdown-insight', area: 'Performance', severity: 'critical', message: 'LCP breakdown' },
]);
const RECS = buildBaseRecommendations(ISSUES, {});
const groupRec = RECS.find(r => r.rec_type === 'group');
const findingRec = RECS.find(r => r.rec_type === 'finding');
const STATUSES = Object.fromEntries(['performance', 'seo', 'security', 'accessibility'].map(k => [k, { status: 'completed' }]));
let PNG;
before(async () => { PNG = (await sharp({ create: { width: 64, height: 64, channels: 3, background: '#88aaff' } }).png().toBuffer()).toString('base64'); });

const CALLERS = {
  'Ask route': async () => {
    const res = await askPOST(new Request('https://cernly.test/api/ask', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ question: 'q', reportId: 's', messages: [] }) }));
    // Any text is a valid Ask answer, so model text in `answer` is intended output;
    // everything else in the body (and every log line) is scanned.
    const { answer, ...rest } = await res.json();
    return { status: res.status, ...rest, answered: typeof answer === 'string' };
  },
  'Guidance (group rec → static)':      () => generateGuidancePlan(groupRec, 'site.test', 'owner', null, null, 'https://site.test/'),
  'Guidance (per-finding → bare reason)': () => generateGuidancePlan(findingRec, 'site.test', 'owner', null, null, 'https://site.test/'),
  'AI summary':      () => runAiSummary({ url: 'https://site.test/', scores: { performance: 50 }, auditStatuses: STATUSES, issues: ISSUES }),
  'Assessment':      () => runAssessment({ url: 'https://site.test/', recommendations: RECS, scores: { performance: 50 }, auditStatuses: STATUSES, issues: ISSUES }),
  'Enrichment':      () => enrichRecommendationsWithAI(RECS, { url: 'https://site.test/', scores: { performance: 50 }, auditStatuses: STATUSES }),
  'Vision':          () => runVisionAnalysis({ url: 'https://site.test/', imageBase64: PNG, imageMediaType: 'image/png' }),
};

for (const [caller, run] of Object.entries(CALLERS)) {
  for (const [scenario, impl] of Object.entries(SCRIPTS)) {
    test(`${caller} · ${scenario}: no sentinel in logs or returned data`, async () => {
      globalThis.fetch = impl;
      let returned;
      try { returned = await run(); } catch (e) { returned = { thrown: e.message }; }
      assertClean(`${caller} · ${scenario}`, returned);
    });
  }
}

test('control: the scan is sensitive — a planted log line is detected', () => {
  logs.push(`oops ${SENT_OUT}`);
  assert.throws(() => assertClean('control', null), /leaked/);
});

test('guidance bare fallback reason is a fixed code (what /api/guide-plan returns as `reason`)', async () => {
  const allowed = /^(no_api_key|timeout|network_error|empty_response|truncated|json_parse|validation|api_\d{3})$/;
  for (const impl of Object.values(SCRIPTS)) {
    globalThis.fetch = impl;
    const r = await generateGuidancePlan(findingRec, 'site.test', 'owner', null, null, 'https://site.test/');
    assert.equal(r.fallback, true);
    assert.match(r.reason, allowed);
  }
});

test('diagnostic metadata is preserved: status and error type are still logged', async () => {
  globalThis.fetch = SCRIPTS['provider 529 with message'];
  await CALLERS['Ask route']();
  assert.ok(logs.some(l => /status=529 errorType=overloaded_error/.test(l)), 'Ask logs status + errorType');
  logs.length = 0;
  await CALLERS['Guidance (group rec → static)']();
  assert.ok(logs.some(l => /status: 529 \| errorType: overloaded_error/.test(l)), 'guidance logs status + errorType');
  logs.length = 0;
  globalThis.fetch = SCRIPTS['unparseable output'];
  await CALLERS.Assessment();
  assert.ok(logs.some(l => /ai_parse_failed .*raw_chars=\d+/.test(l)), 'assessment logs raw length');
});

// ── Exception paths: messages of thrown errors never reach the log ────────────
// A pg error message can quote row values; a JSON.parse message quotes its input;
// an unexpected throw can carry anything. Only class name and system code are logged.
const okModel = text('fine answer');
const pgError = () => Object.assign(new Error(`invalid input syntax for type uuid: "${SENT_EXC}"`), { code: '22P02' });

test('Ask · outer catch: an unexpected exception logs class/code only, never its message', async () => {
  // A rejection whose `name` getter throws escapes the per-model catch and reaches
  // the route's outer catch — the precise path that used to log `message=${e.message}`.
  globalThis.fetch = async () => { throw { get name() { throw new SyntaxError(`Unexpected token in JSON: ${SENT_EXC} ${SENT_OUT}`); } }; };
  const returned = await CALLERS['Ask route']();
  assert.ok(logs.some(l => /unexpected outer error: SyntaxError\b/.test(l)), 'outer catch reached and logged its class');
  assertClean('Ask outer catch', returned);
});

test('Ask · quota DB error (fail-open path): driver message not logged, code kept', async () => {
  globalThis.fetch = okModel;
  storeFault.reserveAskSlot = pgError();
  const returned = await CALLERS['Ask route']();
  assert.ok(logs.some(l => /reserveAskSlot DB error .*Error code=22P02/.test(l)), 'class + code logged');
  assertClean('Ask reserveAskSlot error', returned);
});

test('Ask · recommendations DB error during context build: driver message not logged', async () => {
  globalThis.fetch = okModel;
  storeFault.getRecommendationsByReport = pgError();
  const returned = await CALLERS['Ask route']();
  assert.ok(logs.some(l => /getRecommendationsByReport failed: Error code=22P02/.test(l)), 'class + code logged');
  assertClean('Ask getRecommendationsByReport error', returned);
});

test('control: the exception sentinel is detected when a message is logged', () => {
  logs.push(`[Ask API] unexpected outer error: SyntaxError message=${SENT_EXC}`);
  assert.throws(() => assertClean('control', null), /leaked/);
});

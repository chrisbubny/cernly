/**
 * implementation-pass1.mjs
 *
 * Tests for the first implementation pass, all against PRODUCTION code
 * (ADR-018; sections A, C, D and E were source-text greps — KI-25, KI-19):
 *   A. AI fabrication prohibition — the system prompt POST /api/ask actually sends
 *      (Clerk, lib/store.js and fetch mocked)
 *   B. Platform evidence policy — lib/platform.js
 *   C. Verification UX and D. Ask drawer expand/collapse — moved to the browser
 *      suite: __tests__/browser/report-ui.spec.mjs (npm run test:browser)
 *   E. Lighthouse failure logging — lib/analyzers/lighthouse.js runLighthouse with
 *      fetch mocked; the console output actually produced is asserted
 *
 * Run: npm test -- implementation-pass1
 */
import { test, mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { detectPlatform, getDetectedPlatform, formatPlatformContext } from '../lib/platform.js';

let report, sent;
mock.module('@clerk/nextjs/server', { namedExports: { auth: async () => ({ userId: 'owner' }) } });
mock.module(new URL('../lib/store.js', import.meta.url).href, { namedExports: {
  getReportBySlug: async () => structuredClone(report), getReport: async () => structuredClone(report),
  getRecommendationsByReport: async () => [], releaseAskSlot: async () => true, reserveAskSlot: async () => ({ allowed: true, count: 1, limit: 100 }),
} });
const { POST } = await import('../app/api/ask/route.js');
const { runLighthouse } = await import('../lib/analyzers/lighthouse.js');

let logs;
beforeEach(() => {
  logs = []; sent = null;
  for (const m of ['log', 'warn', 'error', 'info']) mock.method(console, m, (...a) => logs.push(a.join(' ')));
  process.env.ANTHROPIC_API_KEY = 'sk-test-fake';
  report = { id: 1, userId: 'owner', url: 'https://site.test/', scores: { performance: 50 }, issues: [], seoData: null };
});
async function systemPrompt() {
  globalThis.fetch = async (_u, o) => { sent = JSON.parse(o.body); return Response.json({ content: [{ type: 'text', text: 'ok' }] }); };
  const res = await POST(new Request('https://cernly.test/api/ask', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ question: 'What does this business do?', reportId: 'slug', messages: [] }) }));
  assert.equal(res.status, 200);
  return sent.system;
}

// ── A. AI fabrication prohibition ────────────────────────────────────────────
test('A: system prompt contains the fabrication prohibition paragraph', async () => {
  assert.match(await systemPrompt(), /Never describe, infer, or speculate about the site's purpose/);
});

test('A: prohibition covers profession/expertise, services and business details', async () => {
  const sys = await systemPrompt();
  assert.match(sys, /profession.*expertise|expertise.*profession/i);
  assert.match(sys, /services/i);
  assert.match(sys, /business details/i);
});

test('A: prohibition explains the scan captures technical metrics only', async () => {
  assert.match(await systemPrompt(), /scan captures technical metrics only/i);
});

test('A: prohibition instructs to disclose when context is absent', async () => {
  assert.match(await systemPrompt(), /say so and answer based only on what was measured/i);
});

// KI-19 fix: ordering is asserted in the prompt actually sent, for both platform
// states, instead of locating a call expression in the route source.
for (const [label, seoData] of [
  ['no observed platform', null],
  ['observed WordPress', { status: 'completed', platform: detectPlatform('<head><meta name="generator" content="WordPress 6.7"></head>') }],
]) {
  test(`A: prohibition follows the findings instruction and precedes platform tailoring (${label})`, async () => {
    report.seoData = seoData;
    const sys = await systemPrompt();
    const platformText = formatPlatformContext(getDetectedPlatform(seoData), null);
    const findingsIdx = sys.indexOf("Refer to the site's actual findings");
    const prohibitIdx = sys.indexOf('Never describe, infer, or speculate');
    const platformIdx = sys.indexOf(platformText);
    assert.ok(findingsIdx >= 0, 'findings instruction present');
    assert.ok(prohibitIdx >= 0, 'prohibition present');
    assert.ok(platformIdx >= 0, `platform context present: ${platformText.slice(0, 40)}…`);
    assert.ok(findingsIdx < prohibitIdx, 'prohibition after findings instruction');
    assert.ok(prohibitIdx < platformIdx, 'prohibition before platform tailoring');
  });
}

// ── B. Platform evidence policy ──────────────────────────────────────────────
// Handler/prompt integration is also exercised by phase2-platform-routes.test.mjs.
test('B: purpose categories do not create platform evidence', () => {
  assert.equal(getDetectedPlatform({ status: 'completed', siteType: 'Marketing' }), null);
  assert.match(formatPlatformContext(null), /platform-neutral/);
});
test('B: explicit generator evidence identifies the observed platform', () => {
  const p = detectPlatform('<head><meta name="generator" content="WordPress 6.7"></head>');
  assert.equal(p.name, 'WordPress');
  assert.match(formatPlatformContext(p), /OBSERVED PLATFORM: WordPress/);
});
test('B: generator evidence does not guarantee hosting or installed components', () => {
  const p = detectPlatform('<head><meta name="generator" content="WordPress"></head>');
  assert.match(formatPlatformContext(p), /not proof of server configuration/);
});
test('B: incomplete scans do not supply platform context', () => {
  const p = detectPlatform('<head><meta name="generator" content="WordPress"></head>');
  assert.equal(getDetectedPlatform({ status: 'fetch_failed', platform: p }), null);
});

// ── E. Lighthouse failure logging ────────────────────────────────────────────
const KEY = 'AIzaSy-test-pagespeed-key';
async function psiFailure(fetchImpl) {
  process.env.PAGESPEED_API_KEY = KEY;
  globalThis.fetch = fetchImpl;
  try { await runLighthouse('https://site.test/?q=1'); assert.fail('runLighthouse should throw'); }
  catch (e) { if (e.code === 'ERR_ASSERTION') throw e; return { error: e, line: logs.find(l => l.startsWith('[Lighthouse]')) || '' }; }
  finally { delete process.env.PAGESPEED_API_KEY; }
}
const psiError = (status, body = { error: { status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded' } }) => async () => new Response(JSON.stringify(body), { status });

for (const [status, category] of [[429, 'rate_limited'], [403, 'auth_error'], [400, 'bad_request'], [500, 'psi_server_error'], [503, 'psi_server_error']]) {
  test(`E: HTTP ${status} is logged and thrown with category ${category}`, async () => {
    const { error, line } = await psiFailure(psiError(status));
    assert.match(line, new RegExp(`status=${status} \\| category=${category}`), 'structured status and category');
    assert.match(line, /hasApiKey=true/, 'key presence logged as a boolean');
    assert.match(line, /elapsed=\d+ms/, 'elapsed time logged');
    assert.match(error.message, new RegExp(`\\(${category}\\)`), 'thrown error names the category');
  });
}

for (const [name, label] of [['TimeoutError', 'timeout'], ['AbortError', 'timeout'], ['TypeError', 'network_error']]) {
  test(`E: ${name} is categorized as ${label}, with elapsed time`, async () => {
    const { error, line } = await psiFailure(async () => { const e = new Error('fetch failed'); e.name = name; throw e; });
    assert.match(line, new RegExp(`category=${label} \\| elapsed=\\d+ms`));
    assert.match(error.message, label === 'timeout' ? /timeout/ : /network error/);
  });
}

test('E: neither the API key nor the request URL/params are ever logged or thrown', async () => {
  for (const impl of [psiError(429), psiError(403), async () => { const e = new Error('fetch failed'); e.name = 'TimeoutError'; throw e; }]) {
    logs.length = 0;
    const { error } = await psiFailure(impl);
    for (const text of [...logs, error.message]) {
      assert.ok(!text.includes(KEY), 'API key absent');
      assert.ok(!text.includes('pagespeedonline'), 'PSI URL absent');
      assert.ok(!text.includes('strategy=mobile') && !text.includes('key='), 'query params absent');
    }
  }
});

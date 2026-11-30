/**
 * Regression test: guidance plan truncation guard (ADR-006).
 *
 * ROOT CAUSE (production 2026-10-30): GUIDANCE_MAX_TOKENS was 2500; plans hit
 * stop_reason "max_tokens" and the truncated text reached JSON.parse, producing
 * "json_parse:Unterminated string…" fallbacks. FIX: 4096 tokens, and a
 * stop_reason guard between text extraction and JSON.parse.
 *
 * Converted 2026-11-29 (Phase 0). The previous version re-implemented the
 * decision logic as processApiResponse(); it now drives production code:
 *   - lib/guidance.js generateGuidancePlan()      (Anthropic transport mocked)
 *   - app/api/guide-plan/route.js POST handler      (Clerk, access, store mocked)
 * Reasons are read from the bare-fallback body (per-finding rec, no static
 * template) and from the "[guidance] using static fallback | reason:" log line
 * (group rec), which is the documented diagnostic contract.
 *
 * Intended behavior preserved:
 *   A. truncated response → reason `truncated`, never parsed (output tokens logged)
 *   B. complete response → AI plan
 *   C. empty content → `empty_response`
 *   D. thinking + text → text block parsed
 *   E. max_tokens with no text → `empty_response` (empty guard fires first; stop_reason logged)
 * Reasons are fixed codes since PR 1 (KI-17/KI-24): the previous free-text reasons
 * (`truncated:max_tokens:output=N`, `empty_response:<detail>`, `json_parse:<message>`)
 * carried provider and model text; that detail now goes only to server logs.
 *   F. guard order: truncation is reported as truncation, not json_parse
 *   G. a truncated fragment is never cached as an AI plan
 *
 * KI-16 (fixed in Step 2 PR 2): the static substitute is cached with a failure
 * marker and retried after a cooldown — asserted at the end of this file.
 */
import { test, mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

let nextResponse, saved, warnings, errors;
mock.module('@clerk/nextjs/server', { namedExports: { auth: async () => ({ userId: 'u1' }) } });
mock.module(new URL('../lib/report-access.js', import.meta.url).href, { namedExports: {
  authorizeReport: async () => ({ report: { id: 9, slug: 's', url: 'https://site.test/', userId: 'u1', seoData: null } }),
} });
let recs = [];
mock.module(new URL('../lib/store.js', import.meta.url).href, { namedExports: {
  ensureGuidanceColumns: async () => {}, getGuidancePlan: async () => null,
  // Atomic per-persona write (PR 2): recorded as { fp, map: { [personaKey]: entry } }.
  setGuidancePlanEntry: async (fp, uid, rid, key, entry) => { saved.push({ fp, map: { [key]: entry } }); return true; },
  claimGuidanceGeneration: async () => true, releaseGuidanceGeneration: async () => {},
  getRecommendationsByReport: async () => structuredClone(recs),
} });

const { generateGuidancePlan } = await import('../lib/guidance.js');
const { buildBaseRecommendations } = await import('../lib/recommendations.js');
const { assignIssueFingerprintIds } = await import('../lib/scoring.js');
const route = await import('../app/api/guide-plan/route.js');

const FULL_PLAN = { evidenceSummary: 'The dependency tree has 23 render-time requests.', steps: [
  { title: 'Audit third-party dependencies', owner: { action: 'List active third-party scripts.' }, developer: { action: 'Inventory script tags.' } },
  { title: 'Defer non-critical scripts', owner: { action: 'Ask your developer to defer scripts.' }, developer: { action: 'Add defer to analytics and chat tags.' } },
] };
const FULL_JSON = JSON.stringify(FULL_PLAN);
const reply = (text, stop = 'end_turn', out = 1200, extra = []) =>
  new Response(JSON.stringify({ stop_reason: stop, content: [...extra, ...(text == null ? [] : [{ type: 'text', text }])], usage: { output_tokens: out } }), { status: 200 });

const issues = assignIssueFingerprintIds([
  { source: 'lighthouse', auditId: 'network-dependency-tree-insight', area: 'Performance', severity: 'warning', message: 'Network dependency tree', items: [{ url: 'https://cdn.test/a.js' }] },
  { source: 'lighthouse', auditId: 'lcp-breakdown-insight', area: 'Performance', severity: 'critical', message: 'LCP breakdown', description: 'Each subpart…' },
]);
const all = buildBaseRecommendations(issues, {});
const groupRec   = all.find(r => r.rec_type === 'group' && r.finding_fingerprints.includes('lh:network-dependency-tree-insight'));
const findingRec = all.find(r => r.fingerprint === 'lh:lcp-breakdown-insight');

beforeEach(() => {
  process.env.ANTHROPIC_API_KEY = 'sk-test-fake';
  saved = []; warnings = []; errors = [];
  mock.method(console, 'warn', (...a) => warnings.push(a.join(' ')));
  mock.method(console, 'error', (...a) => errors.push(a.join(' '))); mock.method(console, 'info', () => {}); mock.method(console, 'log', () => {});
  global.fetch = async () => nextResponse();
});
const gen = rec => generateGuidancePlan(rec, 'site.test', 'owner', null, null, 'https://site.test/');
const staticReason = () => (warnings.find(w => w.includes('using static fallback')) || '').match(/reason: (\S+)/)?.[1] || null;

test('setup: fixture recs match production grouping', () => {
  assert.ok(groupRec, 'network-dependency-tree-insight is grouped');
  assert.equal(findingRec?.rec_type, 'finding');
});

test('A. truncated response → truncated:max_tokens reason, never parsed', async () => {
  nextResponse = () => reply(FULL_JSON.slice(0, 180), 'max_tokens', 2500);
  const bare = await gen(findingRec);
  assert.equal(bare.fallback, true);
  assert.equal(bare.reason, 'truncated');
  assert.ok(errors.some(e => /stop_reason: max_tokens \| output_tokens: 2500/.test(e)), 'output tokens logged');
  const plan = await gen(groupRec);
  assert.equal(plan.planSource, 'static', 'group rec falls back to its static template');
  assert.equal(staticReason(), 'truncated');
});

test('B. complete response → AI plan', async () => {
  nextResponse = () => reply(FULL_JSON);
  const plan = await gen(groupRec);
  assert.equal(plan.planSource, 'ai');
  assert.equal(plan.steps.length, 2);
});

test('C. empty content → empty_response', async () => {
  nextResponse = () => reply(null);
  const bare = await gen(findingRec);
  assert.equal(bare.reason, 'empty_response');
});

test('D. thinking block before text → text parsed', async () => {
  nextResponse = () => reply(FULL_JSON, 'end_turn', 1200, [{ type: 'thinking', thinking: '…' }]);
  const plan = await gen(groupRec);
  assert.equal(plan.planSource, 'ai');
  assert.equal(plan.evidenceSummary, FULL_PLAN.evidenceSummary);
});

test('E. max_tokens with no text → empty_response guard fires first', async () => {
  nextResponse = () => reply(null, 'max_tokens', 4096, [{ type: 'thinking', thinking: '…' }]);
  const bare = await gen(findingRec);
  assert.equal(bare.reason, 'empty_response');
  assert.ok(errors.some(e => e.includes('empty response from API') && e.includes('stop_reason=max_tokens')), 'stop_reason logged');
});

test('F. guard order: a truncated fragment is reported as truncation, not json_parse', async () => {
  nextResponse = () => reply(FULL_JSON.slice(0, 180), 'max_tokens', 2500);
  const bare = await gen(findingRec);
  assert.equal(bare.reason, 'truncated', `got ${bare.reason}`);
  // Control: the same fragment with end_turn IS a parse failure — the test discriminates.
  nextResponse = () => reply(FULL_JSON.slice(0, 180), 'end_turn', 2500);
  assert.equal((await gen(findingRec)).reason, 'json_parse');
});

const callRoute = rec => route.POST(new Request('https://x/api/guide-plan', { method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ recFingerprint: rec.fingerprint, reportId: 's', persona: 'owner' }) }));

test('G. a truncated response is never cached as an AI plan', async () => {
  recs = all;
  nextResponse = () => reply(FULL_JSON.slice(0, 180), 'max_tokens', 2500);
  const bareRes = await (await callRoute(findingRec)).json();
  assert.equal(bareRes.fallback, true);
  assert.equal(saved.length, 0, 'bare fallback not cached');
  await callRoute(groupRec);
  for (const s of saved) for (const p of Object.values(s.map)) assert.notEqual(p.planSource, 'ai', 'no AI plan cached from a truncated response');
});

// KI-16 fixed (Step 2 PR 2): the static substitute is cached WITH a failure marker and a
// retryAfter, so it is regenerated after the cooldown. Full lifecycle (cooldown, recovery,
// legacy entries, concurrency): __tests__/guidance-cache-route.test.mjs.
test('KI-16: static substitute after an AI failure is cached as a marked, retryable fallback', async () => {
  recs = all;
  nextResponse = () => new Response(JSON.stringify({ error: { message: 'Overloaded' } }), { status: 529 });
  const body = await (await callRoute(groupRec)).json();
  assert.equal(saved.length, 1);
  const e = saved[0].map.owner;
  assert.equal(e.planSource, 'static', 'usable standard guidance');
  assert.equal(e.aiStatus, 'failed');
  assert.equal(e.reasonCode, 'transient:api_529');
  assert.ok(Date.parse(e.retryAfter) > Date.now(), 'retry scheduled');
  assert.equal(body.retryable, true);
});

/**
 * Regression tests for /api/guide-plan.
 *
 * REGRESSION GUARDED: safeFocusIssue temporal-dead-zone crash (commit 247aa84)
 * — focusFingerprintId was read before `const safeFocusIssue` was declared,
 * throwing ReferenceError on every POST.
 *
 * Converted 2026-11-29 (Phase 0). The previous version copied the declaration
 * sequence into a local function, so moving the code in route.js could not
 * fail it. It now calls the real POST handler (Clerk, access, store and the
 * Anthropic transport mocked) and observes:
 *   - the request completes (a TDZ regression throws → 500 / rejection),
 *   - the persona cache key actually written (setGuidancePlanEntry key),
 *   - the sanitised focus fields actually sent in the model prompt.
 *
 * Intended behavior preserved (scenarios 1–6 of the original):
 *   1. focusIssue with fingerprintId → key `${persona}::${fingerprintId}`
 *   2. focusIssue without fingerprintId → key `${persona}`
 *   3. null focusIssue → key `${persona}`
 *   4. non-object focusIssue → ignored
 *   5. long fields truncated: message 300, fingerprintId 100, description 500, detail 500
 *   6. non-string fields dropped, never coerced
 */
import { test, mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

let saved, prompts, recs;
mock.module('@clerk/nextjs/server', { namedExports: { auth: async () => ({ userId: 'u1' }) } });
mock.module(new URL('../lib/report-access.js', import.meta.url).href, { namedExports: {
  authorizeReport: async () => ({ report: { id: 9, slug: 's', url: 'https://site.test/', userId: 'u1', seoData: null } }),
} });
mock.module(new URL('../lib/store.js', import.meta.url).href, { namedExports: {
  ensureGuidanceColumns: async () => {}, getGuidancePlan: async () => null,
  setGuidancePlanEntry: async (fp, uid, rid, key, entry) => { saved.push({ [key]: entry }); return true; },
  claimGuidanceGeneration: async () => true, releaseGuidanceGeneration: async () => {},
  getRecommendationsByReport: async () => structuredClone(recs),
} });
const { buildBaseRecommendations } = await import('../lib/recommendations.js');
const { assignIssueFingerprintIds } = await import('../lib/scoring.js');
const route = await import('../app/api/guide-plan/route.js');

const issues = assignIssueFingerprintIds([{ source: 'lighthouse', auditId: 'image-delivery-insight', area: 'Performance', severity: 'warning', message: 'Improve image delivery', items: [{ url: 'https://site.test/hero.jpg' }] }]);
recs = buildBaseRecommendations(issues, {});
const rec = recs.find(r => r.rec_type === 'group');
const plan = { evidenceSummary: 'Images can be delivered more efficiently.', steps: [{ title: 'Compress hero image', owner: { action: 'a' }, developer: { action: 'b' } }] };

beforeEach(() => {
  process.env.ANTHROPIC_API_KEY = 'sk-test-fake';
  saved = []; prompts = [];
  for (const m of ['info', 'warn', 'error', 'log']) mock.method(console, m, () => {});
  global.fetch = async (_u, o) => { prompts.push(JSON.parse(o.body).messages[0].content); return Response.json({ stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(plan) }] }); };
});
async function post(focusIssue, persona) {
  const res = await route.POST(new Request('https://x/api/guide-plan', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ recFingerprint: rec.fingerprint, reportId: 's', persona, ...(focusIssue !== undefined ? { focusIssue } : {}) }) }));
  assert.equal(res.status, 200, 'handler completes (TDZ regression would fail here)');
  return { body: await res.json(), key: Object.keys(saved.at(-1) || {})[0], prompt: prompts.at(-1) || '' };
}

test('1. fingerprintId present → compound persona key', async () => {
  const { key, body } = await post({ message: 'Improve image delivery', fingerprintId: 'lh:image-delivery-insight', detail: 'Element: <img src="/hero.jpg">' }, 'developer');
  assert.equal(key, 'developer::lh:image-delivery-insight');
  assert.equal(body.plan.planSource, 'ai');
  assert.match(prompts.at(-1), /SELECTED FINDING[\s\S]*Improve image delivery[\s\S]*<img src="\/hero\.jpg">/);
});

test('2. no fingerprintId → bare persona key', async () => {
  assert.equal((await post({ message: 'Improve image delivery' }, 'owner')).key, 'owner');
});

test('3. null focusIssue → bare persona key', async () => {
  assert.equal((await post(null, 'cms-admin')).key, 'cms-admin');
});

test('4. non-object focusIssue is ignored', async () => {
  const { key, prompt } = await post('lh:image-delivery-insight', 'developer');
  assert.equal(key, 'developer');
  assert.ok(!prompt.includes('SELECTED FINDING'), 'no focus section built from a string');
});

test('5. long focus fields are truncated before reaching the model', async () => {
  const { key, prompt } = await post({ message: 'A'.repeat(500), fingerprintId: 'B'.repeat(200), description: 'C'.repeat(1000), detail: 'D'.repeat(1000) }, 'owner');
  assert.equal(key, `owner::${'B'.repeat(100)}`, 'fingerprintId capped at 100');
  assert.ok(prompt.includes('A'.repeat(300)) && !prompt.includes('A'.repeat(301)), 'message capped at 300');
  for (const ch of ['C', 'D']) {
    assert.ok(prompt.includes(ch.repeat(500)), `${ch} field present`);
    assert.ok(!prompt.includes(ch.repeat(501)), `${ch} field capped at 500`);
  }
});

test('6. non-string fields are dropped, not coerced', async () => {
  const { key, prompt } = await post({ message: 42, fingerprintId: ['lh:foo'], description: null, detail: { foo: 1 } }, 'developer');
  assert.equal(key, 'developer');
  assert.ok(!prompt.includes('lh:foo'));
  assert.ok(!prompt.includes('[object Object]'));
});

test('persona aliases: cms → cms-admin; unknown → owner', async () => {
  assert.equal((await post(null, 'cms')).key, 'cms-admin');
  assert.equal((await post(null, 'superuser')).key, 'owner');
});

/**
 * Regression test — a chip click on a finding supplies findingFingerprintId to
 * /api/ask, and /api/ask auto-resolves the parent recommendation so the AI
 * receives that recommendation's measured evidence.
 *
 * Converted 2026-11-29 (Phase 0) from inline copies to production code:
 *   Layer 1  lib/ask-context.js buildAskDrawerContext()  (ReportClient onAskCernly)
 *   Layer 2  lib/ask-context.js buildAskRequestBody()    (AskCernlyDrawer POST)
 *   Layer 3+4 app/api/ask/route.js POST handler — real handler; Clerk, store and
 *            the Anthropic transport are mocked. Assertions read the system
 *            prompt actually sent to the model.
 *
 * The inline copy of layer 1 had already drifted: it forwarded
 * _findingFingerprintId for rec-level Action Plan tasks, which production
 * deliberately does not (ADR-008). That case is now asserted.
 */
import { test, mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

let report, recs, sent;
mock.module('@clerk/nextjs/server', { namedExports: { auth: async () => ({ userId: 'owner' }) } });
mock.module(new URL('../lib/store.js', import.meta.url).href, { namedExports: {
  getReportBySlug: async () => structuredClone(report), getReport: async () => structuredClone(report),
  getRecommendationsByReport: async () => structuredClone(recs), releaseAskSlot: async () => true, reserveAskSlot: async () => ({ allowed: true }),
} });

const { buildAskDrawerContext, buildAskRequestBody } = await import('../lib/ask-context.js');
const { buildBaseRecommendations } = await import('../lib/recommendations.js');
const { assignIssueFingerprintIds } = await import('../lib/scoring.js');
const { POST } = await import('../app/api/ask/route.js');

const fontIssue = () => assignIssueFingerprintIds([{
  area: 'Performance', source: 'lighthouse', auditId: 'font-display-insight', severity: 'warning',
  message: 'Font display', description: 'Consider setting font-display to swap.',
  items: [
    { url: 'https://use.typekit.net/Omnes-Regular.ttf', label: 'Omnes-Regular.ttf', wastedMs: 60 },
    { url: 'https://use.typekit.net/Omnes-SemiBold.ttf', label: 'Omnes-SemiBold.ttf', wastedMs: 35 },
  ],
}])[0];

beforeEach(() => {
  process.env.ANTHROPIC_API_KEY = 'sk-test-fake';
  const issue = fontIssue();
  report = { id: 1, userId: 'owner', url: 'https://site.test', scores: {}, issues: [issue] };
  recs = buildBaseRecommendations(report.issues, {});
  sent = null;
  global.fetch = async (_u, o) => { sent = JSON.parse(o.body); return Response.json({ content: [{ type: 'text', text: 'Grounded answer' }] }); };
});

const ask = body => POST(new Request('https://cernly.test/api/ask', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }));

test('layer 1: drawer context forwards the finding fingerprint, with and without a matched rec', () => {
  const issue = fontIssue();
  const rec = recs[0];
  const withRec = buildAskDrawerContext(issue, 'Why is this happening?', rec, null);
  assert.equal(withRec._findingFingerprintId, 'lh:font-display-insight');
  assert.equal(withRec._recFingerprint, rec.fingerprint);
  assert.equal(withRec._initialMessage, 'Why is this happening?');
  const noRec = buildAskDrawerContext(issue, 'Why is this happening?', null, null);
  assert.equal(noRec._findingFingerprintId, 'lh:font-display-insight');
  assert.ok(!('_recFingerprint' in noRec));
});

test('layer 1: rec-level Action Plan tasks do NOT forward a finding scope (ADR-008)', () => {
  const ctx = buildAskDrawerContext({ ...fontIssue(), _isRecLevelContext: true }, null, recs[0], null);
  assert.ok(!('_findingFingerprintId' in ctx));
  assert.equal(ctx._recFingerprint, recs[0].fingerprint);
});

test('layer 2: POST body carries findingFingerprintId; recFingerprint only when present', () => {
  const body = buildAskRequestBody({ question: 'q', reportId: 'r', messages: Array(9).fill({ role: 'user', content: 'x' }), findingFingerprintId: 'lh:font-display-insight', recFingerprint: null });
  assert.equal(body.findingFingerprintId, 'lh:font-display-insight');
  assert.ok(!('recFingerprint' in body));
  assert.equal(body.messages.length, 6, 'history trimmed to last 6');
  const withRec = buildAskRequestBody({ question: 'q', reportId: 'r', messages: [], findingFingerprintId: 'lh:font-display-insight', recFingerprint: 'resource-efficiency' });
  assert.equal(withRec.recFingerprint, 'resource-efficiency');
  const plat = buildAskRequestBody({ question: 'q', reportId: 'r', messages: [], detectedPlatform: null, userPlatform: { name: 'WordPress' } });
  assert.deepEqual(plat.userPlatform, { name: 'WordPress' });
  const platDetected = buildAskRequestBody({ question: 'q', reportId: 'r', messages: [], detectedPlatform: { name: 'Shopify' }, userPlatform: { name: 'WordPress' } });
  assert.ok(!('userPlatform' in platDetected), 'scan detection wins over user override');
});

test('layers 3+4: finding-only request auto-resolves the parent rec and its evidence reaches the model', async () => {
  const issue = report.issues[0];
  const parent = recs.find(r => r.finding_fingerprints?.includes(issue.canonicalFingerprintId));
  assert.ok(parent, 'font-display-insight belongs to a recommendation');
  const res = await ask({ question: 'Why is this happening?', reportId: 'slug', findingFingerprintId: issue.fingerprintId });
  assert.equal(res.status, 200);
  assert.ok(sent, 'model was called');
  assert.match(sent.system, /Omnes-Regular\.ttf/);
  assert.match(sent.system, /Omnes-SemiBold\.ttf/);
  assert.match(sent.system, new RegExp(parent.title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

test('layers 3+4: unknown finding is refused before the model is called', async () => {
  const res = await ask({ question: 'q', reportId: 'slug', findingFingerprintId: 'lh:unknown-audit' });
  assert.equal(res.status, 422);
  assert.equal(sent, null);
});

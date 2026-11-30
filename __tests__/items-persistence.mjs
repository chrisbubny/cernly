/**
 * Integration test — items[] must survive the full pipeline:
 *   scan → recommendations.js grouping → DB (JSONB) → retrieve → /api/ask
 *
 * Every stage is PRODUCTION code (ADR-018; previously inline mirrors — KI-25):
 *   1. lib/analyzers/a11y.js runA11yCheck       (network fetch mocked)
 *   2. lib/scoring.js assignIssueFingerprintIds + lib/recommendations.js buildBaseRecommendations
 *   3. JSON round-trip — the shape stored in recommendations.supporting_findings (JSONB)
 *   4. app/api/ask/route.js POST — the system prompt actually sent to Anthropic
 *      (Clerk, lib/store.js and fetch mocked; store returns the round-tripped rec)
 *
 * Acceptance criteria:
 *   1. The a11y analyzer produces items[] on missing-alt issues (src URLs + labels).
 *   2. Items survive grouping into supporting_findings.
 *   3. JSON round-trip (DB serialization) is lossless.
 *   4. The Ask system prompt names the affected items for a rec in focus.
 *   5. An elementContext question renders a FOCUS ELEMENT block with that item.
 */
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';

const HTML = `<html lang="en"><body>
  <img src="/hero.jpg">
  <img src="/logo.png">
  <img src="https://cdn.example.com/banner.webp?v=3">
  <img src="/team-photo.jpg">
  <img src="/team-photo2.jpg" alt="Team">
</body></html>`;

let report, recs, sent;
mock.module(new URL('../lib/proxy-fetch.js', import.meta.url).href, {
  namedExports: { proxyFetch: async () => new Response(HTML, { status: 200 }) },
});
mock.module('@clerk/nextjs/server', { namedExports: { auth: async () => ({ userId: 'owner' }) } });
mock.module(new URL('../lib/store.js', import.meta.url).href, { namedExports: {
  getReportBySlug: async () => structuredClone(report), getReport: async () => structuredClone(report),
  getRecommendationsByReport: async () => structuredClone(recs), releaseAskSlot: async () => true, reserveAskSlot: async () => ({ allowed: true }),
} });
for (const m of ['log', 'warn', 'error']) mock.method(console, m, () => {});

const { runA11yCheck } = await import('../lib/analyzers/a11y.js');
const { assignIssueFingerprintIds } = await import('../lib/scoring.js');
const { buildBaseRecommendations } = await import('../lib/recommendations.js');
const { POST } = await import('../app/api/ask/route.js');

process.env.ANTHROPIC_API_KEY = 'sk-test-fake';
globalThis.fetch = async (_u, o) => { sent = JSON.parse(o.body); return Response.json({ content: [{ type: 'text', text: 'Answer' }] }); };
const ask = body => POST(new Request('https://cernly.test/api/ask', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ question: 'Which images?', reportId: 'slug', ...body }) }));

// Stage 1 — analyzer
const scan = await runA11yCheck('https://site.test/');
const a11yIssue = scan.issues.find(i => i.checkId === 'images_missing_alt');
// Stage 2 — identity + grouping
const issues = assignIssueFingerprintIds(scan.issues);
const built = buildBaseRecommendations(issues, { a11yData: scan });
const altRec = built.find(r => r.finding_fingerprints.includes('a11y:images_missing_alt'));
const sf = altRec?.supporting_findings.find(f => f.canonicalFingerprintId === 'a11y:images_missing_alt');
// Stage 3 — DB serialization
const retrieved = JSON.parse(JSON.stringify({ supporting_findings: altRec.supporting_findings })).supporting_findings
  .find(f => f.canonicalFingerprintId === 'a11y:images_missing_alt');

test('1. a11y analyzer items contract', () => {
  assert.equal(a11yIssue.totalDetected, 4, '4 images missing alt');
  assert.ok(Array.isArray(a11yIssue.items));
  assert.equal(a11yIssue.items.length, 4);
  assert.ok(a11yIssue.items.every(i => i.url && i.label), 'every item has url + label');
  assert.ok(a11yIssue.items.some(i => i.label === 'banner.webp'), 'query string stripped from label');
});

test('2. items propagate into the recommendation supporting_findings', () => {
  assert.ok(altRec, 'a recommendation covers a11y:images_missing_alt');
  assert.deepEqual(sf.items, a11yIssue.items, 'supporting_finding retains items[]');
  assert.equal(sf.totalDetected, 4, 'supporting_finding retains totalDetected');
});

test('3. JSON round-trip (DB serialization) is lossless', () => {
  assert.deepEqual(retrieved.items, a11yIssue.items);
  assert.equal(retrieved.totalDetected, 4);
});

test('4. Ask: the rec-in-focus system prompt names the affected items', async () => {
  report = { id: 1, userId: 'owner', url: 'https://site.test/', scores: {}, issues };
  recs = JSON.parse(JSON.stringify(built));
  const res = await ask({ recFingerprint: altRec.fingerprint });
  assert.equal(res.status, 200);
  for (const name of ['hero.jpg', 'logo.png', 'banner.webp']) assert.ok(sent.system.includes(name), `system prompt includes ${name}`);
  assert.ok(!sent.system.includes('[object Object]'));
});

test('5. Ask: elementContext renders a FOCUS ELEMENT block with that item', async () => {
  const res = await ask({ elementContext: retrieved.items[0] });
  assert.equal(res.status, 200);
  assert.match(sent.system, /FOCUS ELEMENT \(the user is asking about this specific item\)/);
  const block = sent.system.slice(sent.system.indexOf('FOCUS ELEMENT'));
  assert.ok(block.includes('hero.jpg'), 'element block includes the filename');
});

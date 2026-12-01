/**
 * Regression test — "Improve image delivery" chip click with two affected elements
 *
 * Reproduces the reported scenario:
 *   - Finding: lh:uses-webp-images (Lighthouse "Improve image delivery")
 *   - Two affected elements: post-grid image, cb-logo.png
 *   - Chip clicked: "Why is this happening?"
 *
 * Before the fix: reportId was the UUID slug, getReport(slug) ran `WHERE id = $1`
 * on the integer PK and threw; the error was swallowed and the AI received no
 * report context ("I don't have the audit findings").
 * After the fix: the slug is resolved with getReportBySlug and the AI receives the
 * full finding context, including both affected elements.
 *
 * Every step runs PRODUCTION code (ADR-018; the drawer context, POST body,
 * rec auto-resolution and prompt builders were inline copies — KI-25):
 *   1–2 lib/scoring.js            fingerprint identity
 *   3   lib/ask-context.js        buildAskDrawerContext (ReportClient onAskCernly)
 *   4   lib/ask-context.js        buildAskRequestBody (AskCernlyDrawer POST body)
 *   5–9 app/api/ask/route.js POST (Clerk, lib/store.js and fetch mocked) — the slug
 *       lookup, rec auto-resolution and the system prompt actually sent to the model.
 * The recommendation comes from lib/recommendations.js buildBaseRecommendations.
 */
import { test, mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const SLUG = 'a1b2c3d4-e5f6-7890-abcd-ef1234567890';
let report, recs, sent, storeCalls;
mock.module('@clerk/nextjs/server', { namedExports: { auth: async () => ({ userId: 'owner' }) } });
mock.module(new URL('../lib/store.js', import.meta.url).href, { namedExports: {
  getReportBySlug: async slug => { storeCalls.push(['getReportBySlug', slug]); return slug === SLUG ? structuredClone(report) : null; },
  getReport: async id => { storeCalls.push(['getReport', id]); if (typeof id === 'string' && !/^\d+$/.test(id)) throw new Error('invalid input syntax for type integer'); return structuredClone(report); },
  getRecommendationsByReport: async id => { storeCalls.push(['getRecommendationsByReport', id]); return structuredClone(recs); },
  releaseAskSlot: async () => true, reserveAskSlot: async () => ({ allowed: true }),
} });
for (const m of ['log', 'warn', 'error']) mock.method(console, m, () => {});

const { generateIssueFingerprint, assignIssueFingerprintIds } = await import('../lib/scoring.js');
const { buildBaseRecommendations } = await import('../lib/recommendations.js');
const { buildAskDrawerContext, buildAskRequestBody } = await import('../lib/ask-context.js');
const { POST } = await import('../app/api/ask/route.js');

const rawIssue = {
  source: 'lh', auditId: 'uses-webp-images', message: 'Serve images in next-gen formats', area: 'Performance', severity: 'warning',
  description: 'Image formats like WebP and AVIF often provide better compression than PNG or JPEG.', displayValue: 'Est savings of 37 KiB',
  items: [
    { url: 'https://chrisbubny.me/wp-content/uploads/2024/03/post-grid-1.jpg', label: 'post-grid-1.jpg', wastedBytes: 28672 },
    { url: 'https://chrisbubny.me/wp-content/uploads/2024/01/cb-logo.png', label: 'cb-logo.png', wastedBytes: 9216 },
  ],
};
const [withFp] = assignIssueFingerprintIds([rawIssue]);
const built = buildBaseRecommendations([withFp], {});
const imageRec = built.find(r => r.finding_fingerprints.includes('lh:uses-webp-images'));

process.env.ANTHROPIC_API_KEY = 'sk-test-fake';
beforeEach(() => {
  sent = null; storeCalls = [];
  report = { id: 42, slug: SLUG, userId: 'owner', url: 'https://chrisbubny.me/', scores: {}, issues: [withFp] };
  recs = built;
  globalThis.fetch = async (_u, o) => { sent = JSON.parse(o.body); return Response.json({ content: [{ type: 'text', text: 'Grounded answer' }] }); };
});
const post = body => POST(new Request('https://cernly.test/api/ask', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }));

test('1–2. fingerprint identity is lh:uses-webp-images', () => {
  assert.equal(generateIssueFingerprint(rawIssue), 'lh:uses-webp-images');
  assert.equal(withFp.fingerprintId, 'lh:uses-webp-images');
  assert.ok(imageRec, 'grouped into a recommendation');
  assert.equal(imageRec.fingerprint, 'image-optimization');
});

test('3–4. chip click → drawer context → POST body (finding-specific, slug as reportId)', () => {
  const ctx = buildAskDrawerContext(withFp, 'Why is this happening?', imageRec, null);
  assert.equal(ctx._findingFingerprintId, 'lh:uses-webp-images');
  assert.equal(ctx._recFingerprint, 'image-optimization');
  assert.equal(ctx._initialMessage, 'Why is this happening?');
  const body = buildAskRequestBody({ question: ctx._initialMessage, reportId: SLUG, messages: [], findingFingerprintId: ctx._findingFingerprintId, recFingerprint: ctx._recFingerprint });
  assert.equal(body.reportId, SLUG);
  assert.equal(body.findingFingerprintId, 'lh:uses-webp-images');
  assert.equal(body.recFingerprint, 'image-optimization');
});

test('5. root cause: the route resolves the UUID slug with getReportBySlug, never the integer-PK lookup', async () => {
  const res = await post({ question: 'Why is this happening?', reportId: SLUG, messages: [], findingFingerprintId: 'lh:uses-webp-images', recFingerprint: 'image-optimization' });
  assert.equal(res.status, 200);
  assert.ok(storeCalls.some(([fn, a]) => fn === 'getReportBySlug' && a === SLUG));
  assert.ok(!storeCalls.some(([fn, a]) => fn === 'getReport' && a === SLUG), 'slug never passed to getReport');
});

test('6–7. both affected elements, with sizes, and the finding reach the model', async () => {
  await post({ question: 'Why is this happening?', reportId: SLUG, messages: [], findingFingerprintId: 'lh:uses-webp-images', recFingerprint: 'image-optimization' });
  const sys = sent.system;
  assert.match(sys, /FOCUS FINDING \[lh:uses-webp-images\]/);
  assert.ok(sys.includes('Serve images in next-gen formats'));
  assert.ok(sys.includes('WebP and AVIF'), 'finding description');
  assert.match(sys, /RECOMMENDATION IN FOCUS: /);
  assert.ok(sys.includes(imageRec.title));
  for (const name of ['post-grid-1.jpg', 'cb-logo.png']) assert.ok(sys.includes(name), `includes ${name}`);
  assert.ok(sys.includes('28672') && sys.includes('9216'), 'measured sizes forwarded verbatim');
  assert.ok(!sys.includes('[object Object]'));
});

test('8. auto-resolution: no recFingerprint sent → the rec is resolved from finding_fingerprints', async () => {
  const res = await post({ question: 'Why is this happening?', reportId: SLUG, messages: [], findingFingerprintId: 'lh:uses-webp-images' });
  assert.equal(res.status, 200);
  assert.match(sent.system, /RECOMMENDATION IN FOCUS: /);
  assert.ok(sent.system.includes('cb-logo.png'));
});

test('9. focus context selects the evidence-specific instruction, not the generic one', async () => {
  await post({ question: 'Why is this happening?', reportId: SLUG, messages: [], findingFingerprintId: 'lh:uses-webp-images' });
  assert.ok(sent.system.includes('When RECOMMENDATION IN FOCUS, FOCUS FINDING, or FOCUS ELEMENT is present in the context, answer specifically'));
});

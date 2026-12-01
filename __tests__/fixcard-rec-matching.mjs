/**
 * Regression tests for the FixCard / FindingRow recommendation matching pipeline.
 *
 * REGRESSION GUARDED: missing "Guide me through this fix" buttons because
 * mapRecommendation() returned finding_fingerprints: [] for older rows. The fix
 * merges supporting_findings[*].fingerprintId into finding_fingerprints.
 *
 * Converted 2026-11-29 (Phase 0) from inline copies to production code:
 *   - lib/store.js getRecommendationsByReport() → mapRecommendation()   (pg mocked)
 *   - lib/rec-map.js buildRecMap(), resolveIssueRec()  (extracted verbatim from
 *     app/report/[slug]/ReportClient.js, which now imports them)
 * The button condition in ReportClient is `onGuide && rec`; `rec` is
 * resolveIssueRec(...), so a non-null resolution is the visibility contract.
 *
 * Scenario 6 previously re-implemented the pre-fix behavior to show it failed.
 * That proved nothing about production; it is replaced by the production
 * behavior for a row with no recoverable finding fingerprints.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installPgMock } from './helpers/pg-mock.mjs';

const db = installPgMock();
const store = await import('../lib/store.js');
const { buildRecMap, resolveIssueRec } = await import('../lib/rec-map.js');

async function mapRows(rows) {
  db.reset();
  db.onQuery(/FROM recommendations WHERE report_id/, () => ({ rows }));
  return store.getRecommendationsByReport(1);
}
const visible = (recMap, issue) => !!resolveIssueRec(recMap, issue);

test('1. old row: empty finding_fingerprints, populated supporting_findings → resolvable', async () => {
  const [rec] = await mapRows([{
    fingerprint: 'performance-render-blocking-resources', title: 'Eliminate render-blocking resources',
    finding_fingerprints: null,
    supporting_findings: JSON.stringify([{ fingerprintId: 'lh:render-blocking-resources', severity: 'warning' }]),
  }]);
  assert.deepEqual(rec.finding_fingerprints, ['lh:render-blocking-resources']);
  const recMap = buildRecMap([rec]);
  assert.ok(visible(recMap, { fingerprintId: 'lh:render-blocking-resources' }));
  assert.equal(recMap['lh:render-blocking-resources'], rec);
});

test('2. explicit finding_fingerprints overlapping supporting_findings → no duplicates', async () => {
  const [rec] = await mapRows([{
    fingerprint: 'performance-uses-responsive-images',
    finding_fingerprints: ['lh:uses-responsive-images', 'lh:uses-responsive-images:2'],
    supporting_findings: [{ fingerprintId: 'lh:uses-responsive-images' }, { fingerprintId: 'lh:uses-responsive-images:2' }],
  }]);
  assert.deepEqual([...rec.finding_fingerprints].sort(), ['lh:uses-responsive-images', 'lh:uses-responsive-images:2']);
  const recMap = buildRecMap([rec]);
  assert.ok(visible(recMap, { fingerprintId: 'lh:uses-responsive-images' }));
  assert.ok(visible(recMap, { fingerprintId: 'lh:uses-responsive-images:2' }));
});

test('3. rec with several findings only in supporting_findings → all resolvable', async () => {
  const [rec] = await mapRows([{
    fingerprint: 'seo-meta', finding_fingerprints: [],
    supporting_findings: [{ fingerprintId: 'seo:meta_desc_missing' }, { fingerprintId: 'seo:og_tags_incomplete' }, { fingerprintId: 'seo:canonical_missing' }],
  }]);
  assert.equal(rec.finding_fingerprints.length, 3);
  const recMap = buildRecMap([rec]);
  for (const fp of rec.finding_fingerprints) assert.ok(visible(recMap, { fingerprintId: fp }), fp);
});

test('4. rec fingerprint and finding fingerprint both index the rec; unknown finding does not', async () => {
  const [rec] = await mapRows([{
    fingerprint: 'js-overhead', finding_fingerprints: null,
    supporting_findings: [{ fingerprintId: 'lh:font-display-insight' }],
  }]);
  const recMap = buildRecMap([rec]);
  assert.ok(recMap['js-overhead']);
  assert.ok(visible(recMap, { fingerprintId: 'lh:font-display-insight' }));
  assert.ok(!visible(recMap, { fingerprintId: 'lh:non-existent-audit' }));
});

test('5. 20 affected resources resolve to one rec, no duplicates', async () => {
  const [rec] = await mapRows([{
    fingerprint: 'image-optimization', finding_fingerprints: null,
    supporting_findings: Array.from({ length: 20 }, (_, i) => ({ fingerprintId: i === 0 ? 'lh:image-delivery-insight' : `lh:image-delivery-insight:${i + 1}` })),
  }]);
  assert.equal(new Set(rec.finding_fingerprints).size, 20);
  const recMap = buildRecMap([rec]);
  assert.ok(visible(recMap, { fingerprintId: 'lh:image-delivery-insight' }));
  assert.ok(visible(recMap, { fingerprintId: 'lh:image-delivery-insight:20' }));
});

test('6. row with no finding fingerprints anywhere → finding does not resolve (button hidden)', async () => {
  const [rec] = await mapRows([{ fingerprint: 'request-chain', finding_fingerprints: [], supporting_findings: null }]);
  const recMap = buildRecMap([rec]);
  assert.equal(resolveIssueRec(recMap, { fingerprintId: 'lh:network-dependency-tree-insight' }), null);
});

test('7. ordinal-suffixed issue resolves through canonicalFingerprintId (finding recs)', async () => {
  const [rec] = await mapRows([{ fingerprint: 'lh:legacy-javascript-insight', rec_type: 'finding', finding_fingerprints: ['lh:legacy-javascript-insight'], supporting_findings: null }]);
  const recMap = buildRecMap([rec]);
  assert.equal(resolveIssueRec(recMap, { fingerprintId: 'lh:legacy-javascript-insight:2', canonicalFingerprintId: 'lh:legacy-javascript-insight' }), rec);
});

test('8. Action Plan tasks prefer the pre-resolved _rec', () => {
  const pre = { fingerprint: 'js-overhead' };
  const other = { fingerprint: 'other', finding_fingerprints: ['lh:x'] };
  assert.equal(resolveIssueRec(buildRecMap([other]), { fingerprintId: 'lh:x', _rec: pre }, { preferResolved: true }), pre);
  assert.equal(resolveIssueRec(buildRecMap([other]), { fingerprintId: 'lh:x', _rec: pre }), other, 'finding rows ignore _rec');
  assert.equal(resolveIssueRec(null, { fingerprintId: 'lh:x' }), null);
});

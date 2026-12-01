/**
 * Regression test: group_key routing for recommendations.
 *
 * Converted 2026-11-29 (Phase 0) from inline copies to production code:
 *   - lib/store.js getRecommendationsByReport() → mapRecommendation()
 *   - lib/store.js saveRecommendations()
 *   - lib/recommendations.js buildBaseRecommendations(), RECOMMENDATION_GROUPS
 * pg is mocked (helpers/pg-mock.mjs); no database is touched.
 *
 * Intended behavior preserved:
 *   1. A group rec row saved before the group_key column existed (NULL) reads
 *      back with group_key === fingerprint, so static plans and CTAs still route.
 *   2. An explicit group_key is preserved on read.
 *   3. buildBaseRecommendations sets group_key on every group rec.
 *   4. A group rec saved without group_key still reads back routable (round trip).
 *
 * Superseded assertion (ADR-012, ee2aa9b): the copy asserted that
 * saveRecommendations writes `group_key || fingerprint`. Production now writes
 * `group_key || null`, so per-finding recs (rec_type 'finding') never acquire a
 * self-referencing group_key. Intent 4 covers the routing guarantee the old
 * assertion protected; per-finding behavior is asserted explicitly below.
 *
 * Run: npm test -- group-key-regression   (or see CLAUDE.md §8)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installPgMock } from './helpers/pg-mock.mjs';

const db = installPgMock();
const store = await import('../lib/store.js');
const { buildBaseRecommendations, RECOMMENDATION_GROUPS } = await import('../lib/recommendations.js');

const readBack = async rows => {
  db.reset();
  db.onQuery(/FROM recommendations WHERE report_id/, () => ({ rows }));
  return store.getRecommendationsByReport(1);
};

test('1. legacy group row with group_key NULL falls back to fingerprint', async () => {
  const [rec] = await readBack([{ fingerprint: 'image-optimization', group_key: null, rec_type: null }]);
  assert.equal(rec.group_key, 'image-optimization');
  const [js] = await readBack([{ fingerprint: 'js-overhead', group_key: null }]);
  assert.equal(js.group_key, 'js-overhead');
  assert.notEqual(js.group_key, 'image-optimization', 'image CTA must not fire for other groups');
});

test('2. explicit group_key is preserved on read', async () => {
  const [rec] = await readBack([{ fingerprint: 'image-optimization', group_key: 'image-optimization', rec_type: 'group' }]);
  assert.equal(rec.group_key, 'image-optimization');
});

test('3. buildBaseRecommendations sets group_key on every group rec', () => {
  const issues = [
    { auditId: 'image-delivery-insight', fingerprintId: 'lh:image-delivery-insight', canonicalFingerprintId: 'lh:image-delivery-insight', severity: 'warning', area: 'Performance', message: 'Improve image delivery' },
    { auditId: 'unused-javascript', fingerprintId: 'lh:unused-javascript', canonicalFingerprintId: 'lh:unused-javascript', severity: 'warning', area: 'Performance', message: 'Reduce unused JavaScript' },
  ];
  const groups = buildBaseRecommendations(issues).filter(r => r.rec_type === 'group');
  assert.ok(groups.length >= 2);
  for (const rec of groups) {
    assert.ok('group_key' in rec, `${rec.fingerprint} has group_key`);
    assert.equal(rec.group_key, rec.fingerprint);
    assert.ok(RECOMMENDATION_GROUPS[rec.group_key], `${rec.group_key} is a real group`);
  }
});

test('4. group rec saved without group_key reads back routable (round trip)', async () => {
  db.reset();
  await store.saveRecommendations(1, 'u1', [{ fingerprint: 'image-optimization', rec_type: 'group', title: 't', category: 'Performance', priority: 'high' }]);
  const insert = db.calls.find(c => /INSERT INTO recommendations/.test(c.sql));
  assert.ok(insert, 'INSERT issued');
  const cols = insert.sql.match(/\(report_id,[^)]*\)/)[0].replace(/[()\s]/g, '').split(',');
  const row = Object.fromEntries(cols.map((c, i) => [c, insert.params[i]]));
  const [rec] = await readBack([row]);
  assert.equal(rec.group_key, 'image-optimization');
});

test('per-finding recs keep group_key null on save and read (ADR-012)', async () => {
  db.reset();
  await store.saveRecommendations(1, 'u1', [{ fingerprint: 'lh:lcp-breakdown-insight', rec_type: 'finding', group_key: null, title: 'LCP breakdown', category: 'Performance', priority: 'high' }]);
  const insert = db.calls.find(c => /INSERT INTO recommendations/.test(c.sql));
  const cols = insert.sql.match(/\(report_id,[^)]*\)/)[0].replace(/[()\s]/g, '').split(',');
  const row = Object.fromEntries(cols.map((c, i) => [c, insert.params[i]]));
  assert.equal(row.group_key, null);
  assert.equal(row.rec_type, 'finding');
  const [rec] = await readBack([row]);
  assert.equal(rec.group_key, null);
});

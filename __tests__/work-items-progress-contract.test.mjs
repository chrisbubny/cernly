// Guided Fix progress persistence contract (KI-26 fixed, Step 2 PR 4).
// The body GuidedFix sends (lib/guide-progress.js buildGuideProgressPatch) goes to the
// PRODUCTION /api/work-items handler and lib/store.js (Clerk and pg mocked); what GET
// returns is read back with the same module GuidedFix uses (readGuideProgress).
// Real-database behaviour (merge, scoping, users, sessions): guide-progress-db.mjs.
import { test, mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import { installPgMock } from './helpers/pg-mock.mjs';
import { buildGuideProgressPatch, readGuideProgress, sanitizeGuideProgress } from '../lib/guide-progress.js';

let stored, userId;
const db = installPgMock();
mock.module('@clerk/nextjs/server', { namedExports: { auth: async () => ({ userId }) } });
const route = await import('../app/api/work-items/route.js');
const writes = () => db.calls.filter(c => /INSERT INTO work_items|UPDATE work_items/.test(c.sql));
beforeEach(() => {
  db.reset(); userId = 'owner';
  stored = { id: 77, rec_fingerprint: 'lh:lcp-breakdown-insight', scope_key: 'site.test/', user_status: 'in_progress', guide_progress: null, updated_at: '2026-11-29T12:00:00Z' };
  db.onQuery(/FROM work_items/, () => ({ rows: stored.guide_progress ? [stored] : [] }));
  db.onQuery(/INSERT INTO work_items/, (sql, p) => {
    stored = { ...stored, user_id: p[0], rec_fingerprint: p[1], scope_key: p[2], guide_progress: { ...(stored.guide_progress || {}), ...JSON.parse(p[3]) } };
    return { rows: [stored] };
  });
  for (const m of ['error', 'log', 'warn']) mock.method(console, m, () => {});
});
const patch = body => route.PATCH(new Request('https://cernly.test/api/work-items', { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }));
const get = () => route.GET(new Request('https://cernly.test/api/work-items?url=https%3A%2F%2Fsite.test%2F'));

test('KI-26: the body GuidedFix sends is accepted and stored for the signed-in user, rec and page scope', async () => {
  const body = buildGuideProgressPatch({ recFingerprint: 'lh:lcp-breakdown-insight', pageUrl: 'https://site.test/', progress: { step: 2, role: 'cms-admin', completedSteps: ['s1'] } });
  const res = await patch(body);
  assert.equal(res.status, 200);
  const { workItem } = await res.json();
  assert.deepEqual(workItem.guideProgress, { step: 2, role: 'cms-admin', completedSteps: ['s1'] });
  const [w] = writes();
  assert.equal(w.params[0], 'owner', 'owner is the authenticated caller, never taken from the body');
  assert.equal(w.params[1], 'lh:lcp-breakdown-insight');
  assert.ok(w.params[2], 'scope key derived from pageUrl');
});

test('KI-26: GET returns `guideProgress`, which is what GuidedFix restores from', async () => {
  await patch(buildGuideProgressPatch({ recFingerprint: 'lh:lcp-breakdown-insight', pageUrl: 'https://site.test/', progress: { step: 2, role: 'developer' } }));
  const item = (await (await get()).json()).workItems['lh:lcp-breakdown-insight'];
  assert.deepEqual(readGuideProgress(item), { step: 2, role: 'developer' });
});

test('the old body shape is still rejected (400) and nothing is written', async () => {
  const res = await patch({ id: 77, guide_progress: { step: 2 } });
  assert.equal(res.status, 400);
  assert.equal(writes().length, 0);
});

test('only well-formed progress fields are stored; a body with none is rejected', async () => {
  const res = await patch({ recFingerprint: 'r', pageUrl: 'https://site.test/', guideProgress: { step: 99, role: 'admin', completedSteps: 'x', evil: '<script>' } });
  assert.equal(res.status, 400);
  assert.equal(writes().length, 0);
  await patch({ recFingerprint: 'r', pageUrl: 'https://site.test/', guideProgress: { step: 1, role: 'nope', extra: 1 } });
  assert.deepEqual(JSON.parse(writes().at(-1).params[3]), { step: 1 });
});

test('unauthenticated saves are rejected', async () => {
  userId = null;
  assert.equal((await patch(buildGuideProgressPatch({ recFingerprint: 'r', pageUrl: 'https://site.test/', progress: { step: 1 } }))).status, 401);
  assert.equal(writes().length, 0);
});

test('a database failure is a 500 (the client then shows "progress couldn\'t be saved")', async () => {
  db.reset();   // first matching handler wins in the pg mock
  db.onQuery(/INSERT INTO work_items/, () => { throw new Error('db down'); });
  assert.equal((await patch(buildGuideProgressPatch({ recFingerprint: 'r', pageUrl: 'https://site.test/', progress: { step: 1 } }))).status, 500);
});

test('sanitizeGuideProgress: bounds, roles, dedupe, caps', () => {
  assert.deepEqual(sanitizeGuideProgress({ step: 3, role: 'owner', completedSteps: ['a', 'a', 'b', '', 5] }), { step: 3, role: 'owner', completedSteps: ['a', 'b'] });
  assert.deepEqual(sanitizeGuideProgress({ step: -1 }), {});
  assert.deepEqual(sanitizeGuideProgress({ step: 1.5 }), {});
  assert.equal(sanitizeGuideProgress({ completedSteps: Array.from({ length: 80 }, (_, i) => `s${i}`) }).completedSteps.length, 50);
  assert.deepEqual(sanitizeGuideProgress(null), {});
  assert.equal(buildGuideProgressPatch({ recFingerprint: '', pageUrl: 'x', progress: {} }), null);
  assert.equal(readGuideProgress({ guide_progress: { step: 2 } }), null, 'only the API field is read');
});

// KI-26 (characterization): Guided Fix progress persistence contract.
// The browser test (__tests__/browser/guided-fix.spec.mjs) captures the PATCH body the
// production GuidedFix sends: { id, guide_progress }. Here that exact shape is sent to
// the PRODUCTION /api/work-items handler and lib/store.js (Clerk and pg mocked).
// When KI-26 is fixed, flip these assertions: the client's body is accepted and the
// stored progress round-trips into the shape GuidedFix reads.
import { test, mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import { installPgMock } from './helpers/pg-mock.mjs';

const ROW = { id: 77, rec_fingerprint: 'lh:lcp-breakdown-insight', scope_key: 'site.test', user_status: 'in_progress', guide_progress: { step: 2, role: 'cms-admin', completedSteps: [] }, updated_at: '2026-11-29T12:00:00Z' };
const db = installPgMock();
mock.module('@clerk/nextjs/server', { namedExports: { auth: async () => ({ userId: 'owner' }) } });
const route = await import('../app/api/work-items/route.js');
const writes = () => db.calls.filter(c => /INSERT INTO work_items|UPDATE work_items/.test(c.sql));
beforeEach(() => {
  db.reset();
  db.onQuery(/FROM work_items/, () => ({ rows: [ROW] }));
  db.onQuery(/INSERT INTO work_items|UPDATE work_items/, (sql, p) => ({ rows: [{ ...ROW, guide_progress: JSON.parse(p.find(x => typeof x === 'string' && x.startsWith('{')) || '{}') }] }));
  for (const m of ['error', 'log', 'warn']) mock.method(console, m, () => {});
});

const patch = body => route.PATCH(new Request('https://cernly.test/api/work-items', { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }));

test('KI-26: the body GuidedFix sends is rejected (400) and nothing is stored', async () => {
  const res = await patch({ id: 77, guide_progress: { step: 2, role: 'cms-admin', completedSteps: [] } });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /recFingerprint is required/);
  assert.equal(writes().length, 0, 'nothing written');
});

test('control: the body the route expects is accepted', async () => {
  const res = await patch({ recFingerprint: 'lh:lcp-breakdown-insight', pageUrl: 'https://site.test/', guideProgress: { step: 2, role: 'cms-admin' } });
  assert.equal(res.status, 200);
  assert.equal(writes().length, 1);
});

test('KI-26: GET returns progress as `guideProgress`; GuidedFix reads `guide_progress`', async () => {
  const res = await route.GET(new Request('https://cernly.test/api/work-items?url=https%3A%2F%2Fsite.test%2F'));
  const body = await res.json();
  const item = body.workItems?.['lh:lcp-breakdown-insight'];
  assert.ok(item, 'work item keyed by rec fingerprint');
  assert.deepEqual(item.guideProgress, { step: 2, role: 'cms-admin', completedSteps: [] });
  assert.ok(!('guide_progress' in item), 'the field GuidedFix reads is absent');
});

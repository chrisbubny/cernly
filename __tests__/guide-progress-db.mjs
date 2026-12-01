// REAL PostgreSQL test for Guided Fix progress (KI-26 fix, Step 2 PR 4).
// PRODUCTION /api/work-items handler + lib/store.js on the real work_items table;
// only Clerk is mocked (to switch users). Local databases only (`--with-db`).
import { test, mock, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';

const url = process.env.DATABASE_URL || '';
const host = (() => { try { return new URL(url).hostname; } catch { return ''; } })();
if (!['localhost', '127.0.0.1', '::1', '[::1]'].includes(host)) {
  console.error(`guide-progress-db: refusing to run against host "${host || '(none)'}" — local databases only.`);
  process.exit(1);
}

let userId = null;
mock.module('@clerk/nextjs/server', { namedExports: { auth: async () => ({ userId }) } });
const route = await import('../app/api/work-items/route.js');
const { buildGuideProgressPatch, readGuideProgress } = await import('../lib/guide-progress.js');
const raw = new pg.Pool({ connectionString: url.replace(/\/[^/?]+(\?|$)/, '/defaultdb$1'), ssl: { rejectUnauthorized: false }, options: '--search_path=app' });
const P = `gp-db-${Date.now()}-`;
const A = `${P}alice`, B = `${P}bob`;
const PAGE1 = 'https://progress.test/pricing', PAGE2 = 'https://progress.test/about';

after(async () => { await raw.query('DELETE FROM work_items WHERE user_id LIKE $1', [`${P}%`]); await raw.end(); process.exit(0); });

const as = u => { userId = u; };
async function save(rec, pageUrl, progress) {
  const res = await route.PATCH(new Request('https://x/api/work-items', { method: 'PATCH', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(buildGuideProgressPatch({ recFingerprint: rec, pageUrl, progress })) }));
  return { status: res.status, body: await res.json() };
}
async function restore(rec, pageUrl) {   // what a fresh page load (new session) would read
  const res = await route.GET(new Request(`https://x/api/work-items?url=${encodeURIComponent(pageUrl)}`));
  return readGuideProgress((await res.json()).workItems?.[rec]);
}
for (const m of ['log', 'error', 'warn']) mock.method(console, m, () => {});

test('save, then a new request (fresh session) restores it', async () => {
  as(A);
  assert.equal((await save('lh:lcp-breakdown-insight', PAGE1, { step: 2, role: 'cms-admin' })).status, 200);
  assert.deepEqual(await restore('lh:lcp-breakdown-insight', PAGE1), { step: 2, role: 'cms-admin' });
});

test('partial saves merge: role, then step, then completed steps', async () => {
  as(A);
  await save('image-optimization', PAGE1, { role: 'developer' });
  await save('image-optimization', PAGE1, { step: 1 });
  await save('image-optimization', PAGE1, { completedSteps: ['s1'] });
  assert.deepEqual(await restore('image-optimization', PAGE1), { step: 1, role: 'developer', completedSteps: ['s1'] });
});

test('concurrent saves to one work item lose no field', async () => {
  as(A);
  await Promise.all([
    save('seo-meta', PAGE1, { role: 'owner' }),
    save('seo-meta', PAGE1, { completedSteps: ['a', 'b'] }),
    save('seo-meta', PAGE1, { step: 3 }),
  ]);
  assert.deepEqual(await restore('seo-meta', PAGE1), { step: 3, role: 'owner', completedSteps: ['a', 'b'] });
});

test('recommendations are independent on the same page', async () => {
  as(A);
  await save('rec-one', PAGE1, { step: 1 });
  await save('rec-two', PAGE1, { step: 3 });
  assert.equal((await restore('rec-one', PAGE1)).step, 1);
  assert.equal((await restore('rec-two', PAGE1)).step, 3);
});

test('page URL scoping is preserved: the same rec on two pages keeps separate progress', async () => {
  as(A);
  await save('lh:unused-css-rules', PAGE1, { step: 1 });
  await save('lh:unused-css-rules', PAGE2, { step: 2 });
  assert.equal((await restore('lh:unused-css-rules', PAGE1)).step, 1);
  assert.equal((await restore('lh:unused-css-rules', PAGE2)).step, 2);
});

test('site-wide recs keep their domain scope (shared across pages, as before)', async () => {
  as(A);
  await save('security-headers', PAGE1, { step: 2 });
  assert.equal((await restore('security-headers', PAGE2)).step, 2);
});

test('ownership: another user neither sees nor overwrites this progress', async () => {
  as(A); await save('owned-rec', PAGE1, { step: 2, role: 'developer' });
  as(B);
  assert.equal(await restore('owned-rec', PAGE1), null, 'B sees nothing');
  await save('owned-rec', PAGE1, { step: 0 });
  as(A);
  assert.deepEqual(await restore('owned-rec', PAGE1), { step: 2, role: 'developer' }, "A's progress unchanged");
});

test('workflow status: the first save marks the item in progress; a later save keeps "verify"', async () => {
  as(A);
  await save('status-rec', PAGE1, { step: 1 });
  let row = (await raw.query('SELECT user_status FROM work_items WHERE user_id = $1 AND rec_fingerprint = $2', [A, 'status-rec'])).rows[0];
  assert.equal(row.user_status, 'in_progress');
  await raw.query("UPDATE work_items SET user_status = 'verify' WHERE user_id = $1 AND rec_fingerprint = $2", [A, 'status-rec']);
  await save('status-rec', PAGE1, { step: 3 });
  row = (await raw.query('SELECT user_status FROM work_items WHERE user_id = $1 AND rec_fingerprint = $2', [A, 'status-rec'])).rows[0];
  assert.equal(row.user_status, 'verify');
});

test('invalid progress is rejected and nothing is stored', async () => {
  as(A);
  assert.equal((await save('bad-rec', PAGE1, { step: 42, role: 'root' })).status, 400);
  assert.equal(await restore('bad-rec', PAGE1), null);
});

// REAL PostgreSQL test for Ask allowance reserve/release (KI-18 / D6; ADR-025).
// lib/store.js reserveAskSlot + releaseAskSlot on the real ask_usage table.
//
// Runs only with `npm test -- --with-db` against a LOCAL database (refuses any other
// host). Uses unique user ids and deletes its rows afterwards.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';

const url = process.env.DATABASE_URL || '';
const host = (() => { try { return new URL(url).hostname; } catch { return ''; } })();
if (!['localhost', '127.0.0.1', '::1', '[::1]'].includes(host)) {
  console.error(`ask-allowance-db: refusing to run against host "${host || '(none)'}" — local databases only.`);
  process.exit(1);
}

const store = await import('../lib/store.js');
const raw = new pg.Pool({ connectionString: url.replace(/\/[^/?]+(\?|$)/, '/defaultdb$1'), ssl: { rejectUnauthorized: false }, options: '--search_path=app', max: 20 });
const PREFIX = `allowance-db-${Date.now()}-`;
let n = 0;
const user = () => `${PREFIX}${n++}`;
const count = async (u, month = null) => (await raw.query(
  `SELECT ask_count FROM ask_usage WHERE user_id = $1 AND month = COALESCE($2::date, date_trunc('month', NOW() AT TIME ZONE 'UTC')::date)`, [u, month])).rows[0]?.ask_count ?? null;

after(async () => {
  await raw.query('DELETE FROM ask_usage WHERE user_id LIKE $1', [`${PREFIX}%`]);
  await raw.end();
  process.exit(0);
});

test('reserve returns the month it charged (first day, UTC)', async () => {
  const u = user();
  const r = await store.reserveAskSlot(u);
  assert.equal(r.allowed, true);
  const expected = (await raw.query("SELECT date_trunc('month', NOW() AT TIME ZONE 'UTC')::date::text AS m")).rows[0].m;
  assert.equal(r.month, expected);
  assert.match(r.month, /^\d{4}-\d{2}-01$/);
});

test('release returns exactly one slot; never below zero', async () => {
  const u = user();
  const r = await store.reserveAskSlot(u);
  await store.reserveAskSlot(u);
  assert.equal(await count(u), 2);
  assert.equal(await store.releaseAskSlot(u, r.month), true);
  assert.equal(await count(u), 1);
  assert.equal(await store.releaseAskSlot(u, r.month), true);
  assert.equal(await store.releaseAskSlot(u, r.month), false, 'at zero: nothing to release');
  assert.equal(await count(u), 0);
});

test('month boundary: a release lands on the charged month and never touches another month', async () => {
  const u = user();
  await raw.query("INSERT INTO ask_usage (user_id, month, ask_count) VALUES ($1, '2026-10-01', 5)", [u]);
  const r = await store.reserveAskSlot(u);   // current month
  assert.notEqual(r.month, '2026-10-01');
  assert.equal(await store.releaseAskSlot(u, '2026-10-01'), true);
  assert.equal(await count(u, '2026-10-01'), 4, 'October decremented');
  assert.equal(await count(u), 1, 'current month untouched');
});

test('release for a month with no row, or another user, changes nothing', async () => {
  const u = user(), other = user();
  const r = await store.reserveAskSlot(u);
  assert.equal(await store.releaseAskSlot(u, '2001-01-01'), false);
  assert.equal(await store.releaseAskSlot(other, r.month), false);
  assert.equal(await count(u), 1);
});

test('120 concurrent reservations at limit 100, then concurrent releases for 30 failed requests → 70', async () => {
  const u = user();
  const results = await Promise.all(Array.from({ length: 120 }, () => store.reserveAskSlot(u)));
  const allowed = results.filter(r => r.allowed);
  assert.equal(allowed.length, 100);
  assert.equal(await count(u), 100, 'never above the limit');
  await Promise.all(allowed.slice(0, 30).map(r => store.releaseAskSlot(u, r.month)));
  assert.equal(await count(u), 70);
});

test('interleaved concurrent reserve/release (mixed success and failure) ends at the number of delivered answers', async () => {
  const u = user();
  const outcomes = await Promise.all(Array.from({ length: 60 }, async (_, i) => {
    const r = await store.reserveAskSlot(u);
    if (!r.allowed) return 'refused';
    if (i % 3 === 0) { await store.releaseAskSlot(u, r.month); return 'failed'; }
    return 'answered';
  }));
  const answered = outcomes.filter(o => o === 'answered').length;
  assert.equal(await count(u), answered);
});

test('a released slot can be used again (failed asks do not consume the allowance)', async () => {
  const u = user();
  await raw.query("INSERT INTO ask_usage (user_id, month, ask_count) VALUES ($1, date_trunc('month', NOW() AT TIME ZONE 'UTC')::date, 99)", [u]);
  const last = await store.reserveAskSlot(u);
  assert.equal(last.allowed, true);
  assert.equal((await store.reserveAskSlot(u)).allowed, false, 'at the limit');
  await store.releaseAskSlot(u, last.month);                // that request failed
  assert.equal((await store.reserveAskSlot(u)).allowed, true, 'the user can ask again');
});

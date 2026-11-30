// lib/ask-allowance.js — per-request reservation (KI-18 / D6; ADR-025).
// Demonstrates that one failed request can never release more than one slot, whatever
// combination of cleanup paths runs, and never after its answer was delivered.
// Route wiring: __tests__/release1-runtime-auth.mjs; SQL: __tests__/ask-allowance-db.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAskReservation } from '../ask-allowance.js';

const RES = { allowed: true, count: 7, limit: 100, month: '2026-11-01' };
function make({ reservation = RES, releaseFn } = {}) {
  const released = [];
  const logs = [];
  const fn = releaseFn || (async (u, m) => { released.push([u, m]); await new Promise(r => setTimeout(r, 5)); return true; });
  const r = createAskReservation({ userId: 'u1', reservation, releaseFn: (...a) => fn(...a, released), log: l => logs.push(l) });
  return { r, released, logs };
}

test('held → release() returns the slot once, on the charged month', async () => {
  const { r, released } = make();
  assert.equal(r.state, 'held');
  assert.equal(r.charged, true);
  assert.equal(await r.release('all_models_failed'), true);
  assert.equal(r.state, 'released');
  assert.deepEqual(released, [['u1', '2026-11-01']]);
});

test('duplicate cleanup paths: failure branch + catch + finally → one release', async () => {
  const { r, released } = make();
  const a = await r.release('failure_branch');
  const b = await r.release('catch');
  if (r.state === 'held') await r.release('finally');
  assert.deepEqual([a, b], [true, true], 'later calls report the same outcome');
  assert.equal(released.length, 1);
});

test('50 concurrent release() calls → exactly one database release', async () => {
  const { r, released } = make();
  const results = await Promise.all(Array.from({ length: 50 }, (_, i) => r.release(`path${i}`)));
  assert.ok(results.every(x => x === true));
  assert.equal(released.length, 1);
});

test('answer delivered (consume) → no later path can release', async () => {
  const { r, released } = make();
  assert.equal(r.consume(), true);
  assert.equal(await r.release('late_error'), false);
  assert.equal(r.state, 'consumed');
  assert.equal(released.length, 0);
});

test('released first → consume() cannot resurrect the slot', async () => {
  const { r } = make();
  await r.release('x');
  assert.equal(r.consume(), false);
  assert.equal(r.state, 'released');
});

test('release in flight → consume() is refused (no answer may be counted as delivered twice)', async () => {
  const { r } = make();
  const p = r.release('x');
  assert.equal(r.state, 'releasing');
  assert.equal(r.consume(), false);
  await p;
});

test('database error during release → release_failed, never throws, never retried within the request', async () => {
  let attempts = 0;
  const { r, logs } = make({ releaseFn: async () => { attempts++; throw new Error('connection reset'); } });
  assert.equal(await r.release('a'), false);
  assert.equal(await r.release('b'), false);
  assert.equal(attempts, 1);
  assert.equal(r.state, 'release_failed');
  assert.ok(logs.some(l => /allowance_release failed .*error=Error/.test(l)));
  assert.ok(!logs.some(l => l.includes('connection reset')), 'error text not logged');
});

test('no row updated → release_failed (false), single attempt', async () => {
  let attempts = 0;
  const { r } = make({ releaseFn: async () => { attempts++; return false; } });
  assert.equal(await r.release('a'), false);
  assert.equal(await r.release('b'), false);
  assert.equal(attempts, 1);
});

test('nothing charged (bypass, fail-open, refused, or no month) → never releases', async () => {
  for (const reservation of [null, undefined, { allowed: false, count: 100, limit: 100 }, { allowed: true, count: 1, limit: 100 }]) {
    let attempts = 0;
    const r = createAskReservation({ userId: 'u1', reservation, releaseFn: async () => { attempts++; return true; } });
    assert.equal(r.state, 'none');
    assert.equal(r.charged, false);
    assert.equal(await r.release('x'), false);
    assert.equal(r.consume(), false);
    assert.equal(attempts, 0, JSON.stringify(reservation));
  }
});

test('two requests (original + client retry) each own their slot: two reservations, independent outcomes', async () => {
  const released = [];
  const fn = async (u, m) => { released.push(m); return true; };
  const first  = createAskReservation({ userId: 'u1', reservation: RES, releaseFn: fn });
  const second = createAskReservation({ userId: 'u1', reservation: { ...RES, count: 8 }, releaseFn: fn });
  await first.release('failed');
  second.consume();
  await first.release('again');
  await second.release('late');
  assert.deepEqual(released, ['2026-11-01']);
});

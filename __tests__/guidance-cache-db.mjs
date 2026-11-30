// REAL PostgreSQL test for the guidance-cache SQL in lib/store.js (Step 2 PR 2).
// setGuidancePlanEntry · claimGuidanceGeneration · releaseGuidanceGeneration
//
// Runs only with `npm test -- --with-db` and a LOCAL database (it refuses any
// DATABASE_URL whose host is not localhost/127.0.0.1/::1). It creates its own report
// and recommendation rows (ids ≥ 990000) and deletes them afterwards.
// Schema: db/schema.sql + lib/store.js ensure*() + `npm run migrate` (docs/testing.md).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';

const url = process.env.DATABASE_URL || '';
const host = (() => { try { return new URL(url).hostname; } catch { return ''; } })();
if (!['localhost', '127.0.0.1', '::1', '[::1]'].includes(host)) {
  console.error(`guidance-cache-db: refusing to run against host "${host || '(none)'}" — local databases only.`);
  process.exit(1);
}

const store = await import('../lib/store.js');
const raw = new pg.Pool({ connectionString: url.replace(/\/[^/?]+(\?|$)/, '/defaultdb$1'), ssl: { rejectUnauthorized: false }, options: '--search_path=app' });
const REPORT = 990001, USER = 'u-guidance-db', FP = 'grp-db';
const KEY = [FP, USER, REPORT];
const AI = { planFingerprint: 'fp1', planSource: 'ai', aiStatus: 'ok', steps: [{ title: 'AI step' }] };
const LEGACY_AI = { planFingerprint: 'fp1', planSource: 'ai', steps: [{ title: 'Legacy AI step' }] };
const FAILED = { planFingerprint: 'fp1', planSource: 'static', isStatic: true, aiStatus: 'failed', steps: [{ title: 'Standard' }] };

const setMap = map => raw.query('UPDATE recommendations SET guidance_plan = $1 WHERE report_id = $2', [map === null ? null : JSON.stringify(map), REPORT]);
const getMap = async () => (await raw.query('SELECT guidance_plan FROM recommendations WHERE report_id = $1', [REPORT])).rows[0].guidance_plan;
const soon = (ms = 60_000) => new Date(Date.now() + ms).toISOString();

before(async () => {
  await store.ensureRecommendationsTable?.();
  await store.ensureGuidanceColumns();
  await raw.query('DELETE FROM recommendations WHERE report_id = $1', [REPORT]);
  await raw.query("INSERT INTO reports (id, url) VALUES ($1, 'https://db.test/') ON CONFLICT (id) DO NOTHING", [REPORT]);
  await raw.query("INSERT INTO recommendations (report_id, user_id, fingerprint, title, category, priority) VALUES ($1, $2, $3, 'T', 'performance', 'high')", [REPORT, USER, FP]);
});
after(async () => {
  await raw.query('DELETE FROM recommendations WHERE report_id = $1', [REPORT]);
  await raw.query('DELETE FROM reports WHERE id = $1', [REPORT]);
  await raw.end();
  process.exit(0); // the store's pool is module-private
});

test('write into an empty (NULL) plan map', async () => {
  await setMap(null);
  assert.equal(await store.setGuidancePlanEntry(...KEY, 'owner', FAILED, { planFingerprint: 'fp1' }), true);
  assert.deepEqual(Object.keys(await getMap()), ['owner']);
});

test('40 concurrent writes for different personas all persist; stale entries are pruned', async () => {
  await setMap({ stale: { planFingerprint: 'old' }, owner: AI });
  const keys = Array.from({ length: 40 }, (_, i) => `developer::lh:x${i}`);
  const results = await Promise.all(keys.map(k => store.setGuidancePlanEntry(...KEY, k, { ...FAILED, k }, { planFingerprint: 'fp1' })));
  assert.ok(results.every(Boolean));
  const map = await getMap();
  for (const k of keys) assert.equal(map[k]?.k, k, `${k} persisted`);
  assert.deepEqual(map.owner, AI, 'unrelated persona untouched');
  assert.ok(!('stale' in map), 'stale fingerprint pruned');
});

test('protectAi: a fallback never replaces marked or legacy personalised guidance for the same fingerprint', async () => {
  for (const ai of [AI, LEGACY_AI]) {
    await setMap({ owner: ai });
    assert.equal(await store.setGuidancePlanEntry(...KEY, 'owner', FAILED, { planFingerprint: 'fp1', protectAi: true }), false);
    assert.deepEqual((await getMap()).owner, ai);
  }
});

test('D9: a marked fallback may replace a LEGACY static entry (no aiStatus)', async () => {
  await setMap({ owner: { planFingerprint: 'fp1', planSource: 'static', isStatic: true, steps: [{ title: 'Legacy standard' }] } });
  assert.equal(await store.setGuidancePlanEntry(...KEY, 'owner', FAILED, { planFingerprint: 'fp1', protectAi: true }), true);
  assert.equal((await getMap()).owner.aiStatus, 'failed');
});

test('protectAi allows replacing a fallback, and AI guidance for an old fingerprint', async () => {
  await setMap({ owner: FAILED });
  assert.equal(await store.setGuidancePlanEntry(...KEY, 'owner', { ...FAILED, attempts: 2 }, { planFingerprint: 'fp1', protectAi: true }), true);
  await setMap({ owner: { ...AI, planFingerprint: 'old' } });
  assert.equal(await store.setGuidancePlanEntry(...KEY, 'owner', FAILED, { planFingerprint: 'fp1', protectAi: true }), true);
  await setMap({ owner: { ...LEGACY_AI, steps: [] } });
  assert.equal(await store.setGuidancePlanEntry(...KEY, 'owner', FAILED, { planFingerprint: 'fp1', protectAi: true }), true, 'legacy AI entry without steps is not usable guidance');
});

test('SQL guard agrees with lib/guidance-cache.js isValidAiEntry on every entry shape', async () => {
  const { isValidAiEntry } = await import('../lib/guidance-cache.js');
  const shapes = [AI, LEGACY_AI, FAILED, { ...LEGACY_AI, planSource: undefined }, { ...LEGACY_AI, steps: [] },
    { ...LEGACY_AI, isStatic: true }, { ...LEGACY_AI, planSource: 'static' }, { ...AI, steps: [] }, { ...LEGACY_AI, steps: 'x' },
    { ...FAILED, aiStatus: 'failed', planSource: 'ai' }, { planFingerprint: 'fp1' },
    { planFingerprint: 'fp1', planSource: 'static', isStatic: true, steps: [{ title: 'Legacy standard' }] }];
  for (const shape of shapes) {
    const entry = JSON.parse(JSON.stringify(shape));
    await setMap({ owner: entry });
    const refused = !(await store.setGuidancePlanEntry(...KEY, 'owner', FAILED, { planFingerprint: 'fp1', protectAi: true }));
    assert.equal(refused, isValidAiEntry(entry), `SQL vs JS disagree on ${JSON.stringify(entry)}`);
  }
});

test('race: AI write and fallback write for the same persona, concurrently, 25 rounds → AI always survives', async () => {
  for (let i = 0; i < 25; i++) {
    await setMap({});
    await Promise.all([
      store.setGuidancePlanEntry(...KEY, 'owner', FAILED, { planFingerprint: 'fp1', protectAi: true }),
      store.setGuidancePlanEntry(...KEY, 'owner', AI, { planFingerprint: 'fp1' }),
    ]);
    // Either order: if the fallback landed first, the AI write replaced it; if AI landed first, the fallback was refused.
    assert.equal((await getMap()).owner.aiStatus, 'ok', `round ${i}`);
  }
});

test('lease: 30 concurrent claims for one persona → exactly one "claimed", 29 "held"', async () => {
  await setMap({ owner: FAILED });
  const r = await Promise.all(Array.from({ length: 30 }, () => store.claimGuidanceGeneration(...KEY, 'owner', soon())));
  assert.equal(r.filter(x => x === 'claimed').length, 1);
  assert.equal(r.filter(x => x === 'held').length, 29);
});

test('lease: 30 concurrent claims on an expired lease → still exactly one "claimed"', async () => {
  await setMap({ owner: FAILED, __generating: { owner: new Date(Date.now() - 1000).toISOString() } });
  const r = await Promise.all(Array.from({ length: 30 }, () => store.claimGuidanceGeneration(...KEY, 'owner', soon())));
  assert.deepEqual([r.filter(x => x === 'claimed').length, r.filter(x => x === 'held').length], [1, 29]);
});

test('lease: per persona; an expired lease can be reclaimed; release frees it', async () => {
  await setMap({});
  assert.equal(await store.claimGuidanceGeneration(...KEY, 'owner', soon()), 'claimed');
  assert.equal(await store.claimGuidanceGeneration(...KEY, 'developer', soon()), 'claimed');
  assert.equal(await store.claimGuidanceGeneration(...KEY, 'owner', soon()), 'held');
  await setMap({ __generating: { owner: new Date(Date.now() - 1000).toISOString() } });
  assert.equal(await store.claimGuidanceGeneration(...KEY, 'owner', soon()), 'claimed', 'expired lease reclaimed');
  await store.releaseGuidanceGeneration(...KEY, 'owner');
  assert.ok(!('__generating' in (await getMap())), 'empty lease map removed');
  assert.equal(await store.claimGuidanceGeneration(...KEY, 'owner', soon()), 'claimed');
});

test('a write releases only its own lease and keeps the others', async () => {
  await setMap({});
  await store.claimGuidanceGeneration(...KEY, 'owner', soon());
  await store.claimGuidanceGeneration(...KEY, 'developer', soon());
  await store.setGuidancePlanEntry(...KEY, 'owner', FAILED, { planFingerprint: 'fp1' });
  const map = await getMap();
  assert.deepEqual(Object.keys(map.__generating), ['developer']);
  assert.equal(map.owner.aiStatus, 'failed');
});

test('no recommendation row for this user → claim "no_row", write false, nothing created', async () => {
  const other = [FP, 'someone-else', REPORT];
  assert.equal(await store.claimGuidanceGeneration(...other, 'owner', soon()), 'no_row');
  assert.equal(await store.getGuidancePlan(...other), null, 'no row reads as null');
  assert.equal(await store.setGuidancePlanEntry(...other, 'owner', FAILED, { planFingerprint: 'fp1' }), false);
  assert.equal((await raw.query('SELECT count(*)::int AS n FROM recommendations WHERE report_id = $1', [REPORT])).rows[0].n, 1);
});

test('getGuidancePlan reads what the writes stored', async () => {
  await setMap({ owner: AI });
  assert.deepEqual((await store.getGuidancePlan(...KEY)).plan.owner, AI);
});

test('DB errors THROW from getGuidancePlan and claimGuidanceGeneration (never null / a claim)', async () => {
  // A real PostgreSQL error: report_id is INTEGER, so this fails inside the statement.
  const bad = [FP, USER, 'not-an-integer'];
  await assert.rejects(store.getGuidancePlan(...bad), e => e.code === '22P02');
  await assert.rejects(store.claimGuidanceGeneration(...bad, 'owner', soon()), e => e.code === '22P02');
  await assert.rejects(store.releaseGuidanceGeneration(...bad, 'owner'), e => e.code === '22P02');
});

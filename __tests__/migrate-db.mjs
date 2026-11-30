// REAL PostgreSQL test for the migration runner (KI-30 / KI-34): the runner alone
// initialises a completely fresh database and upgrades an existing one, with no HTTP
// endpoint involved. Imports the production runner (scripts/migrate.js) and runs it
// in throwaway schemas. Local databases only.
//
//   DATABASE_URL=postgres://…@localhost:…/defaultdb \
//     node --import ./lib/__tests__/alias-loader.mjs --test __tests__/migrate-db.mjs
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import pg from 'pg';
import { migrations, runMigrations, verifySchema } from '../scripts/migrate.js';

const url = process.env.DATABASE_URL || '';
const host = (() => { try { return new URL(url).hostname; } catch { return ''; } })();
if (!['localhost', '127.0.0.1', '::1', '[::1]'].includes(host)) {
  console.error(`migrate-db: refusing to run against host "${host || '(none)'}" — local databases only.`);
  process.exit(1);
}

const TS = Date.now();
const FRESH = `mig_fresh_${TS}`, LEGACY = `mig_legacy_${TS}`, PARTIAL = `mig_partial_${TS}`;
const ALL = migrations.map(m => m.name);
const admin = new pg.Pool({ connectionString: url, ssl: { rejectUnauthorized: false } });
const pools = [];
const quiet = () => {};

async function client(schema) {
  const p = new pg.Pool({ connectionString: url, ssl: { rejectUnauthorized: false }, options: `--search_path=${schema}` });
  pools.push(p);
  return p.connect();
}
async function loadLegacy(schema) {
  await admin.query(`CREATE SCHEMA ${schema}`);
  await admin.query(fs.readFileSync(new URL('./fixtures/legacy-schema.sql', import.meta.url), 'utf8').replaceAll('__SCHEMA__', schema));
}
// Structure of a schema with the schema name normalised away, for comparison.
async function shape(schema) {
  const norm = s => (s ?? '').replaceAll(`${schema}.`, '');
  const cols = (await admin.query(`SELECT table_name, column_name, data_type, is_nullable, column_default
    FROM information_schema.columns WHERE table_schema = $1 ORDER BY 1, 2`, [schema])).rows
    .map(r => `${r.table_name}.${r.column_name} ${r.data_type} ${r.is_nullable} ${norm(r.column_default)}`);
  const idx = (await admin.query('SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = $1 ORDER BY 1', [schema])).rows
    .map(r => `${r.indexname}: ${norm(r.indexdef).replace(`ON ${schema}.`, 'ON ')}`);
  const cons = (await admin.query(`SELECT conrelid::regclass::text AS t, conname, pg_get_constraintdef(oid) AS def
    FROM pg_constraint WHERE connamespace = to_regnamespace($1) ORDER BY 2`, [schema])).rows
    .map(r => `${norm(r.t)} ${r.conname}: ${norm(r.def)}`);
  return { cols, idx, cons };
}

after(async () => {
  for (const c of pools) await c.end().catch(() => {});
  for (const s of [FRESH, LEGACY, PARTIAL]) await admin.query(`DROP SCHEMA IF EXISTS ${s} CASCADE`);
  await admin.end();
});

test('fresh database: the runner creates the schema, applies 000–005 and verifies it', async () => {
  const db = await client(FRESH);
  try {
    const r = await runMigrations(db, { schema: FRESH, log: quiet });
    assert.deepEqual(r.applied, ALL);
    assert.deepEqual(await verifySchema(db, FRESH), []);
    // usable by the application: a report with every column the app writes, plus a rec
    const { rows: [rep] } = await db.query(`INSERT INTO reports (url, scores, ai_insights, ux_annotations, slug, assessment_status, site_type)
      VALUES ('https://fresh.test', '{}', '{}', '{}', 'slug-1', 'completed', 'blog') RETURNING id`);
    await db.query(`INSERT INTO recommendations (report_id, user_id, fingerprint, title, category, priority, rec_type, guidance_plan)
      VALUES ($1, 'u', 'lh:x', 't', 'performance', 'high', 'finding', '{}')`, [rep.id]);
    await db.query(`INSERT INTO work_items (user_id, rec_fingerprint, scope_key, guide_progress) VALUES ('u', 'lh:x', 'k', '{}')`);
    await db.query(`INSERT INTO ask_usage (user_id, month, ask_count) VALUES ('u', '2026-11-01', 1)`);
  } finally { db.release(); }
});

test('fresh database: a second run applies nothing', async () => {
  const db = await client(FRESH);
  try {
    const r = await runMigrations(db, { schema: FRESH, log: quiet });
    assert.deepEqual([r.applied, r.skipped], [[], ALL]);
  } finally { db.release(); }
});

test('existing production-shaped database: only 000 and 005 run (as no-ops); data intact', async () => {
  await loadLegacy(LEGACY);
  const db = await client(LEGACY);
  try {
    const { rows: [rep] } = await db.query(`INSERT INTO reports (url, scores, ai_insights, slug, is_public)
      VALUES ('https://legacy.test', '{"performance":50}', '{"summaryMeta":{"status":"completed"}}', 'legacy-slug', true) RETURNING id`);
    await db.query(`INSERT INTO recommendations (report_id, user_id, fingerprint, title, category, priority, guidance_plan)
      VALUES ($1, 'u', 'image-optimization', 't', 'performance', 'high', '{"owner":{"planSource":"ai"}}')`, [rep.id]);
    const before = await shape(LEGACY);

    const r = await runMigrations(db, { schema: LEGACY, log: quiet });
    assert.deepEqual(r.applied, ['000_baseline_schema', '005_add_report_insight_columns']);
    assert.deepEqual(await shape(LEGACY), before, 'no structural change on an up-to-date database');
    const row = (await db.query(`SELECT r.url, r.scores, r.ai_insights, r.slug, r.is_public, c.guidance_plan, c.rec_type
      FROM reports r JOIN recommendations c ON c.report_id = r.id`)).rows[0];
    assert.deepEqual(row, { url: 'https://legacy.test', scores: { performance: 50 }, ai_insights: { summaryMeta: { status: 'completed' } },
      slug: 'legacy-slug', is_public: true, guidance_plan: { owner: { planSource: 'ai' } }, rec_type: 'group' });
  } finally { db.release(); }
});

test('existing database without 003/004 applied: the runner adds them; data intact', async () => {
  await loadLegacy(PARTIAL);
  const db = await client(PARTIAL);
  try {
    await db.query(`DROP TABLE site_preferences; ALTER TABLE recommendations DROP COLUMN rec_type;
      DELETE FROM schema_migrations WHERE name IN ('003_add_rec_type_column', '004_create_site_preferences')`);
    const { rows: [rep] } = await db.query(`INSERT INTO reports (url) VALUES ('https://partial.test') RETURNING id`);
    await db.query(`INSERT INTO recommendations (report_id, fingerprint, title, category, priority) VALUES ($1, 'f', 't', 'c', 'low')`, [rep.id]);
    const r = await runMigrations(db, { schema: PARTIAL, log: quiet });
    assert.deepEqual(r.applied, ['000_baseline_schema', '003_add_rec_type_column', '004_create_site_preferences', '005_add_report_insight_columns']);
    assert.equal((await db.query('SELECT rec_type FROM recommendations')).rows[0].rec_type, 'group', 'existing rows backfilled by the default');
  } finally { db.release(); }
});

test('fresh and upgraded databases end with the identical structure', async () => {
  const [fresh, legacy, partial] = await Promise.all([shape(FRESH), shape(LEGACY), shape(PARTIAL)]);
  assert.deepEqual(fresh.cols, legacy.cols);
  assert.deepEqual(fresh.idx, legacy.idx);
  assert.deepEqual(fresh.cons, legacy.cons);
  assert.deepEqual(partial, legacy);
});

test('an incomplete schema fails verification (the runner never reports success on it)', async () => {
  const db = await client(LEGACY);
  try {
    await db.query('ALTER TABLE reports DROP COLUMN ux_annotations');
    assert.deepEqual(await verifySchema(db, LEGACY), ['reports.ux_annotations']);
    await assert.rejects(runMigrations(db, { schema: LEGACY, log: quiet }), /schema incomplete after migrations: reports\.ux_annotations/);
  } finally { db.release(); }
});

test('lock_timeout: a migration blocked by a live lock fails and rolls back instead of waiting', async () => {
  const S = `mig_lock_${TS}`;
  await loadLegacy(S);
  await admin.query(`DELETE FROM ${S}.schema_migrations WHERE name = '004_create_site_preferences'`);
  await admin.query(`DROP TABLE ${S}.site_preferences`);
  const holder = await client(S), db = await client(S);
  try {
    await holder.query('BEGIN'); await holder.query('LOCK TABLE reports IN ACCESS SHARE MODE');  // a long read
    const t0 = Date.now();
    await assert.rejects(runMigrations(db, { schema: S, log: quiet, lockTimeout: '300ms' }), e => e.code === '55P03');
    assert.ok(Date.now() - t0 < 5000, 'gave up quickly');
    assert.equal((await admin.query(`SELECT count(*)::int n FROM ${S}.schema_migrations WHERE name = '000_baseline_schema'`)).rows[0].n, 0, '000 rolled back, not recorded');
    await holder.query('ROLLBACK');
    const r = await runMigrations(db, { schema: S, log: quiet });
    assert.deepEqual(r.applied, ['000_baseline_schema', '004_create_site_preferences', '005_add_report_insight_columns'], 'a rerun completes');
  } finally {
    holder.release(); db.release();
    await admin.query(`DROP SCHEMA IF EXISTS ${S} CASCADE`);
  }
});

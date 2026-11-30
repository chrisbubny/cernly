// KI-30 regression: no public HTTP migration endpoint and no hardcoded route secrets.
//
// 1. The former GET /api/admin/migrate route (hardcoded secret, schema DDL over HTTP)
//    is gone, and nothing in the app links to it.
// 2. Structural guard (source read, ADR-018 label): no API route compares a request
//    secret against a string literal. Secrets come from the environment only.
// 3. The columns that route used to add are now owned by the controlled CLI runner
//    (scripts/migrate.js, imported here — production code, no DB needed).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

function files(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) files(p, out);
    else if (/\.(m?js|jsx|ts|tsx)$/.test(e.name)) out.push(p);
  }
  return out;
}

test('the HTTP migration endpoint is removed', () => {
  assert.equal(fs.existsSync(path.join(ROOT, 'app/api/admin/migrate/route.js')), false);
  assert.equal(fs.existsSync(path.join(ROOT, 'app/api/admin')), false, 'no admin API surface remains');
  const refs = files(path.join(ROOT, 'app')).concat(files(path.join(ROOT, 'lib')))
    .filter(f => fs.readFileSync(f, 'utf8').includes('/api/admin/migrate'));
  assert.deepEqual(refs, [], 'nothing calls the removed endpoint');
});

test('structural guard: no API route compares a secret against a string literal', () => {
  const offenders = [];
  for (const f of files(path.join(ROOT, 'app/api'))) {
    const src = fs.readFileSync(f, 'utf8');
    // `secret`/`token`/`key` variable compared (===/!==) with a quoted literal of 8+ chars
    const re = /\b\w*(secret|token|key)\w*\s*[!=]==?\s*(['"`])[^'"`\s]{8,}\2|(['"`])[^'"`\s]{8,}\3\s*[!=]==?\s*\w*(secret|token|key)\b/gi;
    if (re.test(src)) offenders.push(path.relative(ROOT, f));
  }
  assert.deepEqual(offenders, [], 'route secrets must come from process.env, never a literal');
});

test('migration 005 owns the columns the removed endpoint used to add', async () => {
  const { migrations } = await import('../scripts/migrate.js');   // no side effects on import
  const names = migrations.map(m => m.name);
  assert.equal(new Set(names).size, names.length, 'migration names are unique');
  assert.deepEqual(names.slice(0, 4), ['001_add_site_type_ux_columns', '002_create_ask_usage',
    '003_add_rec_type_column', '004_create_site_preferences'], 'existing migrations unchanged and in order');
  const m = migrations.find(x => x.name === '005_add_report_insight_columns');
  assert.ok(m, 'migration 005 exists');
  const sql = m.sql.replace(/--.*$/gm, '');
  for (const col of ['ai_insights', 'ux_annotations']) {
    assert.match(sql, new RegExp(`ADD COLUMN IF NOT EXISTS ${col}\\s+JSONB`), `${col} added idempotently`);
  }
  assert.doesNotMatch(sql, /\b(DROP|DELETE|TRUNCATE|UPDATE|RENAME)\b/i, 'additive only');
  // The other three columns the endpoint added are already owned by migration 001.
  const m1 = migrations[0].sql;
  for (const col of ['site_type', 'ux_score', 'ux_insights']) assert.match(m1, new RegExp(`ADD COLUMN IF NOT EXISTS ${col}\\b`));
});

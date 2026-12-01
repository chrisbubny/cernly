#!/usr/bin/env node
// Migration runner — run with: DATABASE_URL=... node scripts/migrate.js  (npm run migrate)
// Or: npx dotenv -e .env.local -- node scripts/migrate.js
//
// This CLI is the only controlled path for schema changes. There is no HTTP
// migration endpoint (the former GET /api/admin/migrate was removed — KI-30).
// Importing this module has no side effects; the runner starts only when the
// file is executed directly.

import { Pool } from 'pg';
import { pathToFileURL } from 'node:url';

export const migrations = [
  {
    name: '000_baseline_schema',
    sql: `
      -- Baseline: every table, column and index that used to come from outside this
      -- runner — db/schema.sql, the former GET /api/init-db endpoint (removed, KI-34)
      -- and the runtime ensure*() functions in lib/store.js (which still run, and stay
      -- idempotent). With this, the runner alone initialises a completely fresh
      -- database. Every statement is IF NOT EXISTS, so on an existing database it is a
      -- no-op. Columns owned by later migrations (001, 003, 005) are left to them.

      -- reports (db/schema.sql, init-db)
      CREATE TABLE IF NOT EXISTS reports (
        id           SERIAL PRIMARY KEY,
        url          TEXT NOT NULL,
        scores       JSONB,
        issues       JSONB,
        ai_summary   TEXT,
        lh_data      JSONB,
        seo_data     JSONB,
        ssl_data     JSONB,
        a11y_data    JSONB,
        paid         BOOLEAN NOT NULL DEFAULT false,
        user_id      TEXT,
        created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        expires_at   TIMESTAMPTZ
      );
      CREATE INDEX IF NOT EXISTS idx_reports_user    ON reports(user_id) WHERE user_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_reports_created ON reports(created_at);
      -- ensureSlugColumn, ensurePublicColumn, ensureAssessmentColumns
      ALTER TABLE reports ADD COLUMN IF NOT EXISTS slug TEXT;
      CREATE UNIQUE INDEX IF NOT EXISTS reports_slug_idx ON reports (slug) WHERE slug IS NOT NULL;
      ALTER TABLE reports ADD COLUMN IF NOT EXISTS is_public BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE reports ADD COLUMN IF NOT EXISTS assessment        JSONB;
      ALTER TABLE reports ADD COLUMN IF NOT EXISTS assessment_status TEXT;

      -- subscriptions (db/schema.sql, init-db)
      CREATE TABLE IF NOT EXISTS subscriptions (
        id                   SERIAL PRIMARY KEY,
        user_id              TEXT NOT NULL,
        stripe_customer_id   TEXT,
        stripe_sub_id        TEXT UNIQUE,
        status               TEXT NOT NULL DEFAULT 'active',
        plan                 TEXT NOT NULL DEFAULT 'pro',
        current_period_end   TIMESTAMPTZ,
        cancel_at_period_end BOOLEAN NOT NULL DEFAULT false,
        created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_subs_user   ON subscriptions(user_id);
      CREATE INDEX IF NOT EXISTS idx_subs_stripe ON subscriptions(stripe_sub_id) WHERE stripe_sub_id IS NOT NULL;

      -- recommendations (ensureRecommendationsTable, ensureGuidanceColumns)
      CREATE TABLE IF NOT EXISTS recommendations (
        id                   SERIAL PRIMARY KEY,
        report_id            INTEGER REFERENCES reports(id) ON DELETE CASCADE,
        user_id              TEXT,
        fingerprint          TEXT NOT NULL,
        title                TEXT NOT NULL,
        explanation          TEXT,
        why_it_matters       TEXT,
        category             TEXT NOT NULL,
        priority             TEXT NOT NULL CHECK (priority IN ('critical','high','medium','low')),
        finding_fingerprints JSONB,
        supporting_findings  JSONB,
        evidence             JSONB,
        actions              JSONB,
        effort               TEXT CHECK (effort IN ('low','medium','high') OR effort IS NULL),
        confidence           TEXT CHECK (confidence IN ('high','medium','low') OR confidence IS NULL),
        verification_approach TEXT,
        status               TEXT NOT NULL DEFAULT 'open'
                             CHECK (status IN ('open','in_progress','dismissed','verified')),
        ai_enriched          BOOLEAN NOT NULL DEFAULT FALSE,
        created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS recommendations_report_id_idx ON recommendations (report_id);
      CREATE INDEX IF NOT EXISTS recommendations_user_id_idx   ON recommendations (user_id)
        WHERE user_id IS NOT NULL;
      ALTER TABLE recommendations ADD COLUMN IF NOT EXISTS supporting_findings JSONB;
      ALTER TABLE recommendations ADD COLUMN IF NOT EXISTS group_key TEXT;
      ALTER TABLE recommendations ADD COLUMN IF NOT EXISTS guidance_plan JSONB DEFAULT NULL;

      -- work_items (init-db, ensureWorkItemsTable, ensureGuidanceColumns)
      CREATE TABLE IF NOT EXISTS work_items (
        id                SERIAL       PRIMARY KEY,
        user_id           TEXT         NOT NULL,
        rec_fingerprint   TEXT         NOT NULL,
        scope_key         TEXT         NOT NULL,
        user_status       TEXT         NOT NULL DEFAULT 'open'
                          CHECK (user_status IN ('open','in_progress','verify','dismissed')),
        verified_status   TEXT         CHECK (verified_status IN
                            ('still_detected','likely_resolved','partially_resolved','unable_to_verify')),
        verified_report_id INTEGER     REFERENCES reports(id) ON DELETE SET NULL,
        verified_at       TIMESTAMPTZ,
        created_at        TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
        updated_at        TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
        UNIQUE (user_id, rec_fingerprint, scope_key)
      );
      CREATE INDEX IF NOT EXISTS work_items_user_idx  ON work_items (user_id);
      CREATE INDEX IF NOT EXISTS work_items_scope_idx ON work_items (user_id, scope_key);
      ALTER TABLE work_items ADD COLUMN IF NOT EXISTS guide_progress JSONB DEFAULT NULL;
    `,
  },
  {
    name: '001_add_site_type_ux_columns',
    sql: `
      -- Add dedicated columns for site_type and ux_insights
      ALTER TABLE reports
        ADD COLUMN IF NOT EXISTS site_type  TEXT,
        ADD COLUMN IF NOT EXISTS ux_score   INTEGER,
        ADD COLUMN IF NOT EXISTS ux_insights JSONB;

      -- Back-fill from the JSONB hack (_siteType / _uxInsights folded into scores)
      UPDATE reports
      SET
        site_type   = scores->>'_siteType',
        ux_insights = scores->'_uxInsights'
      WHERE scores ? '_siteType' OR scores ? '_uxInsights';

      -- Strip the temp keys from scores so scores stays clean
      UPDATE reports
      SET scores = scores - '_siteType' - '_uxInsights'
      WHERE scores ? '_siteType' OR scores ? '_uxInsights';
    `,
  },
  {
    name: '002_create_ask_usage',
    sql: `
      -- Ask Cernly per-user monthly quota tracking.
      -- month stores the first day of the UTC month (truncated with date_trunc).
      -- ask_count is incremented atomically via INSERT … ON CONFLICT DO UPDATE.
      CREATE TABLE IF NOT EXISTS ask_usage (
        user_id    TEXT  NOT NULL,
        month      DATE  NOT NULL,
        ask_count  INT   NOT NULL DEFAULT 0,
        PRIMARY KEY (user_id, month)
      );

      -- Index supporting the monthly count lookup by user_id + month.
      -- The primary key already covers (user_id, month) exactly, so a separate
      -- index is redundant on the PK columns; this is here for documentation
      -- purposes and future partial-index use.
      -- The unique constraint is the PK itself.
    `,
  },
  {
    name: '003_add_rec_type_column',
    sql: `
      -- Distinguish group-level recommendations (one rec covering multiple related
      -- findings) from finding-level recommendations (one rec per unmatched finding).
      --
      -- 'group'   — existing behavior: fingerprint = RECOMMENDATION_GROUP key
      --             (e.g. 'js-overhead'), may cover multiple findings.
      -- 'finding' — new: fingerprint = canonicalFingerprintId of the finding
      --             (e.g. 'lh:critical-request-chains'), covers exactly one audit.
      --
      -- All existing rows are 'group' (correct; default handles backfill).
      ALTER TABLE recommendations
        ADD COLUMN IF NOT EXISTS rec_type TEXT NOT NULL DEFAULT 'group'
          CHECK (rec_type IN ('group', 'finding'));
    `,
  },
  {
    name: '004_create_site_preferences',
    sql: `
      -- Stores user-identified platform overrides at the site (domain) level.
      -- Used when automatic scan detection returns null and the user confirms
      -- their platform manually. Scoped to (user_id, domain) so a user's
      -- preference for one domain doesn't bleed into another.
      --
      -- domain is the hostname only (e.g. 'example.com'), no scheme or path.
      -- platform_name is a string from the KNOWN_PLATFORMS list in lib/platform.js.
      -- platform_category is 'cms' | 'framework' | 'page-builder' | 'unknown'.
      -- confirmed_at is updated on every write.
      CREATE TABLE IF NOT EXISTS site_preferences (
        user_id          TEXT        NOT NULL,
        domain           TEXT        NOT NULL,
        platform_name    TEXT        NOT NULL,
        platform_category TEXT       NOT NULL DEFAULT 'unknown',
        confirmed_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (user_id, domain)
      );

      -- Index for domain-only lookups (admin queries).
      CREATE INDEX IF NOT EXISTS site_preferences_domain_idx ON site_preferences (domain);
    `,
  },
  {
    name: '005_add_report_insight_columns',
    sql: `
      -- Columns written by saveReport (ai_insights) and the Vision route
      -- (ux_annotations, via lib/store.js). They were previously added only by the
      -- public GET /api/admin/migrate endpoint (removed, KI-30), so neither
      -- db/schema.sql, the ensure*() functions nor this runner created them.
      -- Additive and idempotent: a no-op on databases where they already exist.
      ALTER TABLE reports
        ADD COLUMN IF NOT EXISTS ai_insights    JSONB,
        ADD COLUMN IF NOT EXISTS ux_annotations JSONB;
    `,
  },
];

// Every table/column the application reads or writes (lib/store.js). Checked after
// the migrations so a run never reports success on an incomplete schema.
export const REQUIRED_SCHEMA = {
  reports: ['id', 'url', 'scores', 'issues', 'ai_summary', 'lh_data', 'seo_data', 'ssl_data', 'a11y_data',
    'paid', 'user_id', 'created_at', 'expires_at', 'slug', 'is_public', 'assessment', 'assessment_status',
    'site_type', 'ux_score', 'ux_insights', 'ai_insights', 'ux_annotations'],
  subscriptions: ['id', 'user_id', 'stripe_customer_id', 'stripe_sub_id', 'status', 'plan',
    'current_period_end', 'cancel_at_period_end', 'created_at', 'updated_at'],
  recommendations: ['id', 'report_id', 'user_id', 'fingerprint', 'title', 'explanation', 'why_it_matters',
    'category', 'priority', 'finding_fingerprints', 'supporting_findings', 'evidence', 'actions', 'effort',
    'confidence', 'verification_approach', 'status', 'ai_enriched', 'created_at', 'group_key',
    'guidance_plan', 'rec_type'],
  work_items: ['id', 'user_id', 'rec_fingerprint', 'scope_key', 'user_status', 'verified_status',
    'verified_report_id', 'verified_at', 'created_at', 'updated_at', 'guide_progress'],
  ask_usage: ['user_id', 'month', 'ask_count'],
  site_preferences: ['user_id', 'domain', 'platform_name', 'platform_category', 'confirmed_at'],
};

/** Missing "table.column" entries in `schema` (empty array = complete). */
export async function verifySchema(db, schema = 'app') {
  const { rows } = await db.query(
    'SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = $1', [schema]);
  const have = new Set(rows.map(r => `${r.table_name}.${r.column_name}`));
  return Object.entries(REQUIRED_SCHEMA).flatMap(([t, cols]) => cols.map(c => `${t}.${c}`).filter(k => !have.has(k)));
}

/**
 * Apply pending migrations on a connected client whose search_path is `schema`.
 * Sets lock_timeout (default 5s) for the session.
 * Creates the schema when it does not exist (fresh database), records each
 * migration in schema_migrations, and verifies the final schema. Throws on any
 * failure; each migration runs in its own transaction.
 * @returns {{ applied: string[], skipped: string[] }}
 */
export async function runMigrations(db, { schema = 'app', log = console.log, lockTimeout = '5s' } = {}) {
  // ALTER TABLE … IF NOT EXISTS takes an ACCESS EXCLUSIVE lock even when it changes
  // nothing. On a live database, give up (and roll back that migration) rather than
  // queue behind long queries and block application traffic; rerun later.
  await db.query(`SET lock_timeout = '${/^\d+(ms|s)$/.test(lockTimeout) ? lockTimeout : '5s'}'`);
  const exists = (await db.query('SELECT to_regnamespace($1) IS NOT NULL AS ok', [schema])).rows[0].ok;
  if (!exists) {
    // Checked first: CREATE SCHEMA IF NOT EXISTS needs CREATE on the database even
    // when the schema exists, which an existing deployment's role may lack.
    await db.query(`CREATE SCHEMA ${db.escapeIdentifier ? db.escapeIdentifier(schema) : '"' + schema.replace(/"/g, '""') + '"'}`);
    log(`🆕  created schema ${schema}`);
  }
  await db.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name TEXT PRIMARY KEY,
      run_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);
  const applied = [], skipped = [];
  for (const m of migrations) {
    const existing = await db.query('SELECT 1 FROM schema_migrations WHERE name = $1', [m.name]);
    if (existing.rows.length > 0) {
      log(`⏭  ${m.name} — already applied`);
      skipped.push(m.name);
      continue;
    }
    log(`⚙️  Running ${m.name}…`);
    await db.query('BEGIN');
    try {
      await db.query(m.sql);
      await db.query('INSERT INTO schema_migrations (name) VALUES ($1)', [m.name]);
      await db.query('COMMIT');
      log(`✅  ${m.name} — done`);
      applied.push(m.name);
    } catch (err) {
      await db.query('ROLLBACK');
      throw Object.assign(new Error(`${m.name} failed: ${err.message}`), { code: err.code });
    }
  }
  const missing = await verifySchema(db, schema);
  if (missing.length) throw new Error(`schema incomplete after migrations: ${missing.join(', ')}`);
  log('\nAll migrations applied; schema verified.');
  return { applied, skipped };
}

async function main() {
  const dbUrl = (process.env.DATABASE_URL || '')
    .replace(/[?&]sslmode=[^&]*/g, '').replace(/\?$/, '')
    .replace(/\/[^/?]+$/, '/defaultdb');

  if (!dbUrl || dbUrl.includes('password@host')) {
    console.error('❌  Set DATABASE_URL before running this script.');
    process.exit(1);
  }

  const pool = new Pool({ connectionString: dbUrl, ssl: { rejectUnauthorized: false }, options: '--search_path=app' });
  const db = await pool.connect();
  try {
    await runMigrations(db);
  } catch (err) {
    // The runner is operator-facing; DB error text is shown, never logged by the app.
    console.error(`❌  ${err.message}`);
    process.exitCode = 1;
  } finally {
    db.release();
    await pool.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(err => { console.error(err); process.exit(1); });
}

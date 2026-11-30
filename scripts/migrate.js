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

async function run() {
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
    // Create migrations table if it doesn't exist
    await db.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        name TEXT PRIMARY KEY,
        run_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);

    for (const m of migrations) {
      const existing = await db.query('SELECT 1 FROM schema_migrations WHERE name = $1', [m.name]);
      if (existing.rows.length > 0) {
        console.log(`⏭  ${m.name} — already applied`);
        continue;
      }

      console.log(`⚙️  Running ${m.name}…`);
      await db.query('BEGIN');
      try {
        await db.query(m.sql);
        await db.query('INSERT INTO schema_migrations (name) VALUES ($1)', [m.name]);
        await db.query('COMMIT');
        console.log(`✅  ${m.name} — done`);
      } catch (err) {
        await db.query('ROLLBACK');
        console.error(`❌  ${m.name} failed:`, err.message);
        process.exit(1);
      }
    }
    console.log('\nAll migrations applied.');
  } finally {
    db.release();
    await pool.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run().catch(err => { console.error(err); process.exit(1); });
}

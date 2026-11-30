# Runbook: production schema migrations and the KI-30/KI-34 security release

Schema changes reach production only through the CLI runner (`npm run migrate`,
`scripts/migrate.js`). There is no HTTP endpoint for schema changes: the former
`/api/admin/migrate` (KI-30) and `/api/init-db` (KI-34) routes were removed.

## What the runner does

- Creates the `app` schema if it does not exist (checked first, so an existing
  deployment's role does not need `CREATE` on the database).
- Applies pending migrations in order, each in its own transaction, and records
  them in `app.schema_migrations`. `000_baseline_schema` creates everything that
  used to come from `db/schema.sql`, `/api/init-db` and the runtime `ensure*()`
  functions, so the runner alone initialises a fresh database.
- Sets `lock_timeout = 5s`. Even a no-op `ALTER TABLE … ADD COLUMN IF NOT EXISTS`
  takes a brief ACCESS EXCLUSIVE lock. If a live query holds a conflicting lock,
  that migration fails and rolls back rather than blocking traffic; rerun it.
- Verifies afterwards that every table/column the app uses exists
  (`REQUIRED_SCHEMA`). It exits non-zero and never prints success otherwise.

Verified on local PostgreSQL 16 by `__tests__/migrate-db.mjs`: fresh database,
production-shaped database, database missing 003/004, identical final structure in
all three, rerun is a no-op, lock timeout rolls back.

## Order for the security release (#11)

**Migrate first, then deploy.** Reasoning from schema compatibility:

| | Old code (current production) | New code (#11) |
|---|---|---|
| Schema before migrate | runs today | needs nothing new — compatible |
| Schema after migrate | compatible (additive, IF NOT EXISTS; on production 000/005 are no-ops) | compatible |

Both orders are compatible, so the order is chosen for safety. Migrating first
confirms, before any code changes, that production's schema is complete for the
release (the runner's verification step). If it is not, nothing has been deployed
yet and the old build keeps running. A code rollback then never needs a schema
rollback. Deploying first would gain nothing: no new code depends on 000 or 005.

General rule for later releases: additive, backward-compatible migrations run
**before** the deploy that needs them. A migration that old code cannot tolerate
(drop, rename, new NOT NULL without default) needs an expand → deploy → contract
sequence across two releases, and a decision record.

## Steps (no credentials are printed or stored)

Run from a checkout of the release branch, in a shell that will not keep history
of the secret:

```bash
# 1. Load the connection string without echoing it or writing it to history.
#    Copy DATABASE_URL from DO App Platform → Settings → Environment Variables.
read -rs DATABASE_URL && export DATABASE_URL
# The runner targets database "defaultdb", schema "app" (same as lib/store.js).

# 2. Read-only pre-check: what is recorded, and are the columns 005 owns there?
psql "$DATABASE_URL" -Atc "SELECT name FROM app.schema_migrations ORDER BY name"
psql "$DATABASE_URL" -Atc "SELECT table_name||'.'||column_name FROM information_schema.columns
  WHERE table_schema='app' AND (table_name,column_name) IN
  (('reports','ai_insights'),('reports','ux_annotations'),('recommendations','rec_type'))
  UNION ALL SELECT 'site_preferences:'||(to_regclass('app.site_preferences') IS NOT NULL)"

# 3. Apply. Expected: 000 (and 005) "done", others "already applied" — plus 003/004
#    if step 2 showed them missing — then "All migrations applied; schema verified."
#    On a lock-timeout error, wait and rerun; nothing half-applied is recorded.
npm run migrate

# 4. Confirm what was recorded.
psql "$DATABASE_URL" -Atc "SELECT name, run_at FROM app.schema_migrations ORDER BY name"
unset DATABASE_URL
```

5. Deploy the release build (DigitalOcean deploys from `main` — **unverified**,
   confirm in DO → Activity), and wait for the deployment to become active.
6. Probe the removed endpoints. These requests carry no secret and run no SQL:
   ```bash
   for p in /api/admin/migrate /api/init-db; do
     printf '%s ' "$p"; curl -s -o /dev/null -w '%{http_code}\n' "https://cernly.ai$p"; done
   ```
   Expected: `404` for both. A `401` means the old build is still serving.
7. Smoke-check: sign in, open an existing report, open Guided Fix, ask one Ask
   Cernly question, run one scan. Check DO Runtime Logs for errors.
8. Outside the repository:
   - Treat the hardcoded KI-30 value as compromised. If `CRON_SECRET` ever held the
     same value, or the value is used anywhere else, rotate it.
   - Delete the `INIT_DB_SECRET` environment variable (no longer read), and rotate
     it wherever else it is used.
   - Review access logs since 2026-10-26 for requests to `/api/admin/migrate` and
     `/api/init-db` (any status).

## Fresh environment (staging, disaster recovery)

`npm run migrate` against an empty database is the whole initialisation. No HTTP
call and no first app request are needed.

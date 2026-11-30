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

## Security release #11 — production runbook

Every phase ends at a **gate**: the owner confirms before the next phase starts. No
credential is printed, pasted into a ticket or committed. Nothing in this runbook
touches the stabilization stack (#12, #6–#10).

### Phase 0 — Preconditions (owner, read-only)

- [ ] DO App Platform → app → Settings: note the **deploy source and trigger** (branch,
      auto-deploy on push: yes/no). This decides whether step 3 deploys by itself.
- [ ] DO → Databases → the cluster: confirm a **recent backup / point-in-time recovery**
      window exists. Nothing here should need it; check before any production DDL.
- [ ] DO → app → Settings → Environment: note **whether** `CRON_SECRET` and
      `INIT_DB_SECRET` are set (do not reveal values). Both are unused after #11.
- [ ] A local checkout of `security/remove-admin-migrate` at `509a5cc` or later, then
      `npm ci`.
- [ ] A low-traffic window. The runner holds brief locks and gives up after 5 s.

**Gate 0:** the owner confirms the preconditions.

### Phase 1 — Read-only pre-check

```bash
# Load the connection string without echoing it or writing it to shell history.
# Copy DATABASE_URL from DO App Platform → Settings → Environment Variables.
read -rs DATABASE_URL && export DATABASE_URL
# The runner, like lib/store.js, targets database "defaultdb", schema "app". If the URL
# names another database (for example a connection pool), point psql at defaultdb.

psql "$DATABASE_URL" -Atc "SELECT name FROM app.schema_migrations ORDER BY name"
psql "$DATABASE_URL" -Atc "SELECT table_name||'.'||column_name FROM information_schema.columns
  WHERE table_schema='app' AND (table_name,column_name) IN
  (('reports','ai_insights'),('reports','ux_annotations'),('recommendations','rec_type'))
  UNION ALL SELECT 'site_preferences:'||(to_regclass('app.site_preferences') IS NOT NULL)"
```

Expected: 001–004 listed (003/004 may be missing; the runner adds them), the three columns
present and `site_preferences:true`. Anything else: stop and share the output (it contains
no credentials).

**Gate 1:** the owner reviews the pre-check output.

### Phase 2 — Migrate (before any code changes)

```bash
npm run migrate
```

Expected: `000_baseline_schema` and `005_add_report_insight_columns` "done" (plus 003/004
if Phase 1 showed them missing), the others "already applied", then
`All migrations applied; schema verified.` On a lock-timeout error: wait, then rerun. Each
migration is its own transaction, so nothing half-applied is recorded.

```bash
psql "$DATABASE_URL" -Atc "SELECT name, run_at FROM app.schema_migrations ORDER BY name"
unset DATABASE_URL
```

The running (old) build is unaffected: these migrations change nothing on a database that
already has the columns. **Gate 2:** the owner confirms six rows (000–005).

### Phase 3 — Merge #11

1. Mark #11 **Ready for review**, then merge it with **Create a merge commit**. Squash or
   rebase would rewrite commits the stabilization branches already contain.
2. Do not merge anything else in this window.

**Gate 3:** merge done. If auto-deploy is on, Phase 4 starts by itself.

### Phase 4 — Deploy

- DO → app → Activity: a deployment for the #11 merge commit builds and becomes **Active**.
  If auto-deploy is off, deploy that commit manually.
- Build log: `npm run build` succeeds with no `api/admin` and no `api/init-db` routes.

**Gate 4:** the deployment is active.

### Phase 5 — Verify in production

```bash
for p in /api/admin/migrate /api/init-db; do
  printf '%s ' "$p"; curl -s -o /dev/null -w '%{http_code}\n' "https://cernly.ai$p"; done
```

- [ ] Both return `404`. (`401` means the old build is still serving.) These requests
      carry no secret and run no SQL.
- [ ] Sign in, open an existing report: scores, findings and Action Plan render.
- [ ] Open Guided Fix on one recommendation and ask one Ask Cernly question.
- [ ] Run one new scan to completion. This writes `ai_insights` and `ux_annotations`.
- [ ] DO Runtime Logs: no new errors around the deploy.

**Gate 5:** the owner marks the security release **verified in production**.

### Phase 6 — Credential hygiene (owner, outside the repository)

- [ ] Treat the KI-30 value as compromised: it stays in public git history. Rotate
      `CRON_SECRET` if it ever held that value, and anything else that reused it.
- [ ] Delete `INIT_DB_SECRET` (no longer read) and rotate it wherever it was reused.
- [ ] Review access logs since 2026-10-26 for `/api/admin/migrate` and `/api/init-db`
      (any status, any caller).

### Rollback

- **Code:** redeploy the previous deployment from DO → Activity, or revert the #11 merge
  commit. The schema needs no rollback: old code is compatible with it.
- **Schema:** nothing to undo. Every statement was `IF NOT EXISTS` and is recorded only
  when its transaction committed. Never drop the 000/005 rows or columns: the app writes
  `ai_insights` and `ux_annotations`.
- If the probes return `401` after a rollback, the old endpoints are live again. Redeploy
  #11 as soon as possible, and keep the Phase 6 rotations in place regardless.

## Fresh environment (staging, disaster recovery)

`npm run migrate` against an empty database is the whole initialisation. No HTTP
call and no first app request are needed.

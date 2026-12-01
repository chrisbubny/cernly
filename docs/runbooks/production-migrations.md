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
- [ ] DO → Databases → the cluster → Connection details: identify the **direct** connection
      (DO default port 25060), not a **connection pool** (PgBouncer, default port 25061).
      Migrations need the direct connection: the runner sets a session `lock_timeout`, runs
      explicit transactions with multi-statement DDL, and targets database `defaultdb` —
      none of which is safe through transaction pooling or a pool-named database. If the
      app's `DATABASE_URL` is a pool URL, use the direct connection string with the same
      user for Phases 1–2. Never paste it anywhere but the `read -rs` prompt below.
- [ ] DO → app → Activity: note the ID/commit of the **currently active deployment**. It
      is the vulnerable build and is **not** a rollback target (see Rollback).

**Gate 0:** the owner confirms the preconditions.

### Phase 1 — Read-only pre-check

Everything here runs in a session forced read-only (`default_transaction_read_only=on`) and
prints no credential.

```bash
# 1. Load the direct connection string (Phase 0) without echoing it or storing it in history,
#    and export it so child processes (psql, node, npm run migrate) inherit it.
read -rs DATABASE_URL && export DATABASE_URL; echo

# 2. Confirm it reached a child process — prints only present/MISSING, never the value.
node -e 'console.log(process.env.DATABASE_URL ? "DATABASE_URL: present" : "DATABASE_URL: MISSING")'

# 3. Show only the non-secret parts (no user, no password).
node -e 'const u=new URL(process.env.DATABASE_URL); console.log({host:u.hostname, port:u.port, database:u.pathname.slice(1), sslmode:u.searchParams.get("sslmode")})'
#    Expected: the cluster host, port 25060 (direct), database defaultdb, sslmode require.
#    The runner always targets defaultdb/app (as lib/store.js does).

# 4. Read-only session for every query below.
export PGOPTIONS='-c default_transaction_read_only=on'

# 5. Connection is appropriate for DDL: primary (not a replica), right database, and the
#    connecting role may ALTER every app table (owner or member of the owner role).
psql "$DATABASE_URL" -Atc "SELECT current_database(), pg_is_in_recovery(), current_setting('server_version_num')"
psql "$DATABASE_URL" -Atc "SELECT tablename, pg_has_role(current_user, tableowner, 'MEMBER') AS can_alter
  FROM pg_tables WHERE schemaname='app' ORDER BY 1"
psql "$DATABASE_URL" -Atc "SELECT has_schema_privilege('app','CREATE') AS can_create_in_app"

# 6. What is recorded, and the columns 003/004/005 own.
psql "$DATABASE_URL" -Atc "SELECT name FROM app.schema_migrations ORDER BY name"
psql "$DATABASE_URL" -Atc "SELECT table_name||'.'||column_name FROM information_schema.columns
  WHERE table_schema='app' AND (table_name,column_name) IN
  (('reports','ai_insights'),('reports','ux_annotations'),('recommendations','rec_type'))
  UNION ALL SELECT 'site_preferences:'||(to_regclass('app.site_preferences') IS NOT NULL)"

# 7. Full structure, for comparison with the locally tested schema
#    (__tests__/fixtures/legacy-schema.sql). Schema metadata only — no data.
psql "$DATABASE_URL" -At > prod-schema.txt <<'SQL'
SELECT 'col '||table_name||'.'||column_name||' '||data_type||' '||is_nullable||' '||coalesce(column_default,'')
  FROM information_schema.columns WHERE table_schema='app' ORDER BY 1;
SELECT 'idx '||indexname||': '||replace(indexdef,'app.','') FROM pg_indexes WHERE schemaname='app' ORDER BY 1;
SELECT 'con '||conrelid::regclass::text||' '||conname||': '||pg_get_constraintdef(oid)
  FROM pg_constraint WHERE connamespace='app'::regnamespace ORDER BY 1;
SQL
wc -l prod-schema.txt
unset PGOPTIONS
```

Expected:
- Step 5: `defaultdb|f|16…` (or the cluster's major version), `can_alter = t` for every app
  table, `can_create_in_app = t`.
- Step 6: 001–004 listed (003/004 may be missing; the runner adds them), the three columns
  present, `site_preferences:true`.
- Step 7: `prod-schema.txt` is shared for review and compared with the locally tested
  structure. **Production is not assumed to match until this comparison is done.** Any
  difference is assessed before Phase 2: additive extras are harmless; a missing or
  differently typed column the app uses stops the release.

Any unexpected result: stop and share the output. It contains no credentials. Keep
`DATABASE_URL` exported for Phase 2, in the same shell.

**Gate 1:** the owner reviews the pre-check output and the schema comparison.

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
- Record that deployment's ID and commit: it is the **rollback floor** (see Rollback).
- Build log: `npm run build` succeeds with no `api/admin` and no `api/init-db` routes.

**Gate 4:** the deployment is active and the rollback floor is recorded.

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
- [ ] Re-run Phase 1 step 6 (read-only) and confirm six rows (000–005).

**Gate 5:** the owner marks the security release **verified in production**.

### Phase 6 — Credential hygiene (owner, outside the repository)

- [ ] Treat the KI-30 value as compromised: it stays in public git history. Rotate
      `CRON_SECRET` if it ever held that value, and anything else that reused it.
- [ ] Delete `INIT_DB_SECRET` (no longer read) and rotate it wherever it was reused.
- [ ] Review access logs since 2026-10-26 for `/api/admin/migrate` and `/api/init-db`
      (any status, any caller).

### Rollback — security-preserving

**The previous build is not a rollback target.** The only runtime difference between #11
and the build before it is the deletion of the two routes (verified:
`git diff main..security/remove-admin-migrate -- app lib middleware.js instrumentation.js
next.config.mjs package.json package-lock.json` shows exactly those two deleted files; the
runner, tests and docs are not part of the running app). Redeploying the previous
deployment, using DO's rollback to it, or reverting the #11 merge commit would change
nothing except restoring the exposed endpoints. None of these is a routine rollback, and
none is done without an explicit owner decision recorded as a security exception.

**Rollback floor:** the #11 deployment noted at Gate 4. Every later rollback — including for
the stabilization stack — targets that deployment or a later one, never an earlier one.

| What fails | Response (endpoints stay removed) |
|---|---|
| Phase 1 pre-check shows something unexpected | Stop. Nothing has changed. Review the output first. |
| Phase 2 lock timeout | Wait, then rerun `npm run migrate`. Nothing half-applied is recorded. |
| Phase 2 "schema incomplete" or another migration error | Stop; share the message. Nothing is deployed yet. The schema is not a prerequisite of #11's code, so the owner decides whether the security deploy proceeds while the schema issue is handled. |
| Phase 4 build fails | DO keeps the previous (vulnerable, pre-release) deployment serving. **Fix forward**: read the build log, correct, redeploy the #11 commit. Do not "roll back". |
| #11 deployed, the app misbehaves | #11 removes two routes only, so the cause is the build or environment, not #11's code. Redeploy the same #11 commit (fresh build) or fix forward on top of it. |
| Stabilization release misbehaves (later) | Redeploy the verified #11 deployment (the floor), or revert the specific stack merge commit(s) with `git revert -m 1 <merge>`. Each stack PR is merged after #11, so its revert does not touch the route deletions. |

**After any redeploy, rollback or revert**, run the Phase 5 probes. Both endpoints must
return `404`. A `401` means a vulnerable build is serving: treat it as an incident and
redeploy the #11 deployment (or later) immediately.

**No environment-only mitigation exists.** `/api/admin/migrate` accepted the committed
value regardless of `CRON_SECRET`, so changing environment variables cannot close it on a
pre-#11 build. That is why the floor matters.

**Schema:** nothing to undo. Every statement was `IF NOT EXISTS` and is recorded only when
its transaction committed. Never drop the 000/005 rows or columns: the app writes
`ai_insights` and `ux_annotations`. Earlier builds are compatible with the migrated schema.

## Fresh environment (staging, disaster recovery)

`npm run migrate` against an empty database is the whole initialisation. No HTTP
call and no first app request are needed.

# Testing

Read this before adding or changing tests, and before claiming any test, build or feature
is broken or fixed. The decision behind it is ADR-018.

## Run

| Command | What it does |
|---|---|
| `npm test` | Every test file under `__tests__/` and `lib/__tests__/`, with the fixed environment below, compared test-by-test with `__tests__/known-failures.json` |
| `npm test -- guidance ask` | Only files whose path contains a filter |
| `npm test -- --json` | Machine-readable results |
| `npm test -- --with-db` | Also runs the real-PostgreSQL files `ask-quota-integration.mjs`, `guidance-cache-db.mjs`, `ask-allowance-db.mjs`, `guide-progress-db.mjs` and `migrate-db.mjs` (`NEEDS_DB` in `scripts/run-tests.mjs`). Local databases only — each refuses a non-localhost host; **never** point it at production. Local setup: [Local PostgreSQL](#local-postgresql). **Release requirement** — see [Database-backed tests](#database-backed-tests-release-requirement) |
| `npm run test:browser` | **Required.** Playwright suite in `__tests__/browser/` against the bundled production `ReportClient`. Fails if the browser is unavailable, if any test fails, or if any test is skipped (each skipped test is listed by name). See [Browser tests](#browser-tests) |
| `npm run test:browser -- guided-fix` | Only matching spec files/titles. `-- --allow-skipped` reports skips without failing (local iteration only) |
| `npm run test:all` | `npm test && npm run test:browser` — the full required run before completion |
| `npm run test:pdf` / `test:phase1` / `test:phase2` | Older focused suites, still valid; `npm test` includes all their files |
| `npm run test:guidance-live` | **Live** guidance check with a real `ANTHROPIC_API_KEY` (not CI, small cost). Prints only outcome, reason code, model, tokens and duration |
| `node --import ./lib/__tests__/alias-loader.mjs scripts/finding-coverage.mjs [--md]` | Read-only report of how every finding ID is grouped, templated and routed today |

**Harness environment** (forced by `scripts/run-tests.mjs`):
- `ANTHROPIC_API_KEY=sk-test-fake`
- `NODE_ENV=test`
- These are removed: `DATABASE_URL` (unless `--with-db`), `PAGESPEED_API_KEY`,
  `BRIGHTDATA_API_KEY`, `STRIPE_*`, `CLERK_SECRET_KEY`.

**Invocation per file:** `node --experimental-test-module-mocks --import ./lib/__tests__/alias-loader.mjs [--test] <file>`.

**Outcomes:**

| Outcome | Meaning |
|---|---|
| `PASS` | Exit 0, not registered |
| `KNOWN FAIL` | Exactly the registered tests fail |
| `NEW FAIL` | Any other failure, including an unregistered test in a registered file. Fails the run |
| `UNEXPECTED PASS` | A registered test now passes. Fails the run until its registry entry and `known-issues.md` row are removed |

`npm test` does not run browser tests. Its summary ends with a `NOT RUN here: N browser spec
files` line on every run, so a node-only pass is never mistaken for full coverage.

**Baseline (2026-11-29, PR 4 branch):**
- `npm test`: 68 files · 68 pass (72 with `--with-db` against a local cluster) · 0 known fail · 0 new fail · 0 unexpected pass · Node 22.23.4
- `npm run test:browser`: 47 tests · 47 passed · 0 failed · 0 skipped · Playwright 1.63.0 / Chromium

## Rules for tests

1. **Import production code.** Mock only I/O:
   - Clerk: `mock.module('@clerk/nextjs/server', …)`
   - `pg`: `__tests__/helpers/pg-mock.mjs`
   - `fetch`: assign `global.fetch`
   - Whole modules at a boundary: `mock.module(new URL('../lib/store.js', import.meta.url).href, …)`
2. **Logic inside JSX components:** extract it verbatim into a plain module the component
   imports (`lib/rec-map.js`, `lib/ask-context.js`, `lib/guided-fix-context.js`,
   `lib/fix-status.js`, `app/api/report/[slug]/pdf/evidence.js`), then test the module.
   Rendered behaviour (what a user sees or clicks) goes in a browser test instead. Components can be server-rendered with `react-dom/server` through
   `@swc/register` (see `guided-fix-rec-identity.mjs`).
3. **Source-text checks are structural guards only**, e.g. "this removed workaround stays
   removed". Label them as such; never count them as behavior coverage.
4. **Never weaken a test to make it pass.**
   - A fixture that contradicts an external contract (such as an Anthropic response without
     `type: 'text'`) is a fixture bug: fix it.
   - An assertion encoding a superseded product decision is registered in
     `known-failures.json` with a diagnosis, for owner review.
5. **Characterization tests** pin a documented defect (named `KI-n (characterization)`).
   When the fix lands, flip the assertion; don't delete the test.
6. **Never** print or log API keys, prompts, model output or user content in tests or tools.
7. **Mutation-check new regression tests** where practical: break the guarded line and
   confirm the test fails.

## Verification tiers — keep separate

| Tier | Establishes |
|---|---|
| `npm test` | Production module and handler behavior, with I/O mocked |
| `test:guidance-live` (and the planned live Ask check) | Real Anthropic connectivity and the model's current behavior |
| `npm run test:browser` (Playwright) | Production `ReportClient`/`GuidedFix` rendering, UI states and drawer wiring, with every `/api/*` answered from fixtures. Not: server routes, auth, DB, live AI |
| Manual production check | The feature works at cernly.ai with real data |

A mocked pass doesn't establish live AI behavior or production state.

## Local PostgreSQL

Concurrency and SQL semantics need a real database: in PR 2 the mocked tests passed while the
SQL had two defects (a LIKE pattern that pruned every cached plan, and a NULL guard that
refused writes it should allow). Both were found only by `guidance-cache-db.mjs`.

`lib/store.js` always connects with SSL to database `defaultdb`, `search_path=app`. A
throwaway local cluster (PostgreSQL 16, as in the cloud workspace):

```sh
D=/var/lib/postgresql/cernly-test; B=/usr/lib/postgresql/16/bin   # run as the postgres user
initdb -D $D/data -A trust -U postgres
openssl req -new -x509 -days 2 -nodes -subj '/CN=localhost' -keyout $D/server.key -out $D/server.crt
pg_ctl -D $D/data -l $D/pg.log -o "-p 54329 -k $D -c listen_addresses=localhost -c ssl=on \
  -c ssl_cert_file=$D/server.crt -c ssl_key_file=$D/server.key -c max_connections=250" start
psql "host=localhost port=54329 user=postgres sslmode=require" -c 'create database defaultdb'
export DATABASE_URL=postgres://postgres@localhost:54329/defaultdb
npm run migrate          # creates schema app and everything in it (000_baseline_schema … 005)
npm test -- --with-db
```

`max_connections=250` because `ask-quota-integration` opens 125 connections.

## Browser tests

**What runs.** `__tests__/browser/harness/build.mjs` bundles the production
`app/report/[slug]/ReportClient.js` (and everything it imports, including `GuidedFix.js`)
with esbuild. Only framework boundaries are stubbed: `next/link`, `next/navigation`
(slug and query come from `window.__HARNESS__`) and `@clerk/nextjs`. The page is served on
a fake origin, `http://cernly.test`.

**Fixtures come from production code.** `harness/make-fixtures.mjs` feeds a Lighthouse
13.6-shaped PSI response through `runLighthouse` → `assignIssueFingerprintIds` →
`buildBaseRecommendations`. The result is the LCP-breakdown case from the 2026-11-29
investigation: `lh:lcp-breakdown-insight` as a template-less per-finding rec.

**Network.** `support.mjs` `openReport(page, opts)` answers every `/api/*` request
(`report`, `work-items`, `work-items/verify`, `guide-plan`, `ask`, `scan-history`,
`site-preferences`, `capture-desktop`) and records request bodies in `calls`. Any other
`/api/*` path gets a 501 and is listed in `unhandled`. Requests to any other host are
aborted, so no test reaches the internet.

**Setup.** `global-setup.mjs` builds the bundle and the fixtures before every run.
`PLAYWRIGHT_BROWSERS_PATH` is honoured; in the cloud workspace the preinstalled Chromium in
`/opt/pw-browsers` is used automatically. Locally: `npx playwright install chromium`.
Artifacts (bundle, fixtures, traces, screenshots) go to `__tests__/browser/.dist/`
(git-ignored).

**Required, never silently skipped.** `scripts/run-browser-tests.mjs` exits 1 and prints
`BROWSER TESTS NOT RUN — <reason>` when `@playwright/test` or Chromium is missing. It lists
every skipped test as `SKIPPED <title>` and fails on any skip unless `--allow-skipped` is
passed. It also fails when zero tests are collected.

| Spec | Covers |
|---|---|
| `smoke.spec.mjs` | The fixture report renders with no page errors and no unhandled API call |
| `guided-fix.spec.mjs` | Reproduction of the reported LCP-breakdown Fix-step state via Findings and via Action plan; KI-4 (Continue enabled; HTTP 500, network error and unrecognised body show the same message); AI vs static labels; Retry; KI-6; persona initialization (owner, CMS admin, developer); progress save/restore (body, reopen, refresh, new context, per-rec, failed and rejected saves); Action plan chip rec-level Ask scope (ADR-008); inline Ask finding scope |
| `report-ui.spec.mjs` | Verification result banner (`?verify=` request body, partially resolved / still detected, Fix remaining → Action plan, suppressed on Progress); Ask drawer expand/collapse width and labels; `?rec=` deep link; Overview next-best-step impact text (why_it_matters → what_we_found → explanation; assessment-linked rec, KI-22 path; never `actions[0].detail`); coverage-limitations copy and the nothing-assessed state (D2) |

**Writing a browser test.** Use `openReport` and assert on what a user sees or sends.
Characterization tests follow rule 5. Don't assert on inline style values except where the
style *is* the state (the tab bar marks the active tab only by `font-weight: 800`).

## Test index by subsystem

| Subsystem | Files (production-exercising unless noted) |
|---|---|
| Invariants | `architecture-invariants.test.mjs` |
| Scan / analyzers | `phase1-scan-route`, `phase1-coverage`, `insight-evidence-extraction`, `capture-desktop`, `a11y-element-evidence`, `lib/__tests__/scoring`, `lib/__tests__/stage0–5`, `regressions` (source reads: KI-28), `implementation-pass1` (Lighthouse failure logging) |
| Findings / recommendations / Action Plan | `finding-rec-architecture`, `group-key-regression`, `fixcard-rec-matching`, `action-plan-category-pills`, `enrichment-evidence-regression`, `action-plan-dedup`, `lib/__tests__/recommendations`, `items-persistence`, `lib/__tests__/milestone1` (tally = cards, KI-27) · browser: `report-ui` |
| Guided Fix / guidance | `lib/__tests__/guidance-cache` (policy), `guidance-cache-route` (KI-16 lifecycle, D9, concurrency), `guidance-cache-db` (SQL on real PostgreSQL), `guide-plan-regression`, `guidance-truncation-regression`, `guidance-generate-regression`, `guidance-runtime`, `guided-fix-evidence-regression`, `guided-fix-rec-identity` (+ structural guards), `static-guidance-evidence`, `p3-p4-regressions`, `work-items-progress-contract`, `guide-progress-db` (real PostgreSQL), `investigations/lcp-breakdown-repro` (characterization) · browser: `guided-fix` |
| Ask | `ask-api-resilience` (incl. KI-17 `_debug` contract), `ai-log-hygiene` (all AI callers: no model output, provider text or key in logs/returns), `chip-context-regression`, `phase2-evidence-ask`, `image-delivery-chip-regression`, `implementation-pass1` (prompt order), `release1-runtime-auth` (D8 statuses, allowance release, KI-31), `lib/__tests__/ask-allowance` (one release per request), `lib/__tests__/ask-client-failures`, `ask-allowance-db` (real PostgreSQL) · browser: `guided-fix`, `report-ui` (drawer) |
| Access / auth / verification | `phase1-access`, `phase1-verification`, `verify-derive-status`, `phase1-store`, `release1-auth-regression` (Stripe session, SQL isolation, quota ceiling, cost logging), `release1-runtime-auth` (route gates, PDF/report purchase, scan limits), `http-migration-endpoints-removed` (no HTTP schema endpoints, DDL in routes or literal route secrets; migrations 000/005 — KI-30, KI-34) · DB: `migrate-db` (runner initialises a fresh database and upgrades a production-shaped one to the identical structure; lock timeout) · browser: `report-ui` (verification banner) |
| Summary / assessment / platform / vision / dependency | `phase2-*`, `ai-pipeline-regression`, `platform-detection`, `ai-summary-token-budget`, `coverage-copy` (D2), `lib/__tests__/stage2` · PDF: `pdf-render-parity` · browser: `report-ui` (Coverage limitations) |
| PDF | `pdf-phase1`, `pdf-phase3-fixes`, `pdf-render-parity`, `pdf-route-evidence` |
| Tooling | `diagnose-guidance-script.test.mjs` · browser harness: `__tests__/browser/` (`npm run test:browser`) |
| Real DB (opt-in) | `ask-quota-integration` |

## Database-backed tests (release requirement)

Mocked tests cannot show SQL behaviour: atomicity, row locks, `ON CONFLICT`, JSONB
operators, NULL semantics, constraint and lock behaviour. Every release that changes
any of the following must pass `npm test -- --with-db` against a local PostgreSQL
**before review**, and the PR must quote its summary line:

- persistence (`lib/store.js` queries, JSONB shapes stored in existing columns)
- quota and allowance (`ask_usage`, reservations, releases)
- caching (guidance cache entries, leases)
- concurrency (anything relying on row locks, advisory locks or conditional UPDATEs)
- schema (`scripts/migrate.js`)

A change in these areas also needs a database-backed regression test of its own (a
file matched by `NEEDS_DB`), not only a mocked one. Database-backed passes still do
not establish production state; they run locally and in no CI.

Local database: any PostgreSQL >= 14 on localhost.
`DATABASE_URL=postgres://...@localhost:<port>/defaultdb npm run migrate` creates schema
`app` and everything in it (migration `000_baseline_schema`); no app request or HTTP
endpoint is needed.

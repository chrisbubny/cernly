# CLAUDE.md — Cernly Engineering Reference

**Read this file at the start of every development session. Consult the relevant section before making any change.**

For complex subsystem details, follow the links to `/docs` where indicated.

---

## 1. What Cernly Is

Cernly is an AI-powered website intelligence platform. Users submit a URL; Cernly runs a multi-analyzer scan (Lighthouse/PageSpeed, SEO, SSL, accessibility, UX), extracts findings at the element level, generates prioritized recommendations, and provides an AI assistant ("Ask Cernly") that answers questions grounded in the user's actual scan data.

**Primary user journeys:**

1. Submit a URL → receive a scored report with findings
2. Browse findings grouped by recommendation (font display, image sizing, etc.)
3. Ask Cernly a question tied to a specific finding or recommendation
4. Follow a Guided Fix plan tailored to a persona (owner, cms-admin, developer)
5. Rescan to verify improvements

**Framework and key dependencies** (verified from `package.json`):

| Dependency | Version | Role |
|---|---|---|
| Next.js | 14.2.5 | App Router, server + client components |
| @clerk/nextjs | ^5.3.5 | Authentication |
| pg | ^8.12.0 | PostgreSQL client |
| stripe | ^16.5.0 | Subscriptions/payments |
| @react-pdf/renderer | ^4.9.0 | PDF report export |
| sharp | ^0.35.5 | Image processing |
| lucide-react | ^0.447.0 | Icons |

---

## 2. Infrastructure and Deployment

**Cernly is hosted on DigitalOcean App Platform, NOT Vercel.**

Never assume Vercel infrastructure, recommend Vercel-specific debugging steps, or reference Vercel environment variable conventions.

| Detail | Status |
|---|---|
| Hosting platform | DigitalOcean App Platform (confirmed by project owner) |
| `.do/app.yaml` config file | **UNVERIFIED** — not found in repo; may exist in DO dashboard only |
| GitHub → DO deployment trigger | **UNVERIFIED** — assumed auto-deploy on push to main; verify in DO dashboard |
| Build command | **UNVERIFIED** — likely `npm run build`; confirm in DO App Settings |
| Start command | **UNVERIFIED** — likely `npm run start`; confirm in DO App Settings |
| Production logs | **UNVERIFIED** — access via DigitalOcean App Platform console → Runtime Logs |
| Deployment history | **UNVERIFIED** — access via DigitalOcean App Platform console → Activity tab |

**Environment variables** (verified from `.env.example`):

```
NEXT_PUBLIC_APP_URL          # Canonical app URL (e.g. https://cernly.ai)
DATABASE_URL                 # PostgreSQL connection string
NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY
CLERK_SECRET_KEY
STRIPE_SECRET_KEY
STRIPE_WEBHOOK_SECRET
NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY
ANTHROPIC_API_KEY
PAGESPEED_API_KEY            # Google PageSpeed Insights
BRIGHTDATA_API_KEY           # Proxy for sites that block automated requests
```

**Never set in production:**

```
BYPASS_SCAN_LIMIT=true       # Skips monthly scan enforcement — dev/test only (.env.local)
```

---

## 3. Database and Persistence

**Technology:** PostgreSQL, accessed via the `pg` package. Connection string: `DATABASE_URL`.

**Schema baseline:** migration `000_baseline_schema` in `scripts/migrate.js` (`db/schema.sql` is historical and applied by nothing).

**All database access lives in `lib/store.js`** (37 KB). All DB-touching code should go through its exported functions — never raw SQL outside that file.

### Runtime column additions

Many columns were added after initial deploy via idempotent `ensure*()` functions in `lib/store.js`:

```
ensureSlugColumn()           # UUID-based public sharing slug
ensurePublicColumn()         # is_public flag for report sharing
ensureAssessmentColumns()    # assessment, assessment_status, site_type, ux_score, ux_insights
ensureRecommendationsTable()
ensureWorkItemsTable()
ensureGuidanceColumns()
```

`instrumentation.js` runs `ensureSlugColumn()` and `ensurePublicColumn()` on every server start (Node.js runtime only, via `instrumentationHook: true` in `next.config.mjs`).

### Migrations

`scripts/migrate.js` — custom migration runner. Tracks applied migrations in a `schema_migrations` table.

**Current migrations:**
- `000_baseline_schema` — everything `db/schema.sql`, the removed `/api/init-db` and the runtime `ensure*()` functions create; the runner alone initialises a fresh database (no-op on existing ones)
- `001_add_site_type_ux_columns` — adds `site_type`, `ux_score`, `ux_insights`; backfills from old JSONB
- `002_create_ask_usage` — creates `ask_usage (user_id, month, ask_count)` table for Ask Cernly quota; uses `CREATE TABLE IF NOT EXISTS` so it is safe to run even if the table was previously created by runtime code
- `003_add_rec_type_column` — `recommendations.rec_type` (`'group' | 'finding'`, default `'group'`). Required by `saveRecommendations`; nothing adds it at runtime
- `004_create_site_preferences` — user-confirmed platform overrides per site
- `005_add_report_insight_columns` — `reports.ai_insights`, `reports.ux_annotations` (JSONB). Previously added only by the removed `/api/admin/migrate` endpoint; a no-op where they already exist

Production application of 003–005 is **unverified** in this document — check `schema_migrations`.

**⚠️ Migrations are NOT run automatically on DigitalOcean deploy.**

There is no `.do/app.yaml` pre-deploy hook, no `prestart` npm hook, and DigitalOcean App Platform does not run arbitrary commands before the app starts. Committing a migration to `scripts/migrate.js` does **not** apply it to the production database.

**To apply migrations to production:**

1. Ensure `DATABASE_URL` is set in your shell (copy from DO App Platform → Settings → Environment Variables, or use a tunnel):
   ```
   export DATABASE_URL="postgres://..."
   ```
2. Run the migration runner:
   ```
   npm run migrate
   ```
3. Verify the migration was recorded:
   ```sql
   SELECT name, applied_at FROM schema_migrations ORDER BY applied_at;
   ```
4. Verify the target table or column exists:
   ```sql
   \d ask_usage          -- for migration 002
   ```

**Never assume a committed migration has been applied to production.** Always verify via `schema_migrations` after running.

**No HTTP schema endpoints.** Schema changes go through `npm run migrate` only. `GET /api/admin/migrate` (hardcoded secret in a public repository, KI-30) and `GET /api/init-db` (query-string secret, raw DB errors, KI-34) were removed. The runner sets `lock_timeout = 5s` and verifies the final schema (`REQUIRED_SCHEMA`). Guards: `__tests__/http-migration-endpoints-removed.test.mjs`; real PostgreSQL fresh/upgrade test: `__tests__/migrate-db.mjs`. Production order and exact steps: [docs/runbooks/production-migrations.md](docs/runbooks/production-migrations.md) — additive migrations run **before** the deploy.

### Key tables and columns

**`reports`**: `id`, `url`, `scores` (JSONB), `issues` (JSONB), `ai_summary`, `lh_data`, `seo_data`, `ssl_data`, `a11y_data`, `paid`, `user_id`, `created_at`, `expires_at`, plus runtime-added: `slug` (UUID), `is_public`, `assessment`, `assessment_status`, `site_type`, `ux_score`, `ux_insights`

**`subscriptions`**: subscription status and Stripe linkage per user

**`recommendations`** (runtime-created): grouped recommendations with `fingerprint`, `finding_fingerprints[]`, `supporting_findings`

**`work_items`** (runtime-created): guided fix progress per recommendation per user

### Backward compatibility

`ensure*()` functions use `ADD COLUMN IF NOT EXISTS` — existing rows are never broken by schema additions. The migration runner only runs each file once.

See `lib/store.js` for the complete exported API.

---

## 4. Required Reading Before Changing a Subsystem

These documents are authoritative. **Read the relevant one before modifying the code it covers**, and update it in the same change when a contract moves.

| If you are changing… | Read first |
|---|---|
| Scan pipeline, analyzers, report access, Ask, summary/assessment, persistence flow | [docs/architecture.md](docs/architecture.md) |
| Finding IDs, severity, evidence extraction, recommendation groups, per-finding recs, Action Plan | [docs/findings-and-recommendations.md](docs/findings-and-recommendations.md) |
| Guided Fix UI, `/api/guide-plan`, `lib/guidance.js`, `lib/static-guidance.js`, verification flow | [docs/guided-fix.md](docs/guided-fix.md) |
| Anything that reverses or bends an earlier decision | [docs/architectural-decisions.md](docs/architectural-decisions.md) |
| Tests, the harness, known failures, live checks | [docs/testing.md](docs/testing.md) |
| Before claiming a test, build or feature is broken or fixed | [docs/known-issues.md](docs/known-issues.md) |
| Planned work (approved direction, not yet implemented) | [docs/phase1-plan.md](docs/phase1-plan.md) |
| AI reliability, error sanitization, Ask allowance (Step 2 plan) | [docs/step2-ai-reliability-plan.md](docs/step2-ai-reliability-plan.md) |

Investigations live in `docs/investigations/` (dated, not maintained after the fact).

## 5. Architectural Invariants

Breaking one needs explicit approval and a decision record. "Enforced by" lists tests that exercise production code (`npm test`).

| # | Invariant | Production modules | Enforced by |
|---|---|---|---|
| 1 | **All SQL in `lib/store.js`**; schema changes additive; migrations applied manually (§3) | `lib/store.js`, `scripts/migrate.js` | `phase1-store`, `phase2-*-store` · gap: no guard against SQL elsewhere |
| 2 | **Access before work** — authorize before reading recommendations/caches or calling AI | `lib/report-access.js`, report/PDF/Ask/guide-plan/vision routes | `phase1-access`, `pdf-route-evidence` |
| 3 | **Identity** — `canonicalFingerprintId` (`lh:<auditId>`, `<source>:<checkId>`) is the cross-scan identity; rec and finding fingerprints never substitute; rec-level scope via `_isRecLevelContext` | `lib/scoring.js`, `lib/priority-tasks.js`, `lib/rec-map.js`, `lib/ask-context.js` | `architecture-invariants`, `chip-context-regression`, `guided-fix-rec-identity`, `fixcard-rec-matching` |
| 4 | **Evidence, not invention** — measured values flow verbatim; guidance never asserts unmeasured values; missing evidence is stated | `lib/guidance.js` (`validatePlan`), `lib/static-guidance.js`, `app/api/ask/route.js` | `static-guidance-evidence`, `phase2-evidence-ask`, `chip-context-regression` · gap: KI-2, KI-5 |
| 5 | **Honest failure states** — no generic guidance presented as personalised, no failure behind a success label, no workflow implying instructions that were not given | `GuidedFix.js`, `/api/guide-plan`, `/api/ask` | `guidance-truncation-regression`, `guidance-cache-route`, `ask-api-resilience` · **not yet enforced:** KI-3, KI-4 |
| 6 | **Verification needs positive evidence** — only an explicit passing check in a completed analyzer counts as resolved | `lib/comparison.js`, `lib/verification.js` | `phase1-verification`, `verify-derive-status` · gap: KI-7 |
| 7 | **One rendering path / production-code tests** — fixtures and tests exercise production modules | `scripts/run-tests.mjs`, `ReportPDF.js` | `pdf-render-parity`; ADR-018; `npm run test:browser` · remaining source reads: KI-28 |
| 8 | **Lighthouse input is Performance-only** (PSI default category) | `lib/analyzers/lighthouse.js` | `architecture-invariants` |

## 6. Design System

### Typography (verified from `app/layout.js`, `tailwind.config.js`, `app/globals.css`)

- Primary font: **Inter** (Google Fonts, `font-sans`)
- Monospace: **JetBrains Mono** (`font-mono`)
- Layout fonts loaded via Next.js font optimization: DM Sans (`--font-dm-sans`), Manrope (`--font-manrope`)

### Color tokens (verified from repository)

The following tokens are defined in `app/globals.css` and `tailwind.config.js`:

```css
/* Dark background palette */
--bg:         #080C14   /* body background */
--card:       #0D1526   /* card background */
--card-hover: #131E30
--border:     #1A2740
--border-sub: #243352
--text:       #E8EFF7   /* primary text */
--text-2:     #C8D5E6
--text-3:     #A8B8CE
--muted:      #8899B5

/* Brand */
--teal:   #00D4AA       /* primary accent */
--purple: #A78BFA       /* secondary accent */
```

Tailwind extended palette: `teal.*`, `purple.*`, `base.950–100`.

Gradients: `bg-brand-gradient` (teal → purple), `bg-brand-gradient-r`, `bg-card-gradient`

Shadows: `shadow-glow-teal`, `shadow-glow-purple`, `shadow-card`

### Design conventions

**Use existing tokens and components.** These CSS tokens define what the repository provides. The actual visual treatment of the authenticated dashboard and report interfaces — including any light-surface areas — is the source of truth for UI decisions in those contexts.

**Do not introduce dark treatments arbitrarily** into the Guided Fix drawer, report tabs, overlays, or other interfaces that currently use light surfaces. Match the existing treatment of the interface area you are working in. If unsure of the current visual convention in a given interface, inspect the component before making changes.

---

## 7. Mandatory Engineering Workflow

### Before changing code

1. Read `CLAUDE.md`.
2. Inspect the relevant existing implementation (read the actual file — not recollections or summaries).
3. Trace the complete data flow end-to-end.
4. Identify dependencies and potential regressions.
5. Distinguish confirmed defects from hypotheses.
6. Define measurable acceptance criteria before writing any code.

### While implementing

1. Make focused, minimal changes.
2. Preserve existing functionality.
3. Validate DB and API contracts.
4. Add or update tests.
5. Handle loading, empty, error, and success states.
6. Never hide critical failures behind misleading generic responses.

### Before declaring completion

1. Run `npm run lint` and `npm run build`.
2. Run `npm test` (or `npm test -- <filter>` while iterating; the full run before completion) and report its summary line.
3. Run `npm run test:browser` (required; §8) and report its summary line. `npm run test:all` runs both.
4. **Persistence, quota, caching, concurrency or schema changes:** run `npm test -- --with-db` on a local PostgreSQL, report its summary line, and add a database-backed regression test (docs/testing.md, Database-backed tests). Required before review.
5. Verify affected API contracts.
6. Verify the user journey in a running application when environment permits.
7. Confirm deployment status if access exists.
8. Explicitly identify anything that could not be verified.

**A passing unit test, successful build, or clean commit does NOT establish that a feature works in production.**

---

## 8. Testing

**Run `npm test`** — the unified harness runs every test file with the correct environment and compares results test-by-test against `__tests__/known-failures.json`. Any NEW FAIL or UNEXPECTED PASS fails the run. Full rules, commands, live checks and the test index: [docs/testing.md](docs/testing.md).

- Unit framework: Node built-in `node:test` / `assert/strict`. No Jest or Mocha.
- **Tests import production code**; mock only I/O (Clerk, `pg` via `__tests__/helpers/pg-mock.mjs`, `fetch`). Logic inside JSX components is extracted verbatim into plain modules and tested there. Source-text checks are labelled structural guards only (ADR-018).
- **Never weaken a test to make it pass.** Register superseded assertions with a diagnosis; fix fixtures only when they contradict an external contract.
- Mocked passes do not establish live AI behavior (`npm run test:guidance-live`) or production state.
- **Browser tests:** `npm run test:browser` (Playwright, `__tests__/browser/`) renders the production `ReportClient`/`GuidedFix` with `/api/*` answered from fixtures. It is required: it fails if the browser is unavailable or any test is skipped. `npm test` does not run it and says so in its summary. It does not cover server routes, auth, the DB or live AI.
- **Database-backed tests** (`npm test -- --with-db`, local PostgreSQL only) are a release requirement for persistence, quota, caching, concurrency and schema changes (§7).
- Do not claim tests passed unless they were executed; report the harness summary line.

**Browser-covered (fixtures, not production):** Action Plan chip → rec-level Ask context (`recFingerprint`, no `findingFingerprintId` — ADR-008; finding-level scope applies to the Guided Fix inline Ask opened from a Findings row); Guided Fix initialization per persona; availability states and the Verify gating defect (KI-4); progress save/restore across reopen, refresh and a new session (KI-26 fixed); Ask failures and Retry (D8); verification banner; Ask drawer.
**Still needing coverage:** an evidence-specific Ask answer from the live model; scan → report end to end; auth gate and free-plan scan limit in a running server.

---

## 9. Debugging and Incident Handling

**When a feature fails:**

1. Reproduce the failure.
2. Capture the actual error (browser DevTools Network tab, `_debug` field in API error responses, server logs).
3. Trace the request: frontend → API route → DB query → external service.
4. Use `reqId` from `_debug.reqId` to find correlated server log lines (`[Ask API] [reqId]`).
5. Identify the root cause using evidence — not speculation.
6. Implement the smallest reliable correction.
7. Add a regression test.
8. Verify the complete affected workflow.

Do not apply speculative fixes in sequence without diagnosing the root cause.

### `_debug` response field — sanitization requirements

`/api/ask` failures use real status codes (D8): 503 temporary AI failure, 500 provider rejection/unexpected, 401/400/422/429 as before; never a 200 `answer` (docs/architecture.md §Responses and allowance). Failed requests release their Ask allowance (ADR-025).

`/api/ask` returns a `_debug` field on error responses: `{ reqId, stage, status?, errorType?, lastFailure?, lastStatus? }`.

This field is returned to the browser and visible in DevTools. Every value is a fixed code (KI-17 fixed, Step 2 PR 1; enforced by `ask-api-resilience` and `ai-log-hygiene`):

- `reqId` — random identifier. `stage` — hardcoded constant. `status`/`lastStatus` — HTTP status.
- `errorType` — the provider's `error.type` identifier, passed through `safeErrorType` (anything not a short identifier becomes `unknown`).
- `lastFailure` — `empty_content` | `status_<n>` | `timeout` | `network_error`.
- **Never include** in `_debug` (or in `/api/guide-plan`'s `reason`, which is a fixed code too): error messages, provider error bodies, DB errors, SQL, prompt text, model output, credentials, stack traces or PII.

**Logs from AI callers** (`lib/ai-log-safety.js`): status, error type, model, tokens, durations, lengths, stop_reason, block types, error class and system code. Never provider error bodies or messages, model output (including `JSON.parse` error text, which quotes its input), prompt text or keys. Exception messages are not logged on AI routes (`/api/ask`, `/api/guide-plan`, `/api/vision`), even internal ones: a DB driver message can quote row values, a `JSON.parse` message quotes model output, and an outer catch can see anything — log `safeErrorSummary(e)` (class name + system code) tagged with `reqId`. Enforced by `ai-log-hygiene` (exception-path cases).

If the `_debug` field ever needs to expose more context for production diagnosis, route that detail to server logs only (tagged with `reqId`) and keep `_debug` minimal.

**Never log:** API keys, auth tokens, private user content, or full prompt text.

**Accessing logs:**

- **Development:** `npm run dev` → terminal stdout; search for `[Ask API] [reqId]`
- **Production:** DigitalOcean App Platform → Runtime Logs (**UNVERIFIED** — confirm tab name in DO console)

---

## 10. Reporting Standards

For every completed task, provide:

- What was changed and why
- Root cause (for bug fixes)
- Files modified
- Tests executed and results
- Build result (`npm run build`)
- Commit hash
- Deployment status (if known)
- What was actually verified
- What still requires manual or production verification

**Distinguish these states clearly:**

| State | Meaning |
|---|---|
| Implemented | Code written |
| Tested | Automated tests passed (specify which) |
| Committed | In version control |
| Deployed | Running on DigitalOcean |
| Verified in production | Manually confirmed working at cernly.ai |

Never use "fixed" or "fully working" when only the implementation has been completed.

---

## 11. Keeping This Document Accurate

Update `CLAUDE.md` (and linked `/docs` files) whenever a change materially affects:

- Infrastructure or deployment configuration
- Database schema or migration strategy
- AI model identifiers or fallback chain
- API contracts (`/api/ask`, `/api/analyze`, `/api/report`, `/api/guide-plan`)
- Authentication or plan-gating logic
- Test infrastructure

Architectural changes are incomplete without (1) the matching update to the relevant `docs/*.md` file, (2) a decision record in `docs/architectural-decisions.md` when a decision is made or reversed, (3) removal or addition of the matching `docs/known-issues.md` entry, and (4) a regression test that imports the production code.

Keep this root file concise; subsystem detail belongs in `docs/`.

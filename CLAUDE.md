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

**Schema baseline** (`db/schema.sql`): defines `reports` and `subscriptions` tables.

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
- `003_add_rec_type_column` — `recommendations.rec_type` (`'group' | 'finding'`, default `'group'`)
- `004_create_site_preferences` — user-confirmed platform overrides per site
- `005_add_report_insight_columns` — `reports.ai_insights`, `reports.ux_annotations` (JSONB). Previously added only by the removed `/api/admin/migrate` endpoint; a no-op where they already exist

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

## 4. Scan Pipeline

**Entry point:** `POST /api/analyze` (`app/api/analyze/route.js`)

**Verified execution order** (read directly from source):

```
1.  Auth (Clerk) — sign-in required; anonymous requests return 401
2.  Scan limit pre-check — free plan: FREE_SCAN_LIMIT (3) scans/month (UTC)
    └─ Checks subscription and monthly count in parallel; fails fast before analyzers
3.  pg_advisory_try_lock — prevents duplicate concurrent scans for same user
4.  Parallel analyzers (all four run concurrently via Promise.allSettled):
    ├── runLighthouse()  → lib/analyzers/lighthouse.js  (PageSpeed Insights, mobile, 45s)
    ├── runSeoAudit()    → lib/analyzers/seo.js
    ├── runSslCheck()    → lib/analyzers/ssl.js
    └── runA11yCheck()   → lib/analyzers/a11y.js
5.  Score normalization + issue collection + assignIssueFingerprintIds()
    └─ Issues sorted by severity: critical → warning → info → good
6.  runAiSummary() and generateRecommendations() start concurrently
    ├─ Summary: aiSummary, aiSummaryMeta, siteType (purpose), UX data, discoveries
    └─ Recommendations: measured findings + enrichment (best-effort; errors return [])
7.  Merge Summary results; derive platform only from completed SEO generator evidence
8.  Release pg_advisory scan lock
9.  saveReport()  ← persists report, scores, issues, AI summary, UX data
    └─ Atomic advisory lock check prevents two free-plan scans racing through pre-check
10. saveRecommendations()  ← only if report saved AND recommendations exist
11. Stage 2: runAssessment()  ← awaited synchronously (~4–6 s additional latency)
    └─ Runs AFTER saveRecommendations so top_opportunity fingerprints reference
       confirmed DB entries. assessment_status: 'completed' | 'failed' | null
12. Return { scores, issues, recommendations, reportId, reportSlug, assessment, ... }
```

Stage 2 (`runAssessment`) is awaited synchronously. Total latency includes analyzer time, the slower of Summary/enrichment, persistence, and Assessment. No end-to-end production latency or hosting request-budget guarantee has been established by the mocked regression tests.

**Report access:** `GET /api/report?slug=xxx` (`app/api/report/route.js`)
- Gate: owner OR `isPublic` OR a validated paid Stripe checkout session
- Returns: `{ ...report, recommendations, isOwner }`

**Phase 1 access and verification contract:**
- Ask, Guided Fix, and Vision require sign-in and enforce the same owner/public-sharing policy through `lib/report-access.js`, before recommendation/cache access, AI calls, or annotation writes. Public report GET remains available anonymously; authenticated public-report viewers may use the AI endpoints. The validated checkout exception remains limited to report GET.
- Annotation writes recheck ownership/public sharing atomically, so revoking sharing during generation prevents persistence and disclosure of the new annotations.
- `/api/vision-debug` is disabled (404), with no report lookup or external calls.
- Each analyzer records `auditResults`; `/api/analyze` stores these as `auditStatuses[category].findingResults` in the existing scores JSONB. No schema migration is required.
- A missing finding requires its own explicit passing check in a completed source analyzer to be considered likely resolved. Missing/failed/manual/errored coverage is unable to verify. Lighthouse findings use Lighthouse check evidence, not HTML accessibility coverage.
- Canonical finding IDs survive comparison history; ordinal duplicate IDs do not represent independently resolved audit types.
- Unknown finding/recommendation targets never default to resolved. The verify endpoint requires a newer scan and maps targets through `lib/verification.js`.
- Historical scans without per-check coverage remain readable and can show still-detected findings, but cannot prove resolution by absence. Run a new scan to obtain verification evidence. Previously persisted verification results are not retroactively recomputed.
- Run `npm run test:phase1` for executable tests of the real handlers/helpers/analyzers/mappers. Node's experimental module mocks replace external I/O only. Validated locally with Node 22.23.4 (the production Node 22 major) and Node 25.2.1; no live database or AI calls are made by this command.

**Phase 2 Summary reliability:**
- Summary and recommendation enrichment start concurrently from measured analyzer output. Assessment remains after persistence. Summary uses a compact schema, 1,600 output tokens, and a 20-second request/body deadline; actual external service performance still needs live verification.
- `aiSummaryMeta` reports completed/fallback with a stable reason and duration. It is stored as `summaryMeta` in existing `ai_insights` JSONB; old reports without it return null. The scan result labels deterministic fallback text as an automated summary, not AI analysis.
- Run `npm run test:phase2` with Node 22 for executable regression tests. No schema migration or live database is required.

**Phase 2 Vision normalization:**
- Both PSI and Microlink captures pass through `lib/vision-image.js`: validate raster bytes, bound encoded/downloaded input (20 MiB / 40 million pixels), auto-orient, resize/compress to JPEG (long edge ≤1,536 px, ≤1.15 million pixels, ≤3 MiB decoded).
- Exceptionally tall captures review a top-of-page region (at most four image widths tall) rather than shrinking the entire page into unreadable detail. Coverage is returned in `uxAnnotations.image` and disclosed in the report; the displayed overlay uses the identical normalized image sent to Vision. Original PSI captures remain in `lhData`.
- Malformed/unsupported/oversized inputs fail before Vision API submission; streamed downloads stop at the input limit. Historical cached annotations are not regenerated automatically.

**Phase 2 dependency evidence:**
- `lib/lighthouse-evidence.js` extracts current `network-tree` and legacy `criticalrequestchain` details, including nested lists. Captured items preserve request IDs, parents, URLs, byte counts, path latency (ms), and legacy request durations (seconds converted to ms). Path latency is not treated as wasted time.
- Traversal is bounded (20 captured requests, 1,000 visited objects, depth 100). Partial evidence is flagged; unknown totals remain null. Informational trees remain informational, not fabricated critical failures. Trees are not lost behind the ordinary 30-issue display cap.
- Structured evidence and partial flags survive report/recommendation JSON persistence and flow to Ask, Guided Fix, and affected-resource rows. Ask returns an unavailable response if the requested finding/recommendation cannot be resolved, rather than answering as if it had retrieved that evidence. Existing full-context trimming and guidance-cache redesign remain separate backlog work.

**Phase 2 platform evidence:**
- `lib/platform.js` separates AI-estimated purpose categories from observed CMS declarations. The existing SEO fetch detects explicit head `meta[name=generator]` evidence for WordPress, Shopify, Wix, Squarespace, Webflow, Drupal, Joomla and Ghost. Conflicting declarations, unrelated assets, failed scans and unsupported markers produce unknown, not a guess.
- Platform evidence is stored inside existing `seo_data` JSONB and derived on report reads. No schema migration or historical backfill is needed. Historical scans without this evidence receive platform-neutral guidance; a fresh scan is needed to collect it. Generator declarations are page observations, not proof of server configuration, installed versions or plugins; sites that hide their generator remain unknown.
- Summary, Ask and Guided Fix consume this observed evidence separately from `siteType`. A one-time guidance prompt-version fingerprint invalidates previously cached plans with unsupported platform assumptions. General cache identity/persona concurrency remains backlog work.
- Legacy tests that required purpose-as-CMS and blanket WordPress plugin claims were replaced with actual policy behavior checks; handler/prompt integration is covered in `phase2-platform-routes.test.mjs`.

**Recommendation fingerprints** are stable identifiers like `performance-font-display`. Each recommendation carries a `finding_fingerprints[]` array (e.g. `['lh:font-display']`) that maps individual findings to their parent recommendation.

**Finding fingerprint format:** `${source}:${auditId}` — e.g. `lh:font-display`

See `lib/recommendations.js` for `RECOMMENDATION_GROUPS`, grouping logic, and prioritization.

---

## 5. AI Architecture

### Ask Cernly (`/api/ask`)

**Route:** `app/api/ask/route.js`

#### Model configuration

**Model fallback chain** (verified from source — `MODEL_PREFERENCE` array in route):

```javascript
const MODEL_PREFERENCE = [
  'claude-haiku-5-5',  // Primary — confirmed accessible 2026-10-26 (GET /v1/models + messages test)
  'claude-sonnet-5-5', // Fallback — confirmed accessible 2026-10-26 (GET /v1/models + messages test)
  // claude-3-5-sonnet-20241022 is NOT listed on this account — removed 2026-10-26
];
```

**Important distinction:**
- These model IDs are verified as present in source code.
- Whether a given model is **available to the Anthropic account** must be confirmed by a live API request. A 400 response on the first model typically means the account does not have access to that model — not necessarily a malformed request. Check the `error.type` field in the response body to distinguish `model_not_found` from a genuine request error before treating it as a fallback signal.
- To verify account-level model availability, make a minimal test request and inspect the response.

#### Timeout budget

- **Per-model timeout:** 25 s (`AbortSignal.timeout(25000)`)
- **Maximum theoretical budget:** ~75 s (3 models × 25 s each, if all time out)
- In practice, 400/404 failures are near-instant; the worst case is three consecutive timeouts.

#### HTTP error handling

| Status | Action |
|---|---|
| 400, 404 | Retry next model (model unavailable for this key) |
| 429 | Retry next model (rate limit) |
| 503, 529 | Retry next model (server-side load) |
| 401 | Abort loop (invalid API key — same key will fail on all models) |
| 403 | Abort loop (permissions) |
| Other 4xx | Abort loop |

#### Context assembly

1. Load report from DB by `reportId`
2. Load recommendations separately via `getRecommendationsByReport()`
3. If `findingFingerprintId` is provided, auto-resolve to parent `recFingerprint` via `finding_fingerprints[]`
4. Build system prompt: scores, top recommendations (up to 6), matched rec with full evidence, focus finding, element context, assessment, active guided fix step
5. Trim to 12,000-char limit if exceeded (logs original length before trim)

**Correlation ID:** every request generates `reqId` (base36 timestamp + random suffix). All log lines carry `[Ask API] [reqId]`. Error responses include `_debug: { reqId, stage, ... }` — see diagnostics section for sanitization requirements.

#### Context integrity rule

**Ask Cernly must not present generic guidance as personalized analysis when it was asked a question that originated from a specific report, recommendation, finding, or affected element and the required context could not be retrieved.**

If context retrieval fails:
- The failure must be logged (verified: `console.error` at the catch block in `route.js`)
- Report lookup failures fail closed before AI generation; context assembly errors return an unavailable response. A failed recommendation lookup still permits report-only context (remaining stabilization work).

**Engineering requirement for future changes:** When `reportId` is present and context retrieval fails, the response must either:
1. Retry or recover the context, or
2. Clearly disclose to the user that it could not access their scan data and that its answer is therefore general rather than specific to their site

Never silently substitute generic guidance for context-grounded analysis.

### Guided Fix Plans (`/api/guide-plan`)

**Route:** `app/api/guide-plan/route.js`

- Authenticated only
- Valid personas: `owner`, `cms-admin`, `developer` (`cms` is a legacy alias → normalized to `cms-admin`)
- Cache key: `(recFingerprint, userId, persona, planFingerprint)` — content-addressed
- Static fallback: `lib/static-guidance.js` (67 KB) if AI call fails or key is absent

### AI Summary and Assessment

`lib/analyzers/ai.js` — `runAiSummary()` and `runAssessment()`. `buildFallback()` used when `ANTHROPIC_API_KEY` is absent.

---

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
2. Run relevant unit tests: `node __tests__/<file>.mjs`
3. Run relevant browser-level tests (see §8).
4. Verify affected API contracts.
5. Verify the user journey in a running application when environment permits.
6. Confirm deployment status if access exists.
7. Explicitly identify anything that could not be verified.

**A passing unit test, successful build, or clean commit does NOT establish that a feature works in production.**

---

## 8. Testing

**Unit test framework:** Node.js built-in `assert/strict`. No Jest, Mocha, or other test runners.

**PDF report suite:** `npm run test:pdf`. Fixture PDFs for visual review: `node scripts/render-pdf-fixture.cjs` (renders through the production `ReportPDF.js`).

**Run a unit test file:**
```bash
node __tests__/<filename>.mjs
```

**Unit test files** (verified from `__tests__/`):

| File | Coverage |
|---|---|
| `recommendations.test.mjs` | Recommendation grouping and prioritization |
| `scoring.test.mjs` | Score calculation |
| `regressions.test.mjs` | Regression guard for previously fixed bugs |
| `stage0-5.test.mjs` | Scan pipeline stages |
| `milestone1.test.mjs` | Milestone 1 feature set |
| `ask-api-resilience.mjs` | Ask API model fallback, auth abort, timeout, empty response, rec failure |
| `chip-context-regression.mjs` | Finding chip → Ask Cernly context forwarding |
| `group-key-regression.mjs` | Recommendation group key stability |
| `a11y-element-evidence.mjs` | Accessibility element evidence collection |
| `items-persistence.mjs` | Work item persistence |
| `alias-hooks.mjs` / `alias-loader.mjs` | Module alias resolution |
| `pdf-phase1.mjs` / `pdf-phase3-fixes.mjs` | PDF priority tasks, page size, assessment display filter (failed analyzers, stale free-form narrative) |
| `pdf-render-parity.mjs` | Fixture generator and `/api/report/[slug]/pdf` share `ReportPDF.js`; renders fixtures and checks extracted text (needs `pdftotext`) |
| `pdf-route-evidence.test.mjs` | Real PDF route handler (recommendations passed to render, access gate) and real a11y analyzer → PDF evidence disclosure |
| `ask-quota-integration.mjs` | **Real PostgreSQL** integration test for `reserveAskSlot()` — 120 concurrent reservations, quota 100; requires `DATABASE_URL`; not in CI |

### Browser-level testing

Unit tests cannot verify the complete user journey through the browser. Critical flows must also be covered by browser-level tests.

**Framework:** Playwright is the recommended framework if adopted (**UNVERIFIED** — not yet confirmed as installed; check `package.json` before assuming it is available). If Playwright is not yet installed, document that requirement as a gap and prioritize adding it.

**Flows requiring browser-level coverage:**

| Flow | What to verify |
|---|---|
| Ask Cernly — chip click | Clicking a contextual question chip sends `findingFingerprintId` in the POST body; response contains evidence-specific text, not generic guidance |
| Ask Cernly — report context | `reportId` is included; response references actual domain/findings from that report |
| Guided Fix — initialization | Plan generates for each persona; steps render correctly |
| Guided Fix — progress persistence | Completing a step persists to DB; page reload preserves state |
| Scan → report | Submitting a URL produces a report with scores and at least one recommendation |
| Auth gate | Unauthenticated users cannot access `/dashboard`; scan limit is enforced for free plan |

### Verification tiers — keep these separate

| Tier | What it establishes |
|---|---|
| Unit test (`.mjs`) | Helper logic, classification, data transformation |
| Browser test (Playwright) | Full user journey, rendering, API integration |
| Live AI integration test | Actual Anthropic API connectivity (run separately, not in CI) |
| Manual production check | Feature working at cernly.ai with real data |

**Mocked AI tests do not establish live Anthropic connectivity.** Maintain separate live integration tests (not run in CI) to verify that the API key is valid, the account can reach the configured models, and responses are non-empty. Never conflate passing mocked tests with confirmed production AI functionality.

Do not claim tests passed unless they were actually executed.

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

`/api/ask` returns a `_debug` field on error responses: `{ reqId, stage, status?, errorType?, lastErr?, lastStatus? }`.

This field is returned to the browser and visible in DevTools. It must be kept safe:

- **Never include** in `_debug`: full prompt text, DB error messages, SQL queries, credentials, API keys, auth tokens, raw exception stack traces, or user PII.
- `lastErr` (set to the last error message string) **may leak internal error detail** if a DB or network error message reaches it. Review any change that expands what is placed into `lastErr` or `_debug` before shipping.
- `errorType` comes from the Anthropic error response body (`error.type`) — safe to include.
- `reqId` is a random identifier — safe to include.
- `stage` is a hardcoded string constant — safe to include.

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

For complex architecture detail, create `/docs/<topic>.md` and link from the relevant section above. Keep this root file concise enough to read at the start of a session.

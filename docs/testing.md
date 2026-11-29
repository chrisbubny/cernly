# Testing

Read this before adding or changing tests, and before claiming any test, build or feature
is broken or fixed. The decision behind it is ADR-018.

## Run

| Command | What it does |
|---|---|
| `npm test` | Every test file under `__tests__/` and `lib/__tests__/`, with the fixed environment below, compared test-by-test with `__tests__/known-failures.json` |
| `npm test -- guidance ask` | Only files whose path contains a filter |
| `npm test -- --json` | Machine-readable results |
| `npm test -- --with-db` | Also runs `ask-quota-integration.mjs` (real PostgreSQL; **never** point it at production) |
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

**Baseline (2026-11-29):** 61 files · 56 pass · 5 known fail (KI-19 to KI-23) · 0 new fail ·
Node 22.23.4.

## Rules for tests

1. **Import production code.** Mock only I/O:
   - Clerk: `mock.module('@clerk/nextjs/server', …)`
   - `pg`: `__tests__/helpers/pg-mock.mjs`
   - `fetch`: assign `global.fetch`
   - Whole modules at a boundary: `mock.module(new URL('../lib/store.js', import.meta.url).href, …)`
2. **Logic inside JSX components:** extract it verbatim into a plain module the component
   imports (`lib/rec-map.js`, `lib/ask-context.js`, `app/api/report/[slug]/pdf/evidence.js`),
   then test the module. Components can be server-rendered with `react-dom/server` through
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
| Browser tests (Playwright — **not installed**, KI-13) | UI states, drawer wiring, full journeys |
| Manual production check | The feature works at cernly.ai with real data |

A mocked pass doesn't establish live AI behavior or production state.

## Test index by subsystem

| Subsystem | Files (production-exercising unless noted) |
|---|---|
| Invariants | `architecture-invariants.test.mjs` |
| Scan / analyzers | `phase1-scan-route`, `phase1-coverage`, `insight-evidence-extraction`, `capture-desktop`, `lib/__tests__/stage0–5`, `regressions` · copies: `a11y-element-evidence`, `lib/__tests__/scoring` (KI-25) |
| Findings / recommendations / Action Plan | `finding-rec-architecture`, `group-key-regression`, `fixcard-rec-matching`, `action-plan-category-pills`, `enrichment-evidence-regression` · copies: `action-plan-dedup`, `lib/__tests__/recommendations`, `items-persistence` (KI-25) |
| Guided Fix / guidance | `guide-plan-regression`, `guidance-truncation-regression`, `guidance-generate-regression`, `guidance-runtime`, `guided-fix-evidence-regression`, `guided-fix-rec-identity` (+ structural guards), `static-guidance-evidence`, `p3-p4-regressions`, `investigations/lcp-breakdown-repro` (characterization) |
| Ask | `ask-api-resilience`, `chip-context-regression`, `phase2-evidence-ask` · copies/greps: `image-delivery-chip-regression`, `implementation-pass1` (KI-25) |
| Access / auth / verification | `phase1-access`, `phase1-verification`, `verify-derive-status`, `phase1-store` · greps: `release1-auth-regression`, `release1-runtime-auth` (KI-25) |
| Summary / assessment / platform / vision / dependency | `phase2-*`, `ai-pipeline-regression`, `platform-detection` · grep: `ai-summary-token-budget` (KI-25) |
| PDF | `pdf-phase1`, `pdf-phase3-fixes`, `pdf-render-parity`, `pdf-route-evidence` |
| Tooling | `diagnose-guidance-script.test.mjs` |
| Real DB (opt-in) | `ask-quota-integration` |

# Architectural decisions

These decisions were rebuilt from commit messages and code (`main` at `7d293ce`), plus the
Phase 0 review of 2026-11-29. Each entry lists:

- **Decision**, **Why** and **Prevents**
- **Modules:** the production code that implements it
- **Enforced by:** tests that exercise production code. "Gap" means none yet.

If you reverse a decision, record the reversal here, update its tests, and adjust
`docs/known-issues.md`.

Status: **Active** (in force) · **Accepted** (approved, not yet implemented) · **Revised**
(changed by a later review).

---

### ADR-001 — All SQL lives in `lib/store.js`; schema changes are additive · Active
`29a6b93` 2026-10-26 and earlier.
- **Decision:**
  - `ensure*()` functions use `ADD COLUMN IF NOT EXISTS`.
  - Tracked migrations live in `scripts/migrate.js` (001–004).
  - Migrations are **not** run on DigitalOcean deploy.
- **Why:** DO App Platform has no pre-deploy hook.
- **Prevents:** assuming a committed migration is live; scattered SQL.
- **Modules:** `lib/store.js`, `scripts/migrate.js`.
- **Enforced by:** `phase1-store.test.mjs`, `phase2-*-store.test.mjs` (store behavior with `pg`
  mocked). **Gap:** nothing stops SQL outside `store.js`.

### ADR-002 — Verification requires positive evidence · Active
`7727357` 2026-11-02.
- **Decision:** "likely resolved" only when the finding's own check `passed` in a completed
  source analyzer. Missing, failed, manual, informative or errored checks mean
  `unable_to_verify`. Unknown targets never default to resolved.
- **Prevents:** false "fixed" claims.
- **Modules:** `lib/comparison.js`, `lib/verification.js`, analyzer `auditResults`.
- **Enforced by:** `phase1-verification.test.mjs`, `phase1-coverage.test.mjs`,
  `verify-derive-status.test.mjs`.
- **Known gap:** KI-7. Insights that are informative when good can never verify.

### ADR-003 — Resolve the slug to the integer report ID before reading recommendations · Active
`3ebbfd6` 2026-10-26.
- **Decision:** guide-plan, Ask and PDF query `recommendations.report_id` with the integer PK
  from the authorized report.
- **Prevents:** a type error swallowed into an empty rec list, which surfaced as 404s or
  generic guidance.
- **Modules:** `app/api/guide-plan/route.js`, `app/api/ask/route.js`,
  `app/api/report/[slug]/pdf/route.js`.
- **Enforced by:** `pdf-route-evidence.test.mjs` (recs queried with the resolved ID),
  `phase1-access.test.mjs`.

### ADR-004 — Never show unrelated evidence · Active
`b8ae005`, `481bd38` 2026-10-30.
- **Decision:** Guided Fix shows only the selected finding's items. With none, it says so and
  doesn't substitute sibling findings.
- **Prevents:** a CSS finding showing a video file as "affected".
- **Modules:** `app/report/[slug]/GuidedFix.js` (`AffectedElements` filtering).
- **Enforced by:** `guided-fix-evidence-regression.mjs`. Browser: the harness exists
  (`npm run test:browser`); an affected-elements spec is not written yet.

### ADR-005 — Per-finding recs resolve static plans through their parent group · Active
`b8ae005`, `201086f`.
- **Decision:** `FINDING_TO_GROUP` is built from `findingPrefixes`. `buildStaticPlan` retries
  with the parent group when `group_key` is null or self-referencing.
- **Prevents:** the bare fallback for findings that *do* belong to a group.
- **Limitation:** it can't help findings with no group (KI-3).
- **Modules:** `lib/guidance.js`, `lib/static-guidance.js`, `lib/recommendations.js`.
- **Enforced by:** `architecture-invariants.test.mjs` (every grouped finding stored as a
  legacy per-finding rec resolves to a static plan).

### ADR-006 — Truncated AI output is never parsed or cached · Active
`8aa0b60`, `4f98107` 2026-10-30.
- **Decision:**
  - `GUIDANCE_MAX_TOKENS` is 4096.
  - Check `stop_reason: max_tokens` before `JSON.parse`.
  - A guide-plan cache read must not select missing columns.
- **Modules:** `lib/guidance.js`, `app/api/guide-plan/route.js`, `lib/store.js`.
- **Enforced by:** `guidance-truncation-regression.mjs` (real `generateGuidancePlan` and
  handler; mutation-checked: removing the guard fails A and F).
- **Related gap:** KI-16. A static *substitute* is cached after AI failure.

### ADR-007 — Recommendation and finding identities never mix · Active
`2e2c10f` 2026-11-14.
- **Decision:** Action Plan tasks carry a real finding ID or `null`, never a rec fingerprint.
  Ask never receives a rec fingerprint as `findingFingerprintId`. `/api/ask` validates the
  finding before reserving quota.
- **Modules:** `lib/priority-tasks.js`, `lib/ask-context.js`, `app/api/ask/route.js`.
- **Enforced by:** `architecture-invariants.test.mjs`, `chip-context-regression.mjs`,
  `guided-fix-rec-identity.mjs`, `ask-api-resilience.mjs`.

### ADR-008 — Scope comes from `_isRecLevelContext`, not nullness · Active
`e8ca436` 2026-11-14.
- **Decision:** rec-backed tasks set `_isRecLevelContext: true`. Evidence filtering, Ask scope
  and guide-plan `focusIssue` read the flag.
- **Modules:** `lib/priority-tasks.js`, `lib/ask-context.js`, `GuidedFix.js`.
- **Enforced by:** `architecture-invariants.test.mjs`, `chip-context-regression.mjs` (the
  inline copy it replaced had drifted on exactly this rule), `guided-fix-rec-identity.mjs`.

### ADR-009 — Work items are keyed by recommendation · Active
`68e1cef` 2026-11-14.
- **Decision:** status writes use the rec fingerprint. Legacy finding-keyed items are read
  conservatively and never deleted.
- **Modules:** `app/api/work-items`, `ReportClient.js`, `lib/rec-map.js` (`workItemKey`,
  `resolveTaskWorkItem`), `lib/store.js`.
- **Enforced by:** `action-plan-dedup.mjs`, `lib/__tests__/milestone1` (the tally resolves
  status with the cards' `resolveTaskWorkItem`; KI-27 fixed), `guide-progress-db` (Guided Fix
  progress is stored on the rec-keyed work item; KI-26 fixed).

### ADR-010 — Lighthouse insight severity · Revised 2026-11-29
`4dd4a54` 2026-11-05.
- **Original decision:** allow-listed insights with extractable evidence pass the score
  filter, with severity always `info` and `diagnostic: true`.
- **Revision (owner review):** there's **no blanket rule that every Lighthouse insight is
  informational.**
  - Severity is a measurement of the finding.
  - Whether a finding becomes an Action Plan / Guided Fix task is a separate eligibility
    decision, declared per finding ID in the catalog (ADR-019).
  - The allow-list behavior stays as is until Phase 1 replaces it.
- **Modules:** `lib/analyzers/lighthouse.js`, `lib/insight-evidence.js`.
- **Enforced by:** `insight-evidence-extraction.mjs`; characterization of the gap in
  `architecture-invariants.test.mjs` and `investigations/lcp-breakdown-repro.test.mjs`
  (KI-1).

### ADR-011 — Static plans may branch on measured evidence; never assert unmeasured values · Active
`68e1cef`.
- **Modules:** `lib/static-guidance.js`.
- **Enforced by:** `static-guidance-evidence.mjs`.

### ADR-012 — Per-finding recommendations · Active
`ee2aa9b` 2026-10-30.
- **Decision:**
  - Each unmatched critical/warning canonical finding gets a `rec_type: 'finding'` rec, with
    `group_key` null on save and read.
  - These recs are excluded from scan-time AI enrichment; guidance is generated on demand.
  - Migration 003.
- **Consequence:** Lighthouse per-finding recs depend on one AI call (KI-3).
- **Modules:** `lib/recommendations.js`, `lib/store.js`, `app/api/guide-plan/route.js`.
- **Enforced by:** `finding-rec-architecture.mjs`, `group-key-regression.mjs` (store round
  trip with `pg` mocked).

### ADR-013 — One access policy for AI endpoints · Revised 2026-11-29
`7727357` 2026-11-02; revised by owner decision D1, 2026-11-29.
- **Decision:** Ask, Guided Fix and Vision authorize through `lib/report-access.js` before any
  recommendation read, cache read, AI call or write.
  - Ask and Guided Fix: the report owner, or a signed-in viewer of a public report.
  - **Vision: the report owner only.** Viewing a public report does not grant access to
    additional AI-powered analysis. A signed-in non-owner is denied (403) before any AI call
    or annotation write; stored annotations still appear on the public report GET.
- **Why revised:** `1b3d7d8` (2026-11-04) made Vision owner-only deliberately; the original
  ADR and its test still allowed public viewers (KI-20). The owner retained owner-only (D1).
- **Modules:** `lib/report-access.js`, `app/api/ask`, `app/api/guide-plan`, `app/api/vision`.
- **Enforced by:** `phase1-access.test.mjs` ("Vision: signed-in public-report viewer is denied
  before AI or writes (owner-only)").

### ADR-014 — Observed platform evidence is separate from AI site purpose · Active
`7988806`.
- **Modules:** `lib/platform.js`, `lib/guidance.js`, `app/api/ask/route.js`.
- **Enforced by:** `phase2-platform*.test.mjs`, `platform-detection.mjs`.

### ADR-015 — Summary fallback provenance · Active
`2a35bf7`.
- **Modules:** `lib/analyzers/ai.js`, `lib/store.js`.
- **Enforced by:** `phase2-summary*.test.mjs`.

### ADR-016 — Measured dependency evidence end to end · Active
`213a0b9`.
- **Modules:** `lib/lighthouse-evidence.js`, `lib/recommendations.js`, `app/api/ask/route.js`.
- **Enforced by:** `phase2-dependency*.test.mjs`, `phase2-evidence-ask.test.mjs`.

### ADR-017 — The PDF renders through production components · Active
`5dfc4dc` 2026-11-28.
- **Modules:** `app/api/report/[slug]/pdf/*`, `scripts/render-pdf-fixture.cjs`.
- **Enforced by:** `npm run test:pdf` (`pdf-render-parity.mjs`, `pdf-route-evidence.test.mjs`).

### ADR-018 — Tests exercise production code; one harness; registered known failures · Active
Phase 0, 2026-11-29; extended in Step 1 (browser tests).
- **Decision:**
  - Regression tests import production modules. Only I/O is mocked: Clerk, `pg`, `fetch`,
    module boundaries via `node:test` module mocks.
  - When logic lives inside a JSX component, extract it verbatim into a plain module the
    component imports, e.g. `lib/rec-map.js`, `lib/ask-context.js`, `lib/guided-fix-context.js`
    and `lib/fix-status.js`.
  - Source-text checks are allowed only as clearly labelled structural guards (removed
    workarounds stay removed), never as behavior coverage.
  - `npm test` (`scripts/run-tests.mjs`) runs every file with a fixed environment and compares
    results test-by-test against `__tests__/known-failures.json`. New failures and unexpected
    passes both fail the run.
  - Tests are never weakened to pass. Fixtures that contradict an external contract are
    corrected; assertions encoding a superseded product decision are registered with a
    diagnosis for owner review.
- **Why:** seven Guided Fix/Ask tests and the PDF fixture passed while production regressed.
  - **Rendered UI behaviour is tested in a browser** (Step 1, 2026-11-29). The Playwright
    suite (`__tests__/browser/`) bundles the production `ReportClient` and `GuidedFix`,
    stubs only `next/*` and Clerk, and answers `/api/*` from fixtures built by production
    code. `npm run test:browser` is required: it fails when the browser is unavailable or
    any test is skipped, and `npm test` states on every run that browser tests were not
    part of it. Source greps of components are replaced by browser assertions, not kept.
- **Why:** seven Guided Fix/Ask tests and the PDF fixture passed while production regressed.
  Step 1 found eleven more copies or greps (KI-25); converting them exposed KI-26 (Guided
  Fix progress never persisted) and KI-27, which the copies had hidden.
- **Modules:** `scripts/run-tests.mjs`, `scripts/run-browser-tests.mjs`,
  `__tests__/helpers/pg-mock.mjs`, `__tests__/browser/harness/`, `playwright.config.mjs`.
- **Enforced by:** the harnesses themselves (registry self-check and the browser skip/not-run
  failure modes verified on 2026-11-29).

### ADR-023 — Coverage copy is shared; nothing assessed is never an assessment · Active
Owner decision D2, 2026-11-29.
- **Decision:** One module, `lib/coverage-copy.js`, owns the category labels (Performance, SEO,
  Security, Accessibility) and the limitations sentences used by the assessment
  (`buildCoverageSummary`), the deterministic summary fallback, the report overview banner, the
  score-tile notice and the PDF cover. When no category completes, no AI summary or assessment
  is generated and every consumer shows "None of the four assessment categories could be
  completed…". A stored assessment on such a report (older scans) is not displayed. Reports
  without per-category statuses are never treated as "nothing assessed".
- **Action Plan amendment (owner, 2026-11-30):** when `noCategoryCompleted()` is true the
  Action Plan is **unavailable**, in the report and the PDF alike: no "Action plan is ready"
  banner, no task-count badge, no "No critical issues found", no stored recommendations, no
  next-step sequence, no "Action Plan #n" references on PDF findings and no finding-based Ask
  suggestions. The unavailable state explains that
  insufficient data was collected and offers the existing Re-scan entry point (PDF: "Run a new
  scan"). Partial scans and reports without statuses keep their Action Plan unchanged.
- **Not decided here:** whether such scans are saved or counted (KI-29).
- **Modules:** `lib/coverage-copy.js`, `lib/analyzers/ai.js`, `ReportClient.js`, PDF `CoverPage.js`,
  `ActionPlanPage.js`, `NextStepsPage.js`, `FindingsPage.js` (cross-references only).
- **Enforced by:** `coverage-copy.test.mjs`, `lib/__tests__/stage2`, `pdf-render-parity`,
  browser `report-ui.spec.mjs` (Coverage limitations).

### ADR-024 — Fallback guidance is cached with a failure marker and retried · Active
Step 2 PR 2, 2026-11-29 (KI-16; owner decision D9). Amends ADR-006.
- **Decision:** A standard plan produced because AI failed is cached *with* a marker
  (`aiStatus: 'failed'`, failure class, reason code, attempts, `retryAfter`) and regenerated
  after a cooldown or on user Retry. Valid personalised guidance is never replaced by a
  fallback; the guard is in the write statement itself. Writes are atomic per persona.
  Generation is deduplicated in-process and across instances (row lease). A failed DB
  operation (cache read, lease claim) or a lease still held after the wait is never permission
  to generate: the standard plan is served uncached with no AI call (review amendment,
  2026-11-30). Lease ownership is a per-request token checked atomically in the
  release and write statements, so an expired holder cannot release or write through a
  lease another request took over (second amendment, 2026-11-30). Cache identity
  (`personaKey`, `planFingerprint`) is unchanged, so existing plans stay valid; legacy
  static entries get one controlled retry and keep their content if it fails.
- **Why:** a 30-second outage previously pinned standard guidance until the rec changed.
- **Provisional:** cooldown values pending D7 live diagnostics.
- **Modules:** `lib/guidance-cache.js` (policy), `lib/store.js` (`setGuidancePlanEntry`,
  `claimGuidanceGeneration`, `releaseGuidanceGeneration`), `app/api/guide-plan/route.js`,
  `GuidedFix.js` (Retry sends `retry: true`; "Try personalising again").
- **Enforced by:** `lib/__tests__/guidance-cache`, `guidance-cache-route`,
  `guidance-cache-db` (real PostgreSQL, `--with-db`), `guidance-truncation-regression`,
  browser `guided-fix.spec.mjs`.

### ADR-025 — No usable answer, no charge; failures are never answers · Active
Step 2 PR 3, 2026-11-29 (KI-18; owner decisions D6, D8).
- **Decision:** `/api/ask` reserves one slot atomically before the model call and releases it
  when no usable answer is delivered — once per request, on the month charged
  (`releaseAskSlot`; `lib/ask-allowance.js` state machine). Temporary AI failures return 503;
  provider rejections and unexpected errors 500; auth/validation/allowance keep 401/400/422/429.
  No failure is returned as `answer`, shown as an assistant answer, or sent back as context.
- **Not changed:** quota fail-open when the store is unavailable (KI-31).
- **Modules:** `lib/store.js`, `lib/ask-allowance.js`, `app/api/ask/route.js`,
  `lib/ask-context.js` (`interpretAskResponse`, `askHistory`), `ReportClient.js`, `GuidedFix.js`.
- **Enforced by:** `lib/__tests__/ask-allowance` (idempotency incl. 50 concurrent cleanup calls),
  `release1-runtime-auth`, `ask-api-resilience`, `lib/__tests__/ask-client-failures`,
  `ask-allowance-db` (real PostgreSQL), browser `report-ui` (Ask failures), `guided-fix`.

### ADR-019 — Finding catalog: severity separate from remediation eligibility · Accepted (Phase 1)
Owner review 2026-11-29.
- **Decision:**
  - One catalog entry per finding ID. Severity is separate from remediation eligibility.
  - **Unknown IDs never become Action Plan tasks automatically.** Their analyzer results stay
    available as unclassified evidence.
  - **Historical Lighthouse mappings are preserved.**
  - Verification strategy is declared per ID: check-based, measured improvement,
    threshold-based, or manual.
  - The catalog must cover every finding the analyzers currently emit, not only the
    Lighthouse IDs in KI-3.
- **Plan:** `docs/phase1-plan.md` old step 2.
- **Enforced by (planned):** a catalog exhaustiveness test against
  `__tests__/fixtures/lighthouse-13.6-performance-audits.json` and `analyzerChecks()`.

### ADR-020 — LCP is a measured outcome; its causes map to existing remediations · Accepted (Phase 1)
Owner review 2026-11-29.
- **Decision:**
  - Extract the full LCP phase evidence and the LCP element.
  - Don't create a remediation task that duplicates an existing one (server-performance,
    request-chain, image-optimization, render-blocking, resource-efficiency).
  - Don't assume the longest phase is the biggest opportunity. Use measurements and
    supporting evidence.
- **Plan:** `docs/phase1-plan.md` old step 3.

### ADR-021 — Explicit guidance availability; no Verify without instructions · Accepted (Phase 1)
Owner review 2026-11-29.
- **Decision:**
  - The guide-plan API reports `ai`, `static` or `unavailable`, with a reason class:
    retryable generation failure, unsupported finding, or insufficient evidence.
  - Personalized guidance is distinguished from standard guidance.
  - Continue to Verify requires usable instructions.
  - No Guided Fix for standalone diagnostic or metric findings, while explanation and Ask
    entry points stay.
  - Allowance consumption on failed generation is reviewed (KI-18).
  - Verification outcomes are honest when automated verification isn't possible.
- **Plan:** `docs/phase1-plan.md` old step 4.

### ADR-022 — Historical reports: read-time classification without destructive change · Accepted (Phase 1)
Owner review 2026-11-29.
- **Decision:** read-time classification is allowed. Unrestricted regrouping of stored
  recommendations is not. Preserve stored:
  - measurements
  - finding and recommendation identities
  - progress and saved guidance
  - conversation context

  No backfill, identity migration or destructive change without explicit approval. Report,
  Action Plan, Guided Fix, Ask and PDF must stay consistent.
- **Plan:** `docs/phase1-plan.md` old step 5.

---

## Principle behind recurring regressions

Most earlier Guided Fix fixes had tests that re-implemented the logic they checked. In
Phase 0, two of those copies had already drifted from production
(`chip-context-regression`: ADR-008 scope; `ask-api-resilience`: model list), and two
"pre-existing failures" were harness errors. ADR-018 is the response.

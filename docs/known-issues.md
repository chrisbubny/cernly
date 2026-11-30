# Known issues and technical debt

This lists open defects, discrepancies and debt. Entries are verified against `main` at
`7d293ce`, plus the Phase 0 / Step 1 branch where noted (2026-11-29), and each one says how. When
you fix one, remove its row and its `__tests__/known-failures.json` entry, if any, and name
the regression test in the commit.

Severity: **P1** = users get wrong or empty output · **P2** = misleading or degraded ·
**P3** = debt or test hygiene. "Char. test" means a characterization test that pins the
current behavior. Flip its assertion when the fix lands.

## Guided Fix and findings (investigations/2026-11-29)

| ID | P | Issue | Verified by |
|---|---|---|---|
| KI-1 | P1 | Failing Lighthouse insights outside the allow-lists score 0 and are labelled `critical`, whether or not they're remediable on their own. Affected: `lcp-breakdown`, `lcp-discovery`, `document-latency`, `cls-culprits`, `duplicated-javascript`, `legacy-javascript`, `modern-http`, `viewport`. Severity and remediation eligibility aren't separated (see ADR-019). | Lighthouse 13.6 source; char. tests `investigations/lcp-breakdown-repro`, `architecture-invariants` |
| KI-2 | P1 | Lighthouse `list` and `checklist` details are discarded, except `forced-reflow-insight`. That loses LCP phase timings, the LCP element, the LCP discovery and document-latency checklists, and CLS culprits. `totalDetected` then counts detail blocks, not affected items. | char. test `lcp-breakdown-repro` |
| KI-3 | P1 | 16 Lighthouse IDs become template-less per-finding recs with no actions and often no evidence. Any AI failure leaves Guided Fix with no instructions, and Retry or a rescan reproduces it. | char. tests `lcp-breakdown-repro`, `architecture-invariants`; `scripts/finding-coverage.mjs` |
| KI-4 | P1 | Guided Fix collapses an HTTP error, a bare fallback, an unknown body and a network error into one message, and Continue to Verify stays enabled with no instructions. | `GuidedFix.js` (`canContinue`, planStatus mapping); browser char. tests `guided-fix.spec.mjs` |
| KI-5 | P2 | A successful AI plan for an evidence-less rec is generic but labelled "AI-personalised guidance". | repro prompt capture |
| KI-6 | P2 | The fallback action list renders `action.description`, but actions store `detail`. | `GuidedFix.js` vs `buildBaseRecommendations`; browser char. test `guided-fix.spec.mjs` |
| KI-7 | P2 | Insights that turn `informative` when good, such as `lcp-breakdown-insight`, can never verify as resolved. They become `unavailable`, which gives `unable_to_verify`. | `lighthouse.js` `auditResults`, `comparison.js` |
| KI-9 | P2 | Metric audits (LCP, FCP, Speed Index, interactive, max-potential-fid) become standalone per-finding Action Plan tasks with Guided Fix, although they're outcomes, not fixes. | `scripts/finding-coverage.mjs` |
| KI-10 | P3 | 25 group prefixes name audits Lighthouse 13.6 doesn't emit in Performance. These are all `lh:` accessibility prefixes plus legacy Performance audits; keep them for historical reports. `image-optimization` has one live prefix. | char. test `architecture-invariants` |
| KI-11 | P3 | The accessibility score's fallback to `lhData.accessibility` can never fire, because PSI is never asked for the accessibility category. | `architecture-invariants` (Performance-only request) |
| KI-26 | P1 | **New in Step 1.** Guided Fix progress has never persisted or restored (since Release 1, `29a6b93`). `GuidedFix.js` PATCHes `/api/work-items` with `{ id, guide_progress }`, but the route requires `recFingerprint`, `pageUrl` and `guideProgress` and returns 400 (nothing stored). On reopen, GuidedFix reads `workItem.guide_progress`, but GET returns `guideProgress`, so saved progress is never applied. | char. tests `work-items-progress-contract` (real route + store), browser `guided-fix.spec.mjs` (request body captured; reopen starts at Understand) |
| KI-27 | P2 | **New in Step 1.** The Action plan status tally (`lib/fix-status.js` `tallyActionPlanStatuses`) looks up work items by the task's finding fingerprint, but rec-backed tasks store status under the rec fingerprint (ADR-009). Their status is tallied as Open while the card itself shows it correctly. Related: the `?rec=` deep link highlights a card only when the value equals the task's finding fingerprint; a group rec fingerprint highlights nothing (no producer of `?rec=` links exists in the app today). | char. tests `milestone1` (KI-27), browser `report-ui.spec.mjs` (`?rec=` current behaviour) |

**Unconfirmed in production:** which AI failure produces the screenshot state
(investigations §1.4). Run `npm run test:guidance-live` with the production key, or check
the `reason` field of the `/api/guide-plan` response. In DigitalOcean Runtime Logs, compare
`[guidance] ai_success` with `[guidance] using static fallback`. Since Step 2 PR 2 the
response also carries `aiStatus` and `reasonCode`, and cached fallbacks are retried after a
cooldown (ADR-024), so a past outage no longer pins standard guidance.

## Security and logging

KI-17 (raw error text in `_debug`) and KI-24 (model output and provider bodies in logs)
were fixed in Step 2 PR 1 (`fix/ai-error-privacy`); see CLAUDE.md §9.

KI-30 (public `GET /api/admin/migrate` accepting a secret committed to this public
repository) was fixed by removing the endpoint — security PR #11
(`security/remove-admin-migrate`, merged into this stack's base). Schema changes go
through `npm run migrate` only; migration 005 now owns the two columns the endpoint
used to add. The old value remains in git history and must be treated as exposed:
rotation and log review are outside the repository (see PR #11). Guarded by
`http-migration-endpoints-removed` and, on real PostgreSQL, `migrate-db`.

KI-34 (`GET /api/init-db`: HTTP DDL behind a query-string secret, raw DB errors
returned) was fixed in the same PR by removing the endpoint. Migration
`000_baseline_schema` now creates everything it did, so `npm run migrate` alone
initialises a fresh database (production order and steps:
`docs/runbooks/production-migrations.md`).

KI-35 (found in release visual QA, 2026-11-30; pre-existing on `main`): the standard-guidance
builder crashed when a recommendation's `evidence` was `null` (`sub()` in
`lib/static-guidance.js` defaulted only `undefined`), so an AI outage on e.g. `seo-meta`
produced a 500 instead of standard guidance. Fixed in Step 2 PR 2: placeholders read
"[not measured in this scan]". Guarded by `guidance-cache-route` (AI outage and DB-failure
paths on a production-built rec with `evidence: null`).

## Product and contract discrepancies

| ID | P | Issue | Verified by |
|---|---|---|---|
| KI-15 | P3 | There are two Ask scope rules. The report drawer (`buildAskDrawerContext`) forwards `findingFingerprintId` unless `_isRecLevelContext`. The Guided Fix inline Ask (`guidedFixAskFindingScope`) also refuses an ID equal to the rec fingerprint. Both are in `lib/ask-context.js`. | `chip-context-regression`, `guided-fix-rec-identity` |
| KI-29 | P2 | **New in D2.** A scan in which no category completes is treated as a normal scan: the report is saved, it counts toward the monthly scan limit (`getMonthlyScansCount` counts every saved report) and `assessment_status` becomes `failed` rather than "not assessed". D2 stops it being *presented* as an assessment (no AI summary or assessment is generated; the overview and PDF state that nothing was assessed). Whether such a scan should be saved, counted or shown as a report is a scan-lifecycle decision for the owner. | `app/api/analyze/route.js` (saveReport has no completion check), `lib/store.js` `getMonthlyScansCount` |
| KI-31 | P2 | **Registered in Step 2 PR 3 (behaviour unchanged — owner decision).** When `reserveAskSlot` throws (quota store unavailable), `/api/ask` **fails open**: the question is answered without a quota check or charge. Logged as `reserveAskSlot DB error — proceeding without quota check (KI-31)` and `quota_slot=unmetered`. Before PR 3 this path was logged as `quota_slot=consumed`. Changing it is a billing decision. | `release1-runtime-auth` ("fails open (KI-31)") |
| KI-32 | P3 | **New in Step 2 PR 3.** The Ask drawer sends the current question twice to the model: inside `messages` (its history includes the just-typed question) and as `question`, which the route appends again. The Guided Fix inline Ask sends history without it. Not changed (affects prompts; separate change). | `ReportClient.js` `send()` vs `GuidedFix.js` `sendChatMessage`; `app/api/ask/route.js` priorMessages |

## Tests and tooling

| ID | P | Issue |
|---|---|---|
| KI-28 | P3 | **New in Step 1; triaged in D2.** Nine test files outside the KI-25 set still read source text. Triage — **legitimate structural guards** (keep, labelled): `pdf-render-parity` §1 (route and fixture generator require the same ReportPDF; ADR-017), `guided-fix-rec-identity` S1 (removed workarounds stay removed). **Should exercise runtime** (convert in a later, separately approved test PR — not this initiative): `enrichment-evidence-regression` (enrichment prompt → capture the request), `guidance-runtime` (parses RECOMMENDATION_GROUPS/STATIC_PLANS from source → import them), `guided-fix-evidence-regression` (GuidedFix metric gating → browser), `guided-fix-rec-identity` S2–S4 (drawer wiring → browser), `finding-rec-architecture` (store/route SQL strings → pg mock / handler), `lib/__tests__/regressions` (analyzer regex text → run the analyzers on HTML), `stage0` (tryScanLock SQL → pg mock; the route order is already runtime-covered by `release1-runtime-auth`), `stage1` (enrichment field mapping and DDL strings → runtime). |
| KI-14 | P3 | `npm run build` can't complete in the cloud sandbox because Google Fonts is blocked. A mocked-font build checks compilation only; DigitalOcean does the first real build. |

### Test baseline (2026-11-29, D2 branch)

`npm test` → **63 files · 63 pass · 0 known fail · 0 new fail · 0 unexpected pass** (Node 22.23.4).
`npm run test:browser` → **33 tests · 33 passed · 0 failed · 0 skipped** (Playwright 1.63.0, Chromium).

(Figures from the D2 branch, `fix/d2-coverage-copy`.) KI-23 resolved by D2: the owner
revised the coverage copy and the `stage2` assertions now assert it. Resolved in Step 1:
KI-25 (the eleven copied/grepped tests now run production code; KI-19 and KI-22 were
their symptoms), KI-20 (D1: Vision stays owner-only, ADR-013 revised), KI-21 (D3: the
dependency test targets the `request-chain` group rec) and KI-13 (Playwright installed;
`npm run test:browser`). Resolved in Phase 0: KI-12 and KI-8. See `docs/testing.md` and
ADR-018.

Corrections to earlier records:
- `ai-pipeline-regression` and `guidance-generate-regression` were recorded as failing on
  2026-11-28. They pass in the documented environment; the old batch runner omitted the
  fake key.
- `milestone1`, `stage2` and `capture-desktop` (in `lib/__tests__/` and `__tests__/`) were
  never run by that runner. The first two were already failing.
- `lib/__tests__/stage2` assessment tests failed because the fixture omitted
  `type: 'text'`, which the real Anthropic API always sends. The fixture is corrected, and
  `runAssessment` passes with real response shapes.

## Documentation discrepancies corrected 2026-11-29

- **Fingerprint examples.** CLAUDE.md gave `performance-font-display` and
  `lh:font-display`. The real ones are group keys such as `js-overhead` and finding IDs such
  as `lh:font-display-insight`.
- **Guidance cache key.** It isn't `(recFingerprint, userId, persona, planFingerprint)`; see
  guided-fix.md §6.
- **Migrations.** `scripts/migrate.js` defines 001–004. Production application of 003/004 is
  **unverified**, so check `schema_migrations`. Saving recommendations requires 003.

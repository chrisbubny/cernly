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
| KI-16 | P2 | **New in Phase 0.** When AI fails for a group rec (timeout, 529, truncation), the static substitute is cached under the current `planFingerprint`. Later requests get it from cache even after AI recovers. So "AI personalisation unavailable" persists per user and report until the rec or prompt version changes. | char. test `guidance-truncation-regression` |
| KI-18 | P2 | **New in Phase 0.** `/api/ask` reserves an Ask slot before generation and never releases it, so an answer where every model failed (or an empty answer) still consumes allowance. The store has no release path. Guide-plan has no allowance. Approved fix direction: D6 (Step 2 plan). | char. tests `ask-api-resilience`, `release1-runtime-auth` |
| KI-26 | P1 | **New in Step 1.** Guided Fix progress has never persisted or restored (since Release 1, `29a6b93`). `GuidedFix.js` PATCHes `/api/work-items` with `{ id, guide_progress }`, but the route requires `recFingerprint`, `pageUrl` and `guideProgress` and returns 400 (nothing stored). On reopen, GuidedFix reads `workItem.guide_progress`, but GET returns `guideProgress`, so saved progress is never applied. | char. tests `work-items-progress-contract` (real route + store), browser `guided-fix.spec.mjs` (request body captured; reopen starts at Understand) |
| KI-27 | P2 | **New in Step 1.** The Action plan status tally (`lib/fix-status.js` `tallyActionPlanStatuses`) looks up work items by the task's finding fingerprint, but rec-backed tasks store status under the rec fingerprint (ADR-009). Their status is tallied as Open while the card itself shows it correctly. Related: the `?rec=` deep link highlights a card only when the value equals the task's finding fingerprint; a group rec fingerprint highlights nothing (no producer of `?rec=` links exists in the app today). | char. tests `milestone1` (KI-27), browser `report-ui.spec.mjs` (`?rec=` current behaviour) |

**Unconfirmed in production:** which AI failure produces the screenshot state
(investigations §1.4). Run `npm run test:guidance-live` with the production key, or check
the `reason` field of the `/api/guide-plan` response. In DigitalOcean Runtime Logs, compare
`[guidance] ai_success` with `[guidance] using static fallback`. KI-16 means cached static
plans can outlive an outage.

## Security and logging

| ID | P | Issue | Verified by |
|---|---|---|---|
| KI-17 | P2 | **New in Phase 0.** `/api/ask` returns raw error text to the browser: `_debug.lastErr` holds the last network/model error message, and `_debug.error` (`unexpected_error`) holds `e.message`. CLAUDE.md §9 forbids exception text in `_debug`. | char. test `ask-api-resilience` |
| KI-24 | P2 | **New in Phase 0.** AI output is partly logged: `lib/guidance.js` logs the first 200 chars of model output on JSON parse failure, and `runAssessment` logs a `raw_preview`. That conflicts with the standing rule never to log AI responses. | `lib/guidance.js` l.676, `lib/analyzers/ai.js` |

## Product and contract discrepancies

| ID | P | Issue | Verified by |
|---|---|---|---|
| KI-15 | P3 | There are two Ask scope rules. The report drawer (`buildAskDrawerContext`) forwards `findingFingerprintId` unless `_isRecLevelContext`. The Guided Fix inline Ask (`guidedFixAskFindingScope`) also refuses an ID equal to the rec fingerprint. Both are in `lib/ask-context.js`. | `chip-context-regression`, `guided-fix-rec-identity` |

## Tests and tooling

| ID | P | Issue |
|---|---|---|
| KI-28 | P3 | **New in Step 1.** Nine test files outside the KI-25 set still read source text: `enrichment-evidence-regression`, `finding-rec-architecture`, `guidance-runtime`, `guided-fix-evidence-regression`, `guided-fix-rec-identity` (labelled structural guards), `pdf-render-parity` (ADR-017 parity guard), `lib/__tests__/regressions`, `stage0`, `stage1`. Each needs triage: keep as a labelled structural guard, or convert to production/browser coverage. Not in the approved Step 1 scope. |
| KI-14 | P3 | `npm run build` can't complete in the cloud sandbox because Google Fonts is blocked. A mocked-font build checks compilation only; DigitalOcean does the first real build. |
| KI-23 | P3 | `stage2`: the limitations assertions target copy that never existed in the repository ("audit could", "do not", lowercase area names). Production `buildCoverageSummary` wording is unchanged since `29a6b93`. Grammar agreement holds; the 4-area sentence reads "Performance and Seo and Security and Accessibility". **Owner copy review pending (D2)** — exact wording in `docs/phase1-plan.md` §D2. | known failure `lib/__tests__/stage2.test.mjs` |

### Test baseline (2026-11-29, Step 1 branch)

`npm test` → **62 files · 61 pass · 1 known fail · 0 new fail · 0 unexpected pass** (Node 22.23.4).
`npm run test:browser` → **30 tests · 30 passed · 0 failed · 0 skipped** (Playwright 1.63.0, Chromium).

The one known failure is KI-23 (`stage2`, copy decision D2). Resolved in Step 1:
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

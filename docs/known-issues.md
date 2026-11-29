# Known issues and technical debt

This lists open defects, discrepancies and debt. Entries are verified against `main` at
`7d293ce`, plus the Phase 0 branch where noted (2026-11-29), and each one says how. When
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
| KI-4 | P1 | Guided Fix collapses an HTTP error, a bare fallback, an unknown body and a network error into one message, and Continue to Verify stays enabled with no instructions. | `GuidedFix.js` (`canContinue`, planStatus mapping); browser coverage pending (KI-13) |
| KI-5 | P2 | A successful AI plan for an evidence-less rec is generic but labelled "AI-personalised guidance". | repro prompt capture |
| KI-6 | P2 | The fallback action list renders `action.description`, but actions store `detail`. | `GuidedFix.js` vs `buildBaseRecommendations` |
| KI-7 | P2 | Insights that turn `informative` when good, such as `lcp-breakdown-insight`, can never verify as resolved. They become `unavailable`, which gives `unable_to_verify`. | `lighthouse.js` `auditResults`, `comparison.js` |
| KI-9 | P2 | Metric audits (LCP, FCP, Speed Index, interactive, max-potential-fid) become standalone per-finding Action Plan tasks with Guided Fix, although they're outcomes, not fixes. | `scripts/finding-coverage.mjs` |
| KI-10 | P3 | 25 group prefixes name audits Lighthouse 13.6 doesn't emit in Performance. These are all `lh:` accessibility prefixes plus legacy Performance audits; keep them for historical reports. `image-optimization` has one live prefix. | char. test `architecture-invariants` |
| KI-11 | P3 | The accessibility score's fallback to `lhData.accessibility` can never fire, because PSI is never asked for the accessibility category. | `architecture-invariants` (Performance-only request) |
| KI-16 | P2 | **New in Phase 0.** When AI fails for a group rec (timeout, 529, truncation), the static substitute is cached under the current `planFingerprint`. Later requests get it from cache even after AI recovers. So "AI personalisation unavailable" persists per user and report until the rec or prompt version changes. | char. test `guidance-truncation-regression` |
| KI-18 | P2 | **New in Phase 0.** `/api/ask` reserves an Ask slot before generation and never releases it, so an answer where every model failed still consumes allowance. Guide-plan has no allowance. | char. test `ask-api-resilience` |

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
| KI-20 | P2 | **Decision needed.** `/api/vision` is owner-only since `1b3d7d8` (2026-11-04), but the Phase 1 contract (ADR-013, `docs/architecture.md`) allows signed-in viewers of public reports. | known failure `phase1-access.test.mjs` |

## Tests and tooling

| ID | P | Issue |
|---|---|---|
| KI-25 | P2 | **New in Phase 0.** Eleven more tests copy production logic or grep source instead of importing it (KI-8 covered only the seven named in the investigation). **Inline copies:** `lib/__tests__/recommendations.test.mjs` (has its own `RECOMMENDATION_GROUPS`, `groupIssues`, `calcPriority`, `buildBaseRecommendations`), `lib/__tests__/scoring.test.mjs` (`normalizeScore` … `assignIssueFingerprintIds`), `items-persistence`, `a11y-element-evidence`, `action-plan-dedup` (`buildRecMap`, `resolveWorkItem`), `image-delivery-chip-regression` (drawer context, POST body, focus blocks). **Source greps:** `ai-summary-token-budget`, `release1-auth-regression`, `release1-runtime-auth`, `implementation-pass1` (KI-19), `lib/__tests__/milestone1` (KI-22). Planned: Phase 1 step 1 (`docs/phase1-plan.md`). |
| KI-13 | P3 | Playwright isn't installed, so there's no browser coverage of Guided Fix states or drawer wiring. `guided-fix-rec-identity` keeps labelled structural guards until then. |
| KI-14 | P3 | `npm run build` can't complete in the cloud sandbox because Google Fonts is blocked. A mocked-font build checks compilation only; DigitalOcean does the first real build. |
| KI-19 | P3 | `implementation-pass1`: a stale source marker. The prompt order is intact; the test needs converting to a handler-level prompt assertion. |
| KI-21 | P3 | `phase2-dependency`: the test looks up a per-finding rec for `network-dependency-tree-insight`, which `201086f` grouped into `request-chain`. Its evidence assertions should target the group rec. |
| KI-22 | P3 | `milestone1`: a stale source grep. The impact-text chain now lives on `displayRec`, and behavior appears intact. It needs a rendered-component test. |
| KI-23 | P3 | `stage2`: the limitations assertions target superseded copy ("audit could", "do not"). Grammar agreement still holds; updating expected copy is a product decision. |

### Test baseline (2026-11-29, Phase 0 branch)

`npm test` → **61 files · 56 pass · 5 known fail · 0 new fail** (Node 22.23.4).

The known failures (KI-19 to KI-23) fail identically on `main` @ `7d293ce`, with
diagnoses in `__tests__/known-failures.json`. Resolved in Phase 0: KI-12 (no single test
command) and KI-8 (the seven named tests copying production logic). See `docs/testing.md`
and ADR-018. KI-25 covers the remaining copies.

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

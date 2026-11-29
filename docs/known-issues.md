# Known issues and technical debt

These are open defects, discrepancies and debt, verified against `main` at `7d293ce`
(2026-11-29) unless noted. Each entry says how it was verified. When you fix one, remove it
here and reference its regression test in the commit.

Severity: **P1** = users get wrong or empty output · **P2** = misleading or degraded ·
**P3** = debt or test hygiene.

## Guided Fix and findings (investigations/2026-11-29)

| ID | P | Issue | Verified by |
|---|---|---|---|
| KI-1 | P1 | Failing Lighthouse insights outside the insight allow-lists score 0 and are labelled `critical`: `lcp-breakdown`, `lcp-discovery`, `document-latency`, `cls-culprits`, `duplicated-javascript`, `legacy-javascript`, `modern-http`, `viewport`. That breaks ADR-010 and puts diagnostics at the top of the Action Plan. | Lighthouse 13.6 source; repro test |
| KI-2 | P1 | Lighthouse `list` and `checklist` details are discarded except `forced-reflow-insight`. LCP phase timings, the LCP element, LCP discovery checklist, document-latency checklist and CLS culprits are lost. `totalDetected` then counts detail blocks, not affected items. | repro test |
| KI-3 | P1 | Lighthouse per-finding recs have no actions, no template, and often no evidence. Any AI failure leaves Guided Fix with no instructions, and Retry or a rescan reproduces it. Code comments call this "extremely rare". | repro test (529, timeout, truncation, thinking-only) |
| KI-4 | P1 | Guided Fix collapses HTTP error, bare fallback, unknown body and network error into one message, and Continue to Verify stays enabled with no instructions. | `GuidedFix.js` (`canContinue`, planStatus mapping) |
| KI-5 | P2 | A successful AI plan for an evidence-less rec is generic but labelled "AI-personalised guidance". | repro prompt capture |
| KI-6 | P2 | The fallback action list renders `action.description`; actions store `detail`. | `GuidedFix.js` vs `buildBaseRecommendations` |
| KI-7 | P2 | Insights that turn `informative` when good (e.g. `lcp-breakdown-insight`) can never verify as resolved. They become `unavailable`, which yields `unable_to_verify`. | `lighthouse.js` `auditResults`, `comparison.js` |
| KI-9 | P2 | Metric audits (LCP, FCP, Speed Index, interactive, max-potential-fid) become standalone per-finding Action Plan tasks with Guided Fix, although they're outcomes, not fixes. | coverage table in findings-and-recommendations.md |
| KI-10 | P3 | 25 group prefixes name audits Lighthouse 13 doesn't emit in the Performance category (all `lh:` accessibility prefixes, plus `uses-optimized-images`, `render-blocking-resources` and others). `image-optimization` has one live prefix. | prefix vs Lighthouse 13.6 default-config |
| KI-11 | P3 | The accessibility score's fallback to `lhData.accessibility` can't fire, because PSI is never asked for the accessibility category. | `lighthouse.js` params, PSI docs |

**Unconfirmed in production:** which AI failure produces the screenshot state
(investigations §1.4). Check the `reason` field of the `/api/guide-plan` response, and
compare `[guidance] ai_success` vs `[guidance] using static fallback` counts in DO Runtime
Logs.

## Tests and tooling

| ID | P | Issue |
|---|---|---|
| KI-8 | P2 | Seven Guided Fix/Ask regression tests copy production logic or grep source text instead of importing modules: `group-key-regression`, `fixcard-rec-matching`, `chip-context-regression`, `guidance-truncation-regression`, `ask-api-resilience`, `guide-plan-regression`, `guided-fix-rec-identity`. They can pass while production regresses. |
| KI-12 | P3 | There's no single `npm test`. Some files need `ANTHROPIC_API_KEY=sk-test-fake` (documented only in their headers), some need the alias loader, and `.test.mjs` files need `--experimental-test-module-mocks --test`. |
| KI-13 | P3 | Playwright isn't installed. No browser-level coverage of Guided Fix states (CLAUDE.md §8). |
| KI-14 | P3 | `npm run build` can't complete in the cloud sandbox (Google Fonts blocked). A mocked-font build verifies compilation only; DigitalOcean is the first real build. |

### Test status (corrects the 2026-11-28 list)

Run with the documented environment
(`ANTHROPIC_API_KEY=sk-test-fake`, `--import ./lib/__tests__/alias-loader.mjs`):

| Suite | Status on `main` @ `7d293ce` |
|---|---|
| `__tests__/ai-pipeline-regression.mjs` | **passes**. The 11-28 failure came from the runner omitting the fake key. |
| `__tests__/guidance-generate-regression.mjs` | **passes**. Same cause. |
| `__tests__/implementation-pass1.mjs` | fails: "Fabrication prohibition is after existing findings instruction and before CMS tailoring" (prompt-ordering assertion). |
| `npm run test:phase1` #21 | fails: "Vision: signed-in public-report viewer is allowed". |
| `npm run test:phase2` #6 | fails: "Actual Lighthouse output keeps an informative tree after 30 other issues; recommendations preserve its scored evidence". |

The three real failures fail identically on `main` and `feature/pdf-phase1`, and none
touches PDF code. Each needs its own diagnosis.

## Documentation discrepancies corrected 2026-11-29

- **Fingerprint examples.** CLAUDE.md gave `performance-font-display` / `lh:font-display`;
  the real ones are group keys such as `js-overhead` and findings such as
  `lh:font-display-insight`.
- **Guidance cache key.** Not `(recFingerprint, userId, persona, planFingerprint)`; the
  actual structure is in guided-fix.md §6.
- **Migrations.** CLAUDE.md listed 001–002. `scripts/migrate.js` defines 001–004:
  `003_add_rec_type_column` and `004_create_site_preferences`. Production application of
  003/004 is **unverified**: check `schema_migrations`. Saving recommendations requires 003,
  because nothing adds `rec_type` at runtime.

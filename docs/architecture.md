# Architecture

Authoritative description of how Cernly is put together. Consult before changing the scan pipeline, report access, AI features or persistence. Subsystem detail lives in the linked documents; this file owns the request flows and phase contracts.

Related: [findings-and-recommendations.md](findings-and-recommendations.md) · [guided-fix.md](guided-fix.md) · [architectural-decisions.md](architectural-decisions.md) · [known-issues.md](known-issues.md)

## System map

| Layer | Location | Responsibility |
|---|---|---|
| Scan API | `app/api/analyze/route.js` | Auth, plan limits, analyzers, scoring, AI summary, recommendations, persistence, assessment |
| Analyzers | `lib/analyzers/{lighthouse,seo,ssl,a11y,ai}.js` | Produce findings (`issues[]`), per-check `auditResults`, scores |
| Evidence extraction | `lib/insight-evidence.js`, `lib/lighthouse-evidence.js`, `lib/scan-evidence.js` | Bounded element/resource evidence from Lighthouse details |
| Identity | `lib/scoring.js` (`assignIssueFingerprintIds`), `lib/finding-audits.js` | Finding fingerprints, canonical IDs |
| Recommendations | `lib/recommendations.js` | Grouping, per-finding recs, priority, AI enrichment (groups only) |
| Prioritised tasks | `lib/priority-tasks.js` | Action Plan tasks (shared by report UI and PDF) |
| Guidance | `lib/guidance.js`, `lib/static-guidance.js`, `app/api/guide-plan/route.js` | Guided Fix plans (AI → static → unavailable) |
| Ask Cernly | `app/api/ask/route.js` | Report-grounded Q&A |
| Verification | `lib/comparison.js`, `lib/verification.js`, `app/api/work-items` | Rescan comparison and per-task outcomes |
| Access | `lib/report-access.js`, `app/api/report/route.js`, `app/api/report/[slug]/pdf/route.js` | Owner / public / paid gates |
| Persistence | `lib/store.js` only | All SQL |
| Report UI | `app/report/[slug]/ReportClient.js`, `GuidedFix.js` | Findings, Action Plan, Guided Fix drawer, Ask drawer |
| PDF | `app/api/report/[slug]/pdf/` | Server-rendered report via `ReportPDF.js` (the fixture generator renders the same module) |

## External inputs

- **PageSpeed Insights** is called with `strategy=mobile` and **no `category` parameter**, so only the Lighthouse **Performance** category runs (API default, verified 2026-11-29). Lighthouse accessibility/SEO/best-practices audits never reach Cernly. Accessibility and SEO findings come from Cernly's own HTML analyzers.
- Lighthouse version is whatever PSI runs; code comments and tests were verified against **Lighthouse 13.6.0**.

## Scan pipeline (moved from CLAUDE.md §4)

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
       When no category completed, neither AI call is made (ADR-023); the summary is the
       shared nothing-assessed sentence and assessment_status is 'failed' (KI-29).
12. Return { scores, issues, recommendations, reportId, reportSlug, assessment, ... }
```

Stage 2 (`runAssessment`) is awaited synchronously. Total latency includes analyzer time, the slower of Summary/enrichment, persistence, and Assessment. No end-to-end production latency or hosting request-budget guarantee has been established by the mocked regression tests.

**Report access:** `GET /api/report?slug=xxx` (`app/api/report/route.js`)
- Gate: owner OR `isPublic` OR a validated paid Stripe checkout session
- Returns: `{ ...report, recommendations, isOwner }`

**Phase 1 access and verification contract:**
- Ask, Guided Fix, and Vision require sign-in and authorize through `lib/report-access.js`, before recommendation/cache access, AI calls, or annotation writes. Ask and Guided Fix allow the owner or a signed-in viewer of a public report. **Vision is owner-only** (ADR-013, revised 2026-11-29, decision D1): viewing a public report doesn't grant additional AI analysis. Public report GET remains available anonymously, including stored annotations. The validated checkout exception remains limited to report GET.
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

**Recommendation and finding identity** is specified in [findings-and-recommendations.md](findings-and-recommendations.md). (Corrected 2026-11-29: group recommendations use group keys such as `js-overhead`; findings use `lh:<auditId>`, e.g. `lh:font-display-insight`.)

**Finding fingerprint format:** `${source}:${auditId}` — e.g. `lh:font-display`

See `lib/recommendations.js` for `RECOMMENDATION_GROUPS`, grouping logic, and prioritization.

---

## AI architecture (moved from CLAUDE.md §5)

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

#### Responses and allowance (Step 2 PR 3 — D8, KI-18; ADR-025)

| Outcome | HTTP | Body | Allowance |
|---|---|---|---|
| Answer | 200 | `{ answer }` | reserved slot consumed |
| Not signed in / invalid input / finding not in report | 401 / 400 / 422 | `{ error, … }` | never reserved |
| Monthly limit reached | 429 | `{ error: 'ask_limit_reached', message, used, limit }` | not charged |
| No API key configured | 500 | `{ error: 'ai_unconfigured', retryable: false }` | never reserved |
| Every model failed (timeout, network, 429/5xx/529, empty answer) | **503** | `{ error: 'ai_unavailable', message, retryable: true, allowanceReleased, _debug }` | released |
| Provider rejected the request (401/403/other 4xx) | 500 | `{ error: 'ai_request_rejected', retryable: false, allowanceReleased, _debug }` | released |
| Unexpected error | 500 | `{ error: 'ask_failed', retryable: true, allowanceReleased, _debug }`, or a thrown 500 | released |

- No failure is returned as `answer`. Clients show failures as failures (`interpretAskResponse`),
  offer Retry when `retryable`, and say the request didn't count only when
  `allowanceReleased === true`.
- Release is atomic (`releaseAskSlot`: one UPDATE on the charged month, never below zero) and at
  most once per request (`lib/ask-allowance.js`). A retry is a new request with its own slot.
- Failed turns are marked `failed` on the client and excluded from the history sent as model
  context (`askHistory`); the route also drops any turn marked `failed`.
- Quota store unavailable → the request proceeds unmetered (KI-31, unchanged).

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

Specified in [guided-fix.md](guided-fix.md).

### AI Summary and Assessment

`lib/analyzers/ai.js` — `runAiSummary()` and `runAssessment()`. `buildFallback()` used when `ANTHROPIC_API_KEY` is absent.

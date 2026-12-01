# Phase 1 implementation plan

Status: **Step 1 approved (branch `docs/architecture-guidance-investigation`, not merged).
Step 2 approved as five reviewable changes: D2 → PR 1 → PR 2 → PR 3 → KI-26/27. Step 2 is a plan awaiting approval
([step2-ai-reliability-plan.md](step2-ai-reliability-plan.md)). Later steps are approved in
principle only.** Revised 2026-11-29 after the owner's review of Phase 0, which moved
browser testing and AI reliability forward.

Ground rules for every step:
- **One branch and PR per step.** No merge or deploy without review.
- **Before:** read the subsystem doc and run `npm test` and `npm run test:browser`.
- **After:** update the docs, add production-code tests (ADR-018), flip any characterization
  tests the step fixes, and remove the fixed rows from `docs/known-issues.md` and
  `__tests__/known-failures.json`.
- Changes to the scanner, report reads, recommendation identities, verification rules,
  auth, billing/allowance or the schema are marked **⚠ approval** and wait for explicit
  sign-off. Approval in principle of the direction is not approval of these changes.

## Owner requirements (2026-11-29)

1. Attached diagnostic evidence must not automatically inflate recommendation severity.
2. Don't compare estimated bytes, milliseconds and request-chain latency as equivalent
   savings. Avoid double-counting overlapping opportunities.
3. LCP resource priority guidance must fit the actual LCP element type.
4. Measured evidence in a prompt doesn't by itself make guidance personalized; the
   guidance must meaningfully reflect it.
5. Preserve historical measurements, scores, identities, saved guidance, work-item
   progress and conversation context.
6. Never interpret missing historical evidence as a passed check.
7. Keep all report consumers consistent through shared production logic.

The finding catalog is approved in principle, subject to review of the complete
classification table before it is wired into production.

## Decisions

| # | Decision | Outcome |
|---|---|---|
| D1 | Vision for signed-in viewers of public reports | **Owner-only retained.** ADR-013 revised; `phase1-access` asserts the 403 (Step 1) |
| D2 | Coverage-limitations copy | **Decided: revised wording** with canonical labels; nothing-assessed scans not presented as assessments. Implemented on `fix/d2-coverage-copy` (ADR-023); lifecycle questions in KI-29 |
| D3 | `phase2-dependency` target | **Approved.** Asserts the `request-chain` group rec; evidence assertions kept (Step 1) |
| D4 | Playwright | **Approved.** `@playwright/test` 1.63.0 dev dependency; `npm run test:browser` (Step 1) |
| D5 | LCP resource discovery | **Approved in principle:** narrow `lcp-resource-priority` group, guidance dependent on the actual LCP element and the failed checklist items |
| D6 | Ask allowance on failure | **Approved:** release when no usable response is delivered; atomic, idempotent, safe under concurrency and retries. Plan: Step 2 §3 |
| D7 | Live guidance diagnostics | **Pending.** Cooldown defaults are provisional; production AI personalization is not verified |
| D8 | `/api/ask` failure status code | **Approved:** 503 for temporary AI failures; correct codes elsewhere; frontend Retry; failed generations never stored or sent as answers |
| D9 | Retry legacy cached static plans once | **Approved:** controlled retry, usable standard guidance kept, no concurrent duplicate generation |

## Step 1 — Testing foundation · implemented, awaiting review

**Done:**
- The eleven KI-25 files run production code. Two JSX-embedded pieces of logic were
  extracted verbatim, as in Phase 0: `lib/guided-fix-context.js` (from `GuidedFix.js`) and
  `lib/fix-status.js` plus `resolveTaskWorkItem` / `workItemKey` in `lib/rec-map.js` (from
  `ReportClient.js`). No behaviour change; the browser suite renders the result.
- UI behaviour that was grepped from component source (verification banner, Ask drawer
  expand, `?rec=` deep link, next-best-step impact text) is now asserted in the browser.
- D1 and D3 test corrections. KI-19, KI-20, KI-21, KI-22, KI-25 and KI-13 resolved.
- Playwright harness bundling the production `ReportClient`; `npm run test:browser`
  (required; fails when not run or when anything is skipped); `npm test` reports that
  browser tests are not part of it; `npm run test:all` runs both.
- The reported Guided Fix failure is reproduced in the browser through both entry paths,
  with every availability state, persona initialization, Retry, KI-4 and KI-6.

**Found while converting** (characterized, not fixed — fixes need approval):
- **KI-26 (P1):** Guided Fix progress has never persisted or restored.
- **KI-27 (P2):** the Action plan status tally misses rec-keyed work items.
- **KI-28 (P3):** nine further files still read source text (outside the approved eleven).
- One converted assertion changed meaning and is flagged for review: in
  `lib/__tests__/recommendations.test.mjs`, "returns empty array when no issues match any
  group" encoded pre-ADR-012 behaviour (the copy had no per-finding recs). It is now three
  tests: no *group* rec is emitted; an unmatched warning becomes exactly one per-finding
  rec (ADR-012); an unmatched info finding yields nothing.
- The old `release1-runtime-auth` copy of the PDF decision returned 402 for an owner
  without Pro or a session. Production returns 403 `{ purchaseRequired: true }`; the
  route-level test asserts production.

**Baseline:** `npm test` 62 files · 61 pass · 1 known fail (KI-23) · 0 new fail ·
0 unexpected pass. `npm run test:browser` 30 tests · 30 passed · 0 skipped.

### D2 — coverage-limitations wording for review

Production (`buildCoverageSummary`, `lib/analyzers/ai.js`), unchanged in all seven
versions of the file since `29a6b93`:

| Failed audits | Current text |
|---|---|
| 1 (accessibility) | "Accessibility data was unavailable for this scan — treat any conclusions about that area with caution." |
| 2 (security, accessibility) | "Security and Accessibility data were unavailable for this scan — treat any conclusions about those areas with caution." |
| 4 (all) | "Performance and Seo and Security and Accessibility data were unavailable for this scan — treat any conclusions about those areas with caution." |

The `stage2` assertions were added in the same commit and expect wording that never
existed in the repository: lowercase area names (`security`, `accessibility`), the phrase
"do not", and singular "audit could" (not "audits could"). Grammar agreement
(was/were, that area/those areas) holds today. Two possible copy defects in the current
text: "Seo" (not "SEO") and the repeated "and" in lists of three or more.

## Step 2 — AI reliability and privacy · plan awaiting approval

KI-16, KI-17, KI-18 (D6) and KI-24: see
[step2-ai-reliability-plan.md](step2-ai-reliability-plan.md). Three PRs: errors and
logging → transient-failure cooldown → allowance release ⚠.

## Next architectural milestone — not started (gated on the stabilization release)

Owner decision 2026-11-30: do not begin until the security release (#11) and the
stabilization stack (#12, #6–#10) are merged, deployed and verified in production.

The original problem is **still unresolved**: the LCP breakdown finding reaches Guided
Fix with no instructions (KI-3/KI-4/KI-6; `guided-fix.spec` reproduction). The milestone
is, in order: finding catalog → evidence preservation → recommendation eligibility →
deterministic guidance → verification criteria (detailed below as old steps 2–6).

Inputs recorded during release QA (2026-11-30), for this milestone, not fixed now:
- `validatePlan` checks AI guidance only against `rec.evidence`. Measured values that
  live in `supporting_findings` (e.g. image savings) are rejected as "invented", so a
  rec with `evidence: null` can never be personalised with its own measurements.
- A nothing-assessed scan still shows "Your Action plan is ready" and generic Ask
  suggestions (e.g. LCP) above the D2 banner (screenshot 8 of the QA set; relates to
  KI-29).
- The no-template Fix step says actions "are shown below" and then that none were
  captured, with Continue enabled (KI-3, KI-4, KI-6).

## Subsequent steps — each a separate reviewed change

Order per the owner: catalog definition → evidence extraction → recommendation
integration → Guided Fix behaviour → verification → historical normalization. The
sections below are the Phase 0 plan for these; numbering is kept for reference.

## Old step 2 — Finding catalog (ADR-019) · ⚠ approval for wiring

### 2a. Catalog data and tests (non-behavioral)

**Module.** `lib/finding-catalog.js`, one entry per finding ID:

```js
{
  id: 'lh:lcp-breakdown-insight',
  source: 'lighthouse',
  // what the finding is
  kind: 'remediation' | 'evidence-dependent' | 'diagnostic' | 'metric' | 'informational',
  // what it may become: a task, evidence attached to other tasks, or explanation only
  eligibility: 'task' | 'supporting-evidence' | 'explain-only',
  // how severity is set: the analyzer's measured value, or a declared cap
  severityPolicy: 'analyzer' | { cap: 'warning' | 'info' },
  groups: ['…'],                  // recommendation groups, current and historical
  evidence: 'table' | 'lcp-phases' | 'checklist' | 'dependency-tree' | 'html-elements' | null,
  verification: { strategy: 'check-pass' | 'measured-improvement' | 'threshold' | 'manual', metric?, threshold?, minDelta? },
  status: 'live' | 'historical',  // historical = no longer emitted, kept for old reports
}
```

**Coverage:** all 79 currently emittable IDs, from the pinned Lighthouse list and
`analyzerChecks()`, plus every historical prefix in `RECOMMENDATION_GROUPS`, kept with
`status: 'historical'` so old reports keep their mapping.

**Unknown IDs** resolve to `{ kind: 'unclassified', eligibility: 'explain-only' }`. They
stay in `issues` and Findings as **unclassified evidence**, never become Action Plan or
Guided Fix tasks, and are logged once per scan.

**Severity vs eligibility.** Severity stays the analyzer's measurement unless an entry
declares a cap with a reason. There's no blanket insight rule. Example: LCP breakdown can
stay `critical` when LCP is poor, but its eligibility is `supporting-evidence`.

**Verification strategies:**

| Strategy | Meaning |
|---|---|
| `check-pass` | Today's rule (ADR-002) |
| `measured-improvement` | Same metric, same strategy (mobile lab); improvement ≥ `minDelta` with both scans completed |
| `threshold` | The metric crosses a declared threshold, e.g. LCP ≤ 2.5 s lab. Labelled "lab threshold met", not "fixed" |
| `manual` | The user confirms. Stored and shown as self-reported, never as verified |

**Review artifact.** `scripts/finding-coverage.mjs --catalog` prints the proposed entries
as a table for your sign-off before 2b. Proposed classification for the KI-3 IDs:

| IDs | Kind | Eligibility | Verification |
|---|---|---|---|
| `lh:largest-contentful-paint`, `lh:first-contentful-paint`, `lh:speed-index`, `lh:interactive`, `lh:max-potential-fid` | metric | supporting-evidence | threshold |
| `lh:lcp-breakdown-insight` | diagnostic | supporting-evidence | threshold (via LCP); KI-7 removed |
| `lh:lcp-discovery-insight`, `lh:document-latency-insight`, `lh:cls-culprits-insight` | evidence-dependent | depends on D5 / step 3 | check-pass |
| `lh:duplicated-javascript-insight`, `lh:legacy-javascript-insight`, `lh:unminified-javascript` | remediation | task, proposed group `js-overhead` | check-pass |
| `lh:unminified-css` | remediation | task, proposed group `resource-efficiency` | check-pass |
| `lh:modern-http-insight` | remediation | task, proposed group `server-performance` | check-pass |
| `lh:viewport-insight` | remediation | task, proposed group `seo-signals` (alongside `seo:viewport_missing`) | check-pass |
| `lh:bf-cache` | diagnostic | explain-only until its failure-reason evidence is extracted | manual |

**Tests:**
- **Exhaustiveness:** every pinned Lighthouse audit, every `analyzerChecks()` ID and every
  historical prefix has exactly one entry.
- Every `eligibility: 'task'` entry has a static plan.
- The unknown-ID fallback is correct.
- Group membership derived from the catalog equals `RECOMMENDATION_GROUPS`. Keep both until
  2b, then derive groups from the catalog.

### 2b. Wiring · ⚠ approval (analysis behavior)

- **`buildBaseRecommendations`:** per-finding recs only for `eligibility: 'task'` IDs with no
  group. Others attach to their linked recs as supporting evidence (step 3).
- **`buildPriorityTasks`:** ungrouped tasks only for `task` eligibility. Unclassified IDs
  never.
- **`lib/analyzers/lighthouse.js`:** apply `severityPolicy` caps. ⚠ scanner change.
- **Verification:** `lib/verification.js` and `lib/comparison.js` dispatch on strategy.
  ⚠ verification rules.

**Acceptance:**
- **Recommendations:** the characterization tests flip. `lcp-breakdown-repro` shows no
  standalone task, and `architecture-invariants`' KI-3 set becomes the empty set.
- **No group changes:** every grouped ID still maps to the same group.
- **Old reports:** historical reports render the same Action Plan unless step 5 says
  otherwise.

## Old step 3 — LCP evidence and mapping (ADR-020) · ⚠ approval (scanner)

### 3a. Extraction (approved in principle)

Extend `lib/insight-evidence.js` with:
- **`lcp-breakdown-insight` (list):** the phase table (`timeToFirstByte`,
  `resourceLoadDelay`, `resourceLoadDuration`, `elementRenderDelay`, in ms, with Lighthouse
  labels) and the LCP element (`selector`, `snippet`, `nodeLabel`, and `src` when present).
- **`lcp-discovery-insight` (checklist + node):** each check's pass/fail (request
  discoverable, `fetchpriority=high` applied, not lazy-loaded) and the element.
- **`document-latency-insight` (checklist):** redirects, server response time, compression,
  pass/fail with values when given.

The evidence is stored on the finding, as `phases`/`checks` plus `items` for the element,
so `totalDetected` reflects real items (fixes KI-2). Bounds follow ADR-016. The data is
sourced from real captured PSI fixtures (2 pages: weak LCP and good LCP), committed under
`__tests__/fixtures/psi/`.

### 3b. Interaction with existing remediations — no duplicate tasks

LCP is an outcome. Each phase's contributing causes are already measured by these grouped
findings:

| LCP phase | Measured contributors already in groups | Group |
|---|---|---|
| Time to first byte | `server-response-time`, `redirects`, (`document-latency-insight`) | `server-performance` |
| Resource load delay | `render-blocking-insight`, `network-dependency-tree-insight`; **discovery/priority: `lcp-discovery-insight` (no group)** | `js-overhead`, `request-chain`, **none** |
| Resource load duration | `image-delivery-insight`, `total-byte-weight`, `cache-insight` | `image-optimization`, `resource-efficiency`, `server-performance` |
| Element render delay | `render-blocking-insight`, `bootup-time`, `mainthread-work-breakdown`, `font-display-insight` | `js-overhead` |

Note: there's no separate render-blocking group; `render-blocking-insight` is in
`js-overhead`.

**Linking rule.** A rec is "LCP-linked" when its supporting evidence touches the measured
LCP element:
- the LCP element's `src` or resource URL appears in its items (e.g. an image-delivery item
  is the LCP image), **or**
- its finding contributes to a phase that's measurably material, with the threshold to be
  set from fixtures. For example, TTFB over 600 ms links `server-performance`.

Linked recs show the LCP phase evidence and element in Guided Fix, Ask and the PDF. No new
task is created.

**Opportunity ordering.** Not "longest phase wins". Order by the measured savings the
linked findings already carry: image-delivery estimated bytes and ms, render-blocking
wasted ms, TTFB excess over threshold, and request-chain path latency. Where a phase has
no measured savings, it isn't ranked; the phase duration is shown as context only.

**D5 options for LCP resource discovery** (no existing remediation covers it):
- **(a)** A focus-specific static plan inside `image-optimization`, used when
  `lcp-discovery` fails and the LCP element is an image. No new group, but it only covers
  images.
- **(b)** A narrow group `lcp-resource-priority` containing only `lcp-discovery-insight`. It
  is distinct from every existing remediation, and its checklist gives exact pass/fail
  steps.

**Recommendation: (b)**, because the fix (preload, `fetchpriority`, removing `loading=lazy`)
isn't image compression and also applies to background-image or text LCP elements. Its
static plan branches on the failed checklist items, never on assumptions.

**Acceptance:**
- **Repro test:** `lcp-breakdown-repro` flips. The phases and element are preserved, and
  there's no standalone task.
- **Linking:** linked recs show the phases in the Ask prompt, the guide-plan prompt and the
  PDF.
- **No duplicates:** none across the fixture reports.
- **Ordering:** follows measured savings.

## Old step 4 — Guidance availability and workflow (ADR-021)

### API (`/api/guide-plan`)

Every response carries:

```js
guidanceStatus: 'ai' | 'static' | 'unavailable',
unavailableReason?: 'generation_failed' | 'unsupported_finding' | 'insufficient_evidence',
retryable: boolean,
reasonCode?: string,              // e.g. 'timeout', 'api_529', 'truncated' — no raw error text
personalization: 'site-evidence' | 'standard',
```

- **Personalization** is `site-evidence` only when the prompt contained measured evidence
  for this rec/finding. Otherwise it's `standard`, even when AI wrote it (fixes KI-5).
- **Caching (KI-16).** A static substitute produced after a *transient* failure (timeout,
  429/5xx, truncation) is not cached, or is cached with `transient: true`, and AI is
  retried on the next open. Deterministic outcomes (no key, unsupported) may be cached.
- **`unsupported_finding`** is returned for catalog eligibility ≠ `task` before any AI call.
  It's never retryable.

### UI (`GuidedFix.js`, light theme preserved)

| State | Label / behavior |
|---|---|
| `ai` + `site-evidence` | "Personalized for your site" |
| `ai` + `standard` or `static` | "Standard remediation guidance" |
| `unavailable` + retryable | "We couldn't generate guidance (reason)". Retry, Ask Cernly about this, Back |
| `unavailable` + not retryable | Explains why (diagnostic / insufficient evidence) and offers Ask with evidence. No Retry |

- **Gating.** Continue to Verify is enabled only with ≥ 1 usable instruction step.
  Otherwise Fix offers Back, Ask, Close.
- **Entry points.** "Guide me through this fix" appears only for `eligibility: 'task'`.
  Diagnostic and metric findings show "Explain this" (Ask with evidence). Supporting
  evidence appears inside linked recs.
- **Verify.** It follows the catalog strategy. Where automated verification isn't possible:
  "This can't be verified automatically" with an optional self-reported confirmation,
  stored and labelled as such.
- **KI-6.** Render `action.detail`.

### Ask allowance and safety

Moved to Step 2 (KI-16, KI-17, KI-18, KI-24).

**Acceptance:**
- **Handler tests:** every `guidanceStatus` × reason class.
- **Characterization flips:** KI-4, KI-5 and KI-6 (KI-16/17/18 flip in Step 2).
- **Browser tests (D4):** each UI state, Continue gating, and the entry points per
  eligibility.
- **Live check:** `test:guidance-live` reports the expected `guidanceStatus` values.

## Old step 5 — Historical report compatibility (ADR-022) · ⚠ approval (report reads)

**Shared read-time normalizer.** `lib/report-normalize.js`, a pure function
`(report, recommendations, catalog) → view`, used by every consumer:

| Consumer | Today | With normalizer |
|---|---|---|
| Report UI: Findings, Action Plan (`buildPriorityTasks`), Guided Fix entry | stored recs as-is | view |
| PDF route (`buildPriorityTasks`, cover, findings) | stored recs as-is | **same** view, so it matches the UI |
| `/api/ask` context (top recs, focus rec) | stored recs | view; legacy recs still resolvable by fingerprint |
| `/api/guide-plan` | stored rec by fingerprint | stored rec (identity unchanged) + catalog eligibility |
| Work items / resume banner | rec fingerprint | unchanged identity; legacy tasks remain resumable |
| Verify / comparison | finding IDs | unchanged IDs; strategy from catalog |

**Preserved:**
- stored measurements, `issues`, finding and rec fingerprints
- `rec_type`, `group_key`, `guidance_plan` maps
- work-item progress, Ask history

**Not done:** no regrouping of stored rows, no backfill, no identity migration, no
deletes.

**Legacy per-finding recs now ineligible** (e.g. a stored `lh:lcp-breakdown-insight`
rec):
- hidden from new Action Plan ranking and Guided Fix entry
- shown as supporting evidence on linked recs where linking evidence exists
- if a work item is already in progress, still reachable as a read-only "earlier task",
  with its saved guidance and progress intact

**Consistency test.** For each fixture report (current and historical shapes), the Action
Plan from the UI path equals the PDF's, and every task's rec resolves in guide-plan and
Ask.

**Acceptance:**
- **Consistency:** the test above passes, and an existing report's PDF and interactive
  Action Plan stay identical.
- **No writes:** no write paths change.

## Old step 6 — Browser coverage · foundation done in Step 1

The harness and the Guided Fix, Ask drawer and verification-banner coverage landed in
Step 1. Each later step adds browser tests for the UI it changes. Still open: PDF download,
and replacing the `guided-fix-rec-identity` structural guards (KI-28).

## Sequencing

Step 1 (testing foundation) → Step 2 (AI reliability and privacy: 2.1 → 2.2 → 2.3 ⚠) →
catalog definition (old 2a, then the classification table for review) → evidence
extraction (old 3a) → recommendation integration (old 2b + 3b ⚠) → Guided Fix behaviour
(old 4) → verification → historical normalization (old 5 ⚠). Each is a separate PR.

Production verification after each deploy follows CLAUDE.md §10: implemented, tested,
committed and deployed are reported separately from verified in production.

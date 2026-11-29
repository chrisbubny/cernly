# Phase 1 implementation plan

Status: **proposal for owner review. Nothing here is implemented.** Written 2026-11-29
after the Phase 0 baseline. Implements ADR-019 to ADR-022 under the review adjustments of
2026-11-29.

Ground rules for every step:
- **One branch and PR per step.** No merge or deploy without review.
- **Before:** read the subsystem doc and run `npm test`.
- **After:** update the docs, add production-code tests (ADR-018), flip any characterization
  tests the step fixes, and remove the fixed rows from `docs/known-issues.md` and
  `__tests__/known-failures.json`.
- Changes to the scanner, verification rules, auth, billing/allowance or the schema are
  marked **⚠ approval** and wait for explicit sign-off.

## Decisions needed before or during Phase 1

| # | Decision | Context |
|---|---|---|
| D1 | Vision for signed-in viewers of public reports: allow (ADR-013) or owner-only (`1b3d7d8`)? | KI-20. Whichever you choose, the other side is updated |
| D2 | Accept the current coverage-limitations wording as the expected copy? | KI-23. Updates two `stage2` assertions |
| D3 | Point `phase2-dependency` #6 at the `request-chain` group rec? | KI-21. Same evidence assertions, new rec identity |
| D4 | Adopt Playwright as a dev dependency for browser tests? | KI-13. Needed for honest UI acceptance in step 4 |
| D5 | Where does LCP resource discovery (preload, `fetchpriority`, don't lazy-load the LCP image) live? | Step 3, options below. No existing group covers it |
| D6 | Release or keep the Ask allowance when every model fails? | KI-18 ⚠ billing/allowance |
| D7 | Results of the live guidance check (`npm run test:guidance-live`) from your separate investigation | Decides the priority of KI-16 and the retry design in step 4 |

## Step 1 — Test conversion wave 2 (non-behavioral)

**Scope.** Convert the KI-25 files to production code, and resolve the test-only known
failures once D2/D3 are answered:
- **Copies:** `lib/__tests__/recommendations`, `lib/__tests__/scoring`, `items-persistence`,
  `a11y-element-evidence`, `action-plan-dedup`, `image-delivery-chip-regression`.
- **Source greps:** `ai-summary-token-budget`, `release1-auth-regression`,
  `release1-runtime-auth`, `implementation-pass1` (KI-19), `milestone1` (KI-22).

**Method.** Same as Phase 0. Extract any remaining JSX-embedded logic verbatim, e.g.
`resolveWorkItem` into a plain module. Prompt-order checks capture the real prompt sent by
the handler.

**Acceptance:**
- No test file defines a copy of a production function.
- The remaining source checks are labelled structural guards.
- `npm test` reports 0 new failures, and known failures limited to entries still awaiting
  decisions.

## Step 2 — Finding catalog (ADR-019) · ⚠ approval for wiring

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

## Step 3 — LCP evidence and mapping (ADR-020) · ⚠ approval (scanner)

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

## Step 4 — Guidance availability and workflow (ADR-021) · ⚠ approval for allowance (D6)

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

- **KI-18 ⚠ (D6).** Release the reserved slot when all models fail, via
  `releaseAskSlot(userId, month)` in `lib/store.js`, with the same atomic pattern as
  `reserveAskSlot`. Guide-plan has no allowance, so nothing changes there.
- **KI-17.** `_debug` keeps `{ reqId, stage, status, errorType }` only. Detail goes to
  server logs.
- **KI-24.** Remove AI-output snippets from logs and keep lengths and stop reasons only.

**Acceptance:**
- **Handler tests:** every `guidanceStatus` × reason class.
- **Characterization flips:** the KI-16, KI-17 and KI-18 tests flip.
- **Browser tests (D4):** each UI state, Continue gating, and the entry points per
  eligibility.
- **Live check:** `test:guidance-live` reports the expected `guidanceStatus` values.

## Step 5 — Historical report compatibility (ADR-022) · ⚠ approval (report reads)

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

## Step 6 — Browser coverage (after D4)

Playwright with mocked API routes covers:
- Guided Fix states, gating, entry points and resume
- the Ask chip → `findingFingerprintId`
- PDF download

These run in `npm test` only when browsers are available; CI wiring is to be decided.
The `guided-fix-rec-identity` structural guards are replaced by real interaction tests.

## Sequencing

1 → 2a → (D5) → 3a → 2b + 3b → 4 → 5 → 6. Each is a separate PR.

Steps 2a, 3a and the UI copy in 4 can be reviewed in parallel. 2b, 3b, 4 (allowance) and 5
each wait for their ⚠ approval. Production verification after each deploy follows CLAUDE.md
§10: implemented, tested, committed and deployed are reported separately from verified in
production.

# Investigation: Guided Fix with no guidance (LCP breakdown)

Date: 2026-11-29 · Branch: `docs/architecture-guidance-investigation` · Base: `main` @ `7d293ce`
Status: **investigation only, no behavioral changes.**

## Method and evidence limits

Verified from source:

- Cernly's code at `7d293ce`.
- Lighthouse 13.6.0, the version `lib/insight-evidence.js` says it was verified against.
- `@paulirish/trace_engine` 0.0.67, the version Lighthouse pins.
- The PageSpeed API reference for the `category` default.

Reproduced end to end with the production modules in
`__tests__/investigations/lcp-breakdown-repro.test.mjs`. It feeds a PageSpeed response
shaped exactly as Lighthouse emits this audit through:

- the real `runLighthouse`
- `assignIssueFingerprintIds`
- `buildBaseRecommendations`
- `buildPriorityTasks`
- the `/api/guide-plan` handler

Only the network, the database and Clerk are mocked.

**Not verified:** the production report rows, the actual `/api/guide-plan` responses and
the DigitalOcean logs. This environment has no database, log or authenticated-session access.
One fact still needs production confirmation (§1.4). Everything else holds whatever that
production fact turns out to be.

## 1. Root cause

The screenshot state comes from several defects acting together. Every layer below was
confirmed in code and reproduced.

### 1.1 Analyzer: a diagnostic insight becomes a *critical* finding with its evidence discarded

- **When it fails.** The trace engine marks LCPBreakdown `fail` whenever LCP is not "good"
  (`LCPBreakdown.js` `finalize`). On a simulated mobile run, that is most pages.
- **How Lighthouse scores it.** Its adapter (`insight-audit.js`) maps `fail` to `score: 0`.
  The details are `type: 'list'`, holding a table of four phase timings (TTFB, load delay,
  load duration, render delay) and the LCP element node.
- **Severity in Cernly.** `lib/analyzers/lighthouse.js` keeps any audit scoring below 0.9.
  `lcp-breakdown-insight` is in neither `INSIGHT_LIST_AUDITS` nor `INSIGHT_TABLE_AUDITS`, so
  the "insights are always info" rule from commit `4dd4a54` doesn't apply. `score === 0`
  makes it `critical`.
- **Evidence.** The generic extractor reads only `opportunity` and `table` details. The phase
  table and the LCP element are dropped (`items: null`). `totalDetected` becomes `2`, the
  number of detail blocks, which is meaningless.
- **Reproduced:** `{"sev":"critical","fp":"lh:lcp-breakdown-insight","items":null,"totalDetected":2}`.

### 1.2 Recommendations: a per-finding recommendation with nothing in it

- **No group.** `lh:lcp-breakdown-insight` matches no `RECOMMENDATION_GROUPS` prefix.
- **Per-finding rec.** Because it's critical, `buildBaseRecommendations` creates
  `rec_type: 'finding'`, `fingerprint: 'lh:lcp-breakdown-insight'`, `group_key: null`.
- **Empty fields.** Lighthouse issues carry no `fix` text, so `actions` is `null`.
  `enrichRecommendationsWithAI` enriches only group recs, so `why_it_matters` and
  `actions` stay `null`. `evidence` is `null` because no items were captured.
- **Ranking.** `buildPriorityTasks` ranks it as a **critical Action Plan task**, with the
  "Guide me through this fix" button.

### 1.3 Guidance: AI is the only path, and it has no evidence to use

- **No static plan.** `buildStaticPlan` → `getStaticGuidance` finds no `STATIC_PLANS` entry,
  and `FINDING_TO_GROUP` has no parent group. All 13 groups have static plans; per-finding
  recs have none.
- **Every AI failure is a dead end.** `generateGuidancePlan` returns a bare
  `{ fallback: true, actions: [] }` on any AI failure. Reproduced for:
  - HTTP 529
  - timeout (18 s)
  - `max_tokens` truncation
  - a response containing only a thinking block

  Each returns HTTP 200 with `fallback: true` and `actions: []`. The bare fallback is never
  cached (verified in `app/api/guide-plan/route.js`), so this isn't stale cache. Retry and
  rescan rebuild the same empty rec and reach the same branch.
- **Success is still generic.** When the AI call succeeds, the prompt contains
  `No measured evidence available`, the Lighthouse description as the finding summary, and
  `No actions identified`. The plan is generic text labelled "AI-personalised guidance".
  That breaks the evidence-grounding rule in `lib/guidance.js`.

### 1.4 Which AI failure? (needs production confirmation)

The response body already says. In DevTools → Network → `guide-plan` → Response, the
`reason` field will be one of:

| `reason` | Meaning |
|---|---|
| `timeout` | Request exceeded the 18 s limit |
| `api_<status>:…` | Anthropic API error |
| `truncated:max_tokens:…` | Output hit the token limit |
| `empty_response:…` | No text block, e.g. only thinking |
| `validation:…` | Plan failed the schema or no-invented-bytes checks |

**Also check whether AI guidance works at all.** In DigitalOcean Runtime Logs, compare
`[guidance] ai_success` with `[guidance] using static fallback`. If group-rec plans in the
UI show "Evidence-based guidance • AI personalisation unavailable", the AI path is failing
everywhere. Group recs hide this behind their static templates. Only per-finding recs
expose it.

### 1.5 UI: four outcomes collapse into one message, and Continue is never gated

- **One message for four cases.** `GuidedFix.js` maps an HTTP error, `fallback: true`, an
  unrecognized body and a network failure all to `planStatus` `fallback`/`error`. All four
  show the same text and Retry button. The comment there says this path "should be rare".
  For every Lighthouse per-finding rec, it's the normal path whenever AI fails.
- **Continue is always enabled.** `canContinue()` only blocks Step 2 until a role is
  picked. At Fix it's always true, so the user moves to Verify with no instructions.
- **Action details never render.** The fallback list renders `action.description`, but
  actions store their text in `detail`.

### 1.6 Verify can never succeed for this finding

`lib/comparison.js` counts a finding as resolved only when its check is `passed`. When LCP
becomes "good", LCPBreakdown changes to `informative` (score null). Cernly records that
as `unavailable`, so the outcome is always `unable_to_verify`. LCP breakdown can't be
remediated and verified as a standalone task.

### Classification of LCP breakdown

It's **diagnostic supporting evidence** for an LCP recommendation, not a standalone
remediation task. Its value is the four phase timings and the LCP element. Those tell you
*which* fix applies:

| Dominant phase | Where the fix lives |
|---|---|
| TTFB | Server performance |
| Load delay | LCP resource discovery: preload, `fetchpriority`, avoiding lazy-loading |
| Load duration | Image optimization |
| Render delay | Render-blocking resources and JavaScript |

## 2. Scope of affected findings

Only Lighthouse Performance audits are affected:

- **Lighthouse findings are Performance only.** `runLighthouse` sends no `category` to the
  PageSpeed API, which by default runs only the Performance category.
- **SEO, accessibility and security are safe.** Every check ID from `seo.js`, `a11y.js`
  and `ssl.js` is in a group with a static plan.

Lighthouse 13.6 Performance audits that can produce a critical/warning finding with no
group, and therefore a template-less per-finding rec:

| Audit | Type | How it fails | Details shape | Cernly severity | Evidence kept |
|---|---|---|---|---|---|
| `lcp-breakdown-insight` | insight | LCP not good | list (table + node) | **critical** | none |
| `lcp-discovery-insight` | insight | LCP request not discoverable / not prioritized | checklist + node | **critical** | none |
| `document-latency-insight` | insight | redirects, slow server or no compression | checklist | **critical** | none |
| `cls-culprits-insight` | insight | layout-shift culprits found | list (tables + nodes) | **critical** | none |
| `duplicated-javascript-insight` | insight | duplicate modules | table | **critical** | URLs |
| `legacy-javascript-insight` | insight | polyfills or transforms found | table | **critical** | URLs |
| `modern-http-insight` | insight | HTTP/1.1 requests | table | **critical** | URLs |
| `viewport-insight` | insight | not mobile-optimized | table + node | **critical** | partial |
| `inp-breakdown-insight` | insight | not applicable to navigation runs | — | — | — |
| `largest-contentful-paint` | metric (25% of score) | numeric | — | warning/critical | displayValue only |
| `first-contentful-paint` | metric (10%) | numeric | — | warning/critical | displayValue only |
| `speed-index` | metric (10%) | numeric | — | warning/critical | displayValue only |
| `interactive`, `max-potential-fid` | hidden metrics | numeric | — | warning/critical | displayValue only |
| `unminified-css`, `unminified-javascript` | diagnostic | metric savings | table | warning/critical | URLs |
| `bf-cache` | diagnostic | binary | table of failure reasons | critical | none (reason field not extracted) |

Also found:

- **Every failing ungrouped insight above is labelled critical**, contradicting the
  invariant from `4dd4a54`. They rank at the top of the Action Plan ahead of real
  remediation work.
- **25 dead group prefixes**: entries for audits Lighthouse 13 no longer emits in the
  Performance category, including every `lh:` accessibility prefix. Examples are
  `lh:uses-optimized-images`, `lh:render-blocking-resources` and `lh:color-contrast`. Keep
  them for reports from older Lighthouse versions, but they give a false sense of coverage.
  The `image-optimization` group's only live prefix is `lh:image-delivery-insight`.

### Taxonomy

| Class | Members today | Correct Guided Fix treatment |
|---|---|---|
| Actionable recommendation | All SEO, accessibility and security checks. Grouped Lighthouse audits: render-blocking, image-delivery, cache, font-display, forced-reflow, network-dependency-tree, unused JS/CSS, total-byte-weight, bootup/main-thread, TBT, CLS/layout-shifts, unsized-images, non-composited-animations, redirects, server-response-time | Full Guided Fix, as today |
| Evidence-dependent | `lcp-breakdown`, `lcp-discovery`, `document-latency`, `cls-culprits` | Belong in a recommendation whose guidance branches on the measured evidence. Requires extracting list/checklist details |
| Diagnostic / metric | LCP, FCP, Speed Index, interactive, max-potential-fid, and LCP breakdown on its own | Not Action Plan tasks. Shown as evidence on recommendations; "Explain" via Ask instead of Guided Fix |
| Insufficient evidence | Ungrouped table insights with URLs but no template: duplicated JS, legacy JS, modern HTTP, viewport, unminified CSS/JS, bf-cache | Need a group or template before Guided Fix is offered; until then, Ask with evidence |
| Generation failed | Any per-finding rec when AI fails; group recs fall back to static silently | Distinct, honest state with the reason class; Retry only when retryable; no Continue-to-Verify |

## 3. Regressions and inconsistencies found

1. **Severity invariant only partly enforced.** Insights outside the two allow-lists become
   critical (§1.1).
2. **List/checklist evidence is discarded** for every insight that isn't specifically
   extracted (§1.1).
3. **"Never returns an empty plan" is false** for per-finding recs. The comments in
   `generateGuidancePlan` and `/api/guide-plan` claim the bare fallback is "extremely
   rare".
4. **The UI can't distinguish failure classes, and Continue ignores missing instructions**
   (§1.5).
5. **Fallback action details never render** (`description` vs `detail`).
6. **Verify can never resolve informative-when-good insights** (§1.6).
7. **Seven Guided Fix/Ask regression tests copy production logic or grep source text**
   instead of importing it:
   - `group-key-regression`
   - `fixcard-rec-matching`
   - `chip-context-regression`
   - `guidance-truncation-regression`
   - `ask-api-resilience`
   - `guide-plan-regression`
   - `guided-fix-rec-identity`

   These pass while production regresses. That's the same parity gap the PDF fixture had,
   and the main reason fixed issues come back.
8. **Two of the five "pre-existing test failures" recorded on 2026-11-28 were misclassified.**
   `guidance-generate-regression` and `ai-pipeline-regression` pass with the
   `ANTHROPIC_API_KEY=sk-test-fake` their headers require. The batch runner omitted it.
   Corrected in `docs/known-issues.md`.
9. **CLAUDE.md was inaccurate in places.** It gives example fingerprints
   `performance-font-display` / `lh:font-display`; the real ones are `js-overhead` /
   `lh:font-display-insight`. It describes the guidance cache key as
   `(recFingerprint, userId, persona, planFingerprint)`; the actual storage is one row per
   `(fingerprint, user_id, report_id)` holding a map keyed by `persona` or
   `persona::focusFingerprintId`, each entry carrying its `planFingerprint`.
10. **Two analyzer fallbacks can never fire.** The accessibility score's fallback to
    `lhData.accessibility`, and the `lh:` accessibility group prefixes, never apply because
    the Lighthouse accessibility category is never requested.
11. **`totalDetected` is wrong for list-details audits.** It counts detail blocks, not
    affected items.

## 4. Proposed systemic solution (for review — not implemented)

Earlier fixes (`201086f`, `b8ae005`, `481bd38`, `68e1cef`) each patched one audit or one
symptom. The missing piece is a single declared contract for what every finding ID *is*.

**A. Finding catalog (`lib/finding-catalog.js`).** One entry per finding ID:

| Field | Values / purpose |
|---|---|
| `kind` | `remediation` \| `evidence-dependent` \| `diagnostic` \| `metric` |
| `group` | Recommendation group, or `null` |
| `severityPolicy` | `scored` or `info-only` |
| `evidence` | Extractor name |
| `verification` | `check-pass` \| `unverifiable` |

Rules:

- **Unknown IDs fail safe.** Treat them as `diagnostic` and `info-only`, log them, and never
  make them Action Plan or Guided Fix tasks. A new Lighthouse audit can't silently become a
  critical task again.
- **Exhaustiveness test.** Every Lighthouse 13.6 Performance audit and every analyzer check
  ID must be cataloged, against a pinned audit list.
- **One source of truth.** `RECOMMENDATION_GROUPS` membership, the insight allow-lists and
  `DEPENDENCY_AUDITS` derive from the catalog.

**B. LCP evidence and an LCP recommendation.**
- Extract LCPBreakdown phases (ms) and the LCP element; extract lcp-discovery and
  document-latency checklists.
- Add an `lcp-optimization` group: largest-contentful-paint, lcp-breakdown, lcp-discovery.
  Its static plan branches on the dominant measured phase, following the precedent of the
  TTFB branching in `68e1cef`.
- Route document-latency to `server-performance`.

**C. Guidance contract.** `/api/guide-plan` returns `guidanceStatus`:

| `guidanceStatus` | When |
|---|---|
| `ai` | AI plan generated |
| `static` | Static template used |
| `unavailable` | Neither, with `unavailableReason`: `generation_failed` (retryable), `unsupported_kind` or `insufficient_evidence` (not retryable) |

The UI renders each state distinctly, offers Retry only when it's retryable, and fixes the
`detail` rendering.

**D. Workflow gating.**
- No "Guide me through this fix" for `diagnostic`/`metric` kinds. Offer "Explain this"
  (Ask, with evidence) instead.
- At Fix, Continue is disabled when no instructions exist. The user can ask Cernly, go back,
  or close.
- Verify shows "can't be verified automatically" for `unverifiable` kinds instead of
  promising a rescan result.

**E. Historical reports.** Stored per-finding recs for diagnostic kinds already exist in the
database. Apply the catalog at read time (Action Plan, guide-plan, Ask), so old reports
behave correctly without a backfill. A rescan regenerates under the new rules.

**F. Tests against production code** (see §6).

**Changes that need explicit approval:**
- B and the severity part of A change the scanner/analysis layer.
- E changes report reads.

Suggested split into separate branches:
1. Catalog + severity + extraction.
2. LCP group and static plan.
3. Guidance contract + UI gating.
4. Test conversion.

## 5. Documentation structure

| File | Contents |
|---|---|
| `CLAUDE.md` | Essentials, invariants, required reading per subsystem, validation procedure |
| `docs/architecture.md` | Request flows, data flow, phase contracts (moved verbatim from CLAUDE.md) |
| `docs/findings-and-recommendations.md` | Finding identity, analyzer emission rules, grouping, per-finding recs, prioritization, the audit coverage table |
| `docs/guided-fix.md` | Entry points, steps, context construction, guide-plan contract, AI/static/fallback, cache, retry, rescan, verify |
| `docs/architectural-decisions.md` | Decision log reconstructed from commit messages, with the regression each one prevents |
| `docs/known-issues.md` | Open defects (this report §3), test-harness issues, corrected failure list |

## 6. Regression testing strategy

1. **Production-only imports.** New and converted tests import the real modules: handlers
   via `node:test` module mocks, as `test:phase1`/`test:phase2` already do. Ban inline copies
   of production functions in Guided Fix/Ask tests, and convert the seven in §3.7.
2. **Real Lighthouse fixtures.** Commit captured PageSpeed responses, one weak-LCP page and
   one good-LCP page, under `__tests__/fixtures/psi/` (captured once with
   `PAGESPEED_API_KEY`). Drive analyzer → fingerprint → recs → priority tasks → guide-plan
   from them. The repro test here is the starting point; today it asserts *current*
   behavior and is meant to be flipped.
3. **Catalog exhaustiveness.** Every audit ID in the pinned Lighthouse Performance list and
   every analyzer check ID must be cataloged. A Lighthouse upgrade fails the test until new
   audits are classified.
4. **Invariant tests:**
   - Insights are never critical or warning.
   - No Action Plan task or Guided Fix entry exists for `diagnostic`/`metric`.
   - Every `remediation` kind has a static plan.
   - Each guide-plan response has exactly one `guidanceStatus`.
   - Continue is disabled at Fix when `guidanceStatus = unavailable`.
5. **UI.** Playwright isn't installed (a documented gap in CLAUDE.md). Add it with mocked API
   routes for the Guided Fix states: ai, static, unavailable-retryable,
   unavailable-unsupported, diagnostic entry.
6. **Live AI check, outside CI.** A script that calls `generateGuidancePlan` for one group rec
   and one per-finding rec with the real key, and reports `planSource` and `reason`. This
   answers §1.4 directly.
7. **One harness command.** `npm test` sets `ANTHROPIC_API_KEY=sk-test-fake` and the alias
   loader, so failures can't be misread as product defects again.

## Sources

- Lighthouse 13.6.0: `core/audits/insights/lcp-breakdown-insight.js`, `insight-audit.js`, `core/config/default-config.js`
- `@paulirish/trace_engine` 0.0.67: `models/trace/insights/*.js` (`finalize` state rules)
- [PageSpeed Insights API — runPagespeed](https://developers.google.com/speed/docs/insights/rest/v5/pagespeedapi/runpagespeed): "if none are given, only Performance category will be run"

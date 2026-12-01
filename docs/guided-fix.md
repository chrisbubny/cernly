# Guided Fix

This describes guidance generation, context construction, persistence, caching, retry,
rescan and fallback behavior. Read it before changing `app/report/[slug]/GuidedFix.js`,
the Guided Fix entry points in `ReportClient.js`, `app/api/guide-plan/route.js`,
`lib/guidance.js` or `lib/static-guidance.js`.

Verified against `main` at `7d293ce` (2026-11-29). Where current behavior differs from the
intended contract, it's marked **Discrepancy**, with a link to known-issues.

## 1. Entry points

| Where | Condition | What is passed |
|---|---|---|
| Findings tab row ("Help me fix this") | finding is critical/warning **and** a recommendation matched via `recMap` (rec fingerprint or any `finding_fingerprints` entry) | `rec`, raw finding (no `_isRecLevelContext`) |
| Action Plan card: "Guide me through this fix" and the "How do I fix…" chip | `rec` is non-null | `rec`, the task |
| Action Plan task | from `buildPriorityTasks`; rec-backed tasks carry `_isRecLevelContext: true` | `task._rec`, the task |
| Resume banner | an in-progress work item exists | the stored rec |

The Ask Cernly chips ("Why is this happening?", "Explain this in simpler terms", …) exist only
on Action Plan cards, not on Findings rows. A chip on a rec-backed card sends rec-level
context (`recFingerprint`, no `findingFingerprintId`; ADR-008); browser test
`guided-fix.spec.mjs`. Without a rec there's no Guided Fix entry; the chip goes to Ask instead. **Every critical
or warning finding without a group gets a per-finding rec**
(findings-and-recommendations §3), so all of them get an entry, diagnostic findings
included.

## 2. Steps

`STEPS` are Understand → Prepare (choose role) → Fix → Verify.

- **Progress (KI-26 fixed, Step 2 PR 4).** Contract in `lib/guide-progress.js`:
  - **Save:** `PATCH /api/work-items { recFingerprint: rec.fingerprint, pageUrl: report.url,
    guideProgress: { step, role, completedSteps } }`. The route keeps only well-formed fields
    (400 when none) and upserts the caller's own work item for that rec and page scope
    (ADR-009; scope from `deriveWorkItemScopeKey`), merging JSONB. The first save works even
    before a work item exists and marks it `in_progress` (a later save keeps `verify`).
  - **When:** on role choice, step navigation and step completion. Saves run one at a time,
    each sending the latest full snapshot.
  - **Restore:** from `workItems[rec.fingerprint].guideProgress` (GET shape) on open, or when
    the work items arrive after the drawer opened — never over choices already made.
  - **After a save** the parent's work-item map is updated (`onWorkItemUpdate`), so reopening
    in the same session restores without a refetch.
  - **Failed or rejected saves** show "Your progress couldn't be saved…" with **Retry save**;
    nothing is presented as saved.
  - Tests: `work-items-progress-contract`, `guide-progress-db` (real PostgreSQL: merge,
    concurrency, recs, page scoping, ownership, fresh session), browser `guided-fix.spec.mjs`
    (save body, reopen, refresh, new browser context, independent recs, failed/rejected saves).
  - Completed-step IDs that aren't in the current plan are discarded.
  - Step IDs are `deriveStepId(groupKey, title)`, so they're stable while titles are stable.
- **`canContinue()`** blocks only Prepare until a role is selected. **Discrepancy (KI-4):**
  the Fix step allows Continue to Verify even when no instructions were produced.

## 3. Context construction

- **Affected elements.** With a specific finding (no `_isRecLevelContext`), only that
  finding's `supporting_findings` items are shown, matched on `fingerprintId` or
  `canonicalFingerprintId`. With rec-level context, all supporting findings are shown. There's
  no fallback to unrelated findings (ADR-004).
- **Guide-plan request body:**

  | Field | Value |
  |---|---|
  | `recFingerprint` | `rec.fingerprint` |
  | `reportId` | report slug |
  | `persona` | `owner` until a role is chosen |
  | `userPlatform` | sent only when scan detection is null |
  | `focusIssue` | `{ message, description, detail, fingerprintId? }`; `fingerprintId` omitted for rec-level context |

- **Ask from inside Guided Fix.** Sends `recFingerprint`, plus `findingFingerprintId` only
  for finding-specific context, never equal to the rec fingerprint (ADR-007).

## 4. `/api/guide-plan` contract

`POST`, signed-in only. Valid personas are `owner`, `cms-admin` and `developer`. `cms` is a
legacy alias normalized to `cms-admin`; anything else becomes `owner`.

Steps, in order:

1. **Validate** the body. 400 on a missing `recFingerprint` or `reportId`.
2. **Authorize** with `authorizeReport({ slug }, userId)`: owner or public sharing. Nothing
   below runs before access is granted.
3. **Ensure columns**, then load recommendations by integer `report.id` (ADR-003). 404 when
   the fingerprint isn't among them.
4. **Sanitize `focusIssue`.** Strings only, length-capped.
5. **Decide from the cache** (§6, `lib/guidance-cache.js` `decideCacheUse`): serve the
   cached entry, or generate. Body `retry: true` (user Retry) may skip a fallback's cooldown.
6. **Generate** with `generateGuidancePlan(rec, domain, persona, platform, focusIssue, siteUrl)`,
   at most once at a time per plan: concurrent requests in one instance share the call; across
   instances a 30 s lease in the row makes later requests wait for the result. The claim is
   tri-state — `claimed` (generate), `held` (wait, polling the cache), `no_row` (no cache row
   for this user, e.g. a public viewer: generate, coalesced in-process only) — and a DB error
   is **never** permission to generate (see "DB problems" below).
7. **Respond** (every plan response adds `aiStatus` `ok` | `failed` | `unavailable`,
   `reasonCode` when not ok, `retryable`, and `retryAfterSeconds` during a cooldown):
   - a plan → persisted atomically for this persona, `{ plan, cached, persona, aiStatus, … }`
   - **DB problems** (cache read or lease claim fails, or the lease is still held after the
     30 s wait): no AI call and nothing cached. The evidence-based standard plan is served with
     `aiStatus: 'unavailable'`, `reasonCode: 'transient:cache_unavailable'` (or
     `transient:generation_in_progress`), `retryable: true`, `cached: false`; a rec with no
     template gets the bare fallback with that `reason`. Recommendations that cannot be loaded
     → **503** `{ error, reasonCode: 'transient:db_unavailable', retryable: true }` (not 404).
     A failed lease release is logged (class/code only); the lease then expires after 30 s.
   - bare fallback → **HTTP 200** `{ plan: null, fallback: true, actions, supporting_findings, evidence, what_we_found, reason, reasonCode, aiStatus: 'unavailable', retryable: true, persona }`. Not cached. `reason` is a fixed code (Step 2 PR 1).

Plan shape: `{ planFingerprint, generatedAt, evidenceSummary, steps[{ id, title, owner{action,delegation,why}, developer{action,tooling,notes}, … }], isStatic, planSource: 'ai'|'static', persona }`.

## 5. Generation layers (`lib/guidance.js`)

1. **AI.** Model `claude-haiku-5-5`, `max_tokens` 4096, 18 s timeout.
   - **Prompt.** Persona description and emphasis, observed-platform context, focus
     finding, and `formatEvidenceBlock(rec.evidence)`. Captured items come from the
     matching `supporting_findings`, along with `what_we_found`, `why_it_matters` and
     `actions`.
   - **Guards, in order:**
     1. HTTP error
     2. no text block (thinking-only)
     3. `stop_reason: max_tokens` (ADR-006)
     4. JSON parse
     5. `validatePlan`: structure, and no byte figures unless the evidence has bytes
   - **Verification steps.** Detected after generation. One bounded correction call is
     made for standalone verification steps.
2. **Static.** `buildStaticPlan(rec, persona, focusFingerprintId)`.
   - Lookup order: focus-specific `STATIC_PLANS[focusFp]`, then `STATIC_PLANS[group_key]`.
   - For per-finding or self-referencing recs, retry via the `FINDING_TO_GROUP` parent
     group (ADR-005).
   - Static plans may branch on evidence, e.g. the server-performance TTFB branches
     (ADR-011).
3. **Bare fallback.** `{ fallback: true, reason, actions: rec.actions || [] }`. Happens only
   when AI fails **and** no static plan exists, which means only for per-finding recs with
   no parent group.

**Discrepancies:**

- **KI-3.** The code comments say the bare fallback is "extremely rare". For every
  Lighthouse per-finding rec it's the outcome of *any* AI failure, because those recs have
  no actions or template.
- **KI-5.** When AI succeeds for an evidence-less per-finding rec, the prompt says
  "No measured evidence available". The plan is generic but labelled "AI-personalised
  guidance".

## 6. Persistence and caching

- **Storage.** `recommendations.guidance_plan` (JSONB, added by `ensureGuidanceColumns`), in
  the row matching `(fingerprint, user_id, report_id)`.
- **Value.** A map keyed by `persona`, or by `persona::focusFingerprintId` for a
  finding-specific plan.
- **Validity.** An entry is valid while its `planFingerprint` equals
  `derivePlanFingerprint(rec)`. That's a hash of the prompt-version tag
  (`phase2-evidence-platform-v1`), the rec fingerprint, the evidence and the action titles.
  - On write, sibling entries with a stale fingerprint are dropped.
  - Bumping the version tag invalidates every cached plan.
- **Isolation.** Plans are per user and per report. A rescan creates new recommendation rows,
  so plans are regenerated.
- **Writes** (`setGuidancePlanEntry`): one statement per persona — no read-merge-write, so
  concurrent writes for different personas all persist. It refuses to replace **valid
  personalised guidance** (an AI entry for the current fingerprint, marked or legacy) with a
  fallback, even one written concurrently; the route then serves the AI plan.
- **Failure markers (KI-16 fixed, Step 2 PR 2; ADR-024).** When AI fails and a standard plan
  exists, that plan is cached with `aiStatus: 'failed'`, `failureClass`
  (`transient` | `output` | `config`), `reasonCode`, `failedAt`, `attempts`, `retryAfter`
  and `platformKey`, and served at once — usable guidance during an outage.
  - **Cooldown:** 10 min × 2^(attempts−1), capped at 6 h, ±20 % jitter (provisional until D7).
    The first open after `retryAfter` regenerates. `output` failures stop after 3 automatic
    attempts. A user Retry skips the cooldown, except within 30 s of the last attempt.
  - **Configuration:** a missing key is retried as soon as a key is present; other config
    failures (401/403/400/404) are retried after 6 h or when the platform changes.
  - **Legacy static entries** (cached before markers existed) get one controlled retry; if it
    fails, the legacy plan content is kept and marked.
  - **Personalised entries** are regenerated only when the platform they were tailored to has
    changed (`platformKey`; legacy AI entries without one are served as before).
- **Leases:** `guidance_plan.__generating[personaKey] = { until, token }`. Keys starting
  with `__` are never plans. `claimGuidanceGeneration(…, until, token)` returns
  `'claimed' | 'held' | 'no_row'` and throws on DB errors; `getGuidancePlan` returns `null`
  only for a missing row and throws on DB errors.
- **Ownership** is enforced in the SQL, not in request state: each request claims with its
  own random token; `releaseGuidanceGeneration(…, token)` and `setGuidancePlanEntry(…,
  { leaseToken })` take effect only while that token is the persona's current lease
  (expired-but-not-taken-over still counts). A request whose lease expired and was taken
  over can neither clear the new lease nor write the entry; it serves its plan uncached.
  A refused write releases the caller's own lease so waiters need not sit out the expiry.
  Pre-token leases (plain ISO strings) are honoured until they expire and cannot be
  released by token.
- **What's never cached:** bare fallbacks, and AI output that was truncated or failed parsing
  or validation (only the standard plan, with its marker, is).

> CLAUDE.md previously described the cache key as `(recFingerprint, userId, persona,
> planFingerprint)`. The above is the actual structure.

## 7. Client states (`GuidedFix.js`)

`planStatus` is one of `idle | loading | ready | fallback | error`. The plan is fetched on
mount for `owner`, and again when the persona changes.

| Server outcome | Client state | Rendered |
|---|---|---|
| `{ plan }` with `planSource: 'ai'` | ready | steps + "AI-personalised guidance" |
| `{ plan }` with `planSource: 'static'` | ready | steps + "Evidence-based guidance • AI personalisation unavailable" |
| `{ fallback: true }` | fallback | amber "Detailed guidance is not yet available…" + Retry; `actions`, or "The scan did not capture specific actions…" + Ask |
| HTTP error (4xx/5xx) | fallback | same as above, using `rec.actions` |
| unrecognized body / network error | error | same as above |

**Discrepancies:**

- **KI-4.** Four different causes share one message, and Continue stays enabled.
- **KI-6.** Fallback actions render `action.description`, but actions store `detail`.

All rows above, and the reported LCP-breakdown Fix-step screen, are reproduced in the browser
by `__tests__/browser/guided-fix.spec.mjs` (`npm run test:browser`).

**Retry** clears the per-persona fetch guard and requests again. Because bare fallbacks
aren't cached, a deterministic cause such as a missing template gives the same result
every time.

## 8. Verify

- **Rescan.** Verify calls `onRescan(fp)`. `ReportClient` runs a new scan and compares it
  through `lib/comparison.js` and `lib/verification.js`.
- **Resolved.** Only when the finding's check is `passed` in a completed source analyzer.
  Missing, failed, manual or informative checks give `unable_to_verify` (ADR-002).
- **KI-7.** Insights that turn `informative` when good, such as `lcp-breakdown-insight`,
  can never verify as resolved.

## 9. Contracts to keep

1. **No unrelated evidence.** When a selected finding has no items, say so; never
   substitute sibling findings.
2. **Rec and finding scope** come from `_isRecLevelContext`, never from a null
   `fingerprintId`.
3. **No invented measurements** in AI plans (`validatePlan`); static plans branch on
   measured values only.
4. **Never cache** failed, truncated or invalid AI output, and never replace valid
   personalised guidance with a fallback (`setGuidancePlanEntry` guard).
5. **Authorize before** any recommendation read, cache read or AI call.
6. **Planned (investigations/2026-11-29), not implemented:**
   - an explicit `guidanceStatus` (`ai | static | unavailable` + reason class)
   - no Guided Fix entry for diagnostic or metric findings
   - Continue blocked at Fix when nothing is available

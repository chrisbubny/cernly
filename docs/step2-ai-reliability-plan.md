# Step 2 — AI reliability and privacy: implementation plan

Status: **approved 2026-11-29.** PR 1 (§2) implemented on `fix/ai-error-privacy`; PR 2 (§1) on
`fix/guidance-cache-reliability` (ADR-024); PR 3 (§3, D8) on `fix/ask-failures-allowance` (ADR-025).
Original plan text below; implementation notes are added per PR. Written 2026-11-29 after
Step 1. Covers KI-16, KI-17, KI-18 and KI-24 (`docs/known-issues.md`), under decision D6
and the architectural requirements of 2026-11-29. D7 (live diagnostics) is still pending
and affects only the cooldown values in §1.4.

Ground rules: one branch, three PRs in the order below, each with its own review. No change
to the scanner, scores, recommendation identities, verification rules or schema. The
allowance change (§3) is billing behaviour and is marked **⚠ approval**.

| PR | Scope | Touches | Risk |
|---|---|---|---|
| 2.1 | KI-17 + KI-24: sanitize browser-facing errors; remove AI output from logs | `app/api/ask`, `app/api/guide-plan`, `lib/guidance.js`, `lib/analyzers/ai.js`, `lib/analyzers/vision.js`, `AskCernlyDrawer` (error display only) | Low; no persisted state |
| 2.2 | KI-16: transient-failure marking, cooldown retry, safe cache writes | `lib/guidance.js`, `app/api/guide-plan`, `lib/store.js` (`getGuidancePlan` / `setGuidancePlan` → atomic merge), `GuidedFix.js` (Retry sends `retry: true`) | Medium; changes cached-plan semantics |
| 2.3 ⚠ | KI-18 / D6: release the Ask reservation when no usable answer is delivered | `lib/store.js` (`reserveAskSlot` returns its month; new `releaseAskSlot`), `app/api/ask` | Billing behaviour |

---

## 1. KI-16 — transient failures must not permanently block personalization

### 1.1 Current behaviour (verified)

- `generateGuidancePlan` (lib/guidance.js) returns a static plan on **any** AI failure
  (`no_api_key`, `api_<status>:<msg>`, `empty_response`, `timeout`, `fetch_error`,
  `truncated`, `json_parse`, `validation`). The static plan carries **no** record of why.
- `/api/guide-plan` caches every non-bare plan under `personaKey` with the current
  `planFingerprint` (`sha256(version, rec.fingerprint, evidence, action titles)`).
- A cache hit is any entry whose `planFingerprint` matches. So a static plan produced by a
  30-second outage is served until the rec's evidence or the version string changes —
  for that user, report and persona, indefinitely (char. test
  `guidance-truncation-regression`).
- Bare fallbacks (no static template — the template-less per-finding recs of KI-3) are
  never cached, so they re-call the model on every open: no lock-in, but no cooldown.
- Writes are read → merge → write of the whole persona map (`setGuidancePlan`), so two
  concurrent requests for different personas can lose one plan.
- Neither the detected nor the user-confirmed platform is part of the cache key, so a
  plan generated before the user confirmed their platform is still served after.

### 1.2 Failure classes

A single classifier in `lib/guidance.js` maps each outcome to a class. It replaces raw
reason strings everywhere outside server logs.

| Class | Raw outcomes | Retry | Cache |
|---|---|---|---|
| `transient` | `timeout`, `fetch_error`, `api_429`, `api_5xx`, `api_529`, `empty_response` | after cooldown | static substitute cached **with** a transient marker |
| `output` | `truncated`, `json_parse`, `validation` | after cooldown, at most 3 automatic attempts per fingerprint | same as transient |
| `config` | `no_api_key`, `api_400/401/403/404` | no automatic retry; re-evaluated when configuration changes (§1.5) | static cached with `config` marker |
| `unsupported` | no static template and no AI possible for this rec | never | not cached (Step 4 makes this explicit `unavailable`) |

`reasonCode` sent to the browser is the class plus a short code (`transient:timeout`,
`output:truncated`). Never the error message, provider body or model output.

### 1.3 Cache entry shape (no schema change)

Stored inside the existing `recommendations.guidance_plan` JSONB map, per `personaKey`:

```js
{
  ...plan,                       // unchanged plan fields
  planFingerprint,               // unchanged
  aiStatus: 'ok' | 'failed',     // new; absent on legacy entries
  failureClass?: 'transient' | 'output' | 'config',
  reasonCode?: 'transient:timeout',
  failedAt?: ISO, attempts?: n, retryAfter?: ISO,
  configKey?: string,            // §1.5
}
```

- **Legacy entries** (no `aiStatus`) keep their meaning: an AI plan is served as before.
  A legacy **static** plan (`planSource: 'static'`) can't say whether it came from an
  outage, so it is treated as `failed/transient` with `retryAfter = now`: one AI attempt
  on next open. **If that attempt fails, the legacy static plan is kept, not replaced**
  (requirement 5: preserve saved guidance).
- An AI plan is never overwritten by a failure marker (§1.6).

### 1.4 Cooldown and retry

- **Automatic retry on open:** when a cached entry is `failed` and `now ≥ retryAfter`, the
  route regenerates synchronously before responding (the user is already waiting for a
  plan; background work after the response is not reliable on DigitalOcean App Platform).
  Within the cooldown, the cached static plan is returned immediately, labelled as
  standard guidance with `retryable: true`.
- **Backoff:** `retryAfter = failedAt + min(base × 2^(attempts−1), cap)` with ±20 % jitter.
  Proposed `base = 10 min`, `cap = 6 h`; `output` class stops automatic attempts after 3.
  **D7 input:** if live diagnostics show a dominant failure (e.g. consistent 529s or
  truncation), the values and the `output` cap are tuned before merge.
- **User Retry:** `GuidedFix` Retry sends `retry: true`. It bypasses the cooldown unless
  the last attempt for that key was < 30 s ago (then the cached result is returned with
  `retryAfterSeconds`). Bounded so a user can't loop the model.
- **Success** replaces the marker with the AI plan (`aiStatus: 'ok'`), caching normally.

### 1.5 Invalidation and configuration changes

- `planFingerprint` is **unchanged**, so every existing cached AI plan stays valid.
- New entries record `configKey = hash(PROMPT_VERSION, platform source + name)`. On read:
  - an entry without `configKey` (legacy) is served as before;
  - an entry whose `configKey` differs from the current one is a miss for `failed`
    entries and for `config`-class markers, and is served (not regenerated) for `ok` AI
    plans unless the platform changed — a user confirming their platform is a deliberate
    change and gets a fresh plan.
- Fixing a configuration error (API key restored) clears `config` markers on next open,
  because the classifier can now succeed: a `config` entry is retried once whenever
  `ANTHROPIC_API_KEY` is present and the stored `reasonCode` was `config:no_api_key`.

### 1.6 Concurrency

- **Atomic per-persona write.** `setGuidancePlanEntry(recFp, userId, reportId, personaKey,
  entry, { onlyIfNotOk })` in `lib/store.js`, one statement:
  `guidance_plan = COALESCE(guidance_plan, '{}') || jsonb_build_object($4, $5)`, with a
  `WHERE` guard that refuses to replace an existing `aiStatus = 'ok'` entry with the same
  fingerprint when writing a failure marker. Stale-fingerprint pruning moves to a
  separate conditional statement. No more read-merge-write.
- **Request coalescing.** An in-process map of in-flight generations keyed by
  `(recFp, userId, reportId, personaKey)`: concurrent opens share one model call. Across
  instances a duplicate generation is possible and harmless (bounded cost; the guarded
  write keeps the AI result).

### 1.7 Response contract (subset of ADR-021, compatible with today's client)

`/api/guide-plan` adds `aiStatus`, `reasonCode`, `retryable`, `retryAfterSeconds?` beside
`plan`. Existing fields and labels are unchanged in this PR; Step 4 builds the UI states
on them. Bare fallback `reason` becomes the sanitized `reasonCode` (it currently carries
raw text such as `api_529:Overloaded` or `fetch_error:<message>`).

### 1.7a Implementation notes (PR 2)

- Bare fallbacks stay uncached (no usable plan to keep), so a per-finding rec without a
  template still re-calls the model on each open (deduplicated, not rate-limited) until KI-3
  is addressed.
- Platform changes are detected with `platformKey` (scan-detected, else user-confirmed); a
  model or prompt-version change already changes `planFingerprint`.
- A rotated but still invalid key is re-checked after 6 h (no key material is stored).
- Responses add `aiStatus`, `reasonCode`, `retryable`, `retryAfterSeconds`; the client shows
  "Try personalising again" on marked standard guidance and sends `retry: true` from Retry.

### 1.8 Tests

- Flip `guidance-truncation-regression` (KI-16 characterization): a transient failure is
  cached as `failed`, served during cooldown, regenerated after it.
- Handler tests (real route, store on pg mock, fetch scripted): each class × cached/uncached;
  legacy AI plan served unchanged; legacy static retried once and **kept** when the retry
  fails; user Retry bypass and 30 s floor; platform confirmation invalidates; concurrent
  requests for two personas both persist (pg mock emulating the merge); concurrent
  requests for one key make one model call; an AI plan is never overwritten by a marker.
- Browser (`guided-fix.spec.mjs`): Retry sends `retry: true`; no raw reason text appears
  in the drawer.

---

## 2. KI-17 and KI-24 — browser-facing errors and AI-output logging

### 2.1 Browser-facing errors

| Where | Today | Change |
|---|---|---|
| `/api/ask` `_debug.lastErr` | last error message (network text, model id, status) | removed; `_debug = { reqId, stage, status?, errorType? }` |
| `/api/ask` `_debug.error` (`unexpected_error`) | `e.message` | removed |
| `/api/ask` failures | HTTP **200** with `answer: 'Something went wrong — please try again.'` | **D8 (new decision):** keep 200 for compatibility, or return 503 `{ error: 'ask_unavailable', retryable: true, _debug }` so no failure is presented as an answer (invariant 5). Recommended: 503, with `AskCernlyDrawer` showing an honest error + Retry and, after §3, "This didn't count toward your monthly allowance." |
| `/api/guide-plan` bare fallback `reason` | raw (`api_529:Overloaded`, `fetch_error:<message>`, `validation:<errors>`) | sanitized `reasonCode` (§1.2) |
| `/api/vision` | not returned to the browser today | no change |

Server logs keep diagnosis, tagged with `reqId`: error type, HTTP status, model id,
durations, token counts, lengths. Never bodies, messages from the provider, prompts or
model output.

### 2.2 AI-output and provider-body logging to remove

| Site | Logs today | Keep |
|---|---|---|
| `lib/guidance.js` JSON parse failure | `rawText.slice(0, 200)` (model output) | `raw_chars`, stop reason |
| `lib/analyzers/ai.js` assessment parse failure | `raw_preview=${raw.slice(0, 300)}` | `raw_chars`, stop reason |
| `app/api/ask/route.js` empty content | `response=${JSON.stringify(data).slice(0, 500)}` | stop reason, content block types, usage |
| `app/api/ask/route.js` non-200 | `body=${errBody.slice(0, 300)}` | status, `errorType` |
| `lib/analyzers/ai.js` assessment API error | `errText.slice(0, 300)` | status, `errorType` |
| `lib/analyzers/vision.js` | raw output (400 chars), parsed annotations (200), provider body (300) | status, `errorType`, lengths, annotation count |

**Implemented (PR 1):** `lib/ai-log-safety.js` (`safeErrorType`, `safeErrorSummary`); the sites
above plus three found during implementation — the assessment validation reason (two
rules quote model output), Microlink's JSON parse error (quotes its body) and the
recommendation enrichment `raw_preview`. Guidance fallback reasons are now fixed codes
(`api_<status>`, `timeout`, `network_error`, `empty_response`, `truncated`, `json_parse`,
`validation`, `no_api_key`). HTTP statuses are unchanged in PR 1 (D8 is PR 3).

A log-hygiene test runs each AI caller through every failure path with a sentinel string
in the model output and the provider error body, and asserts the sentinel never reaches
the console (and the API key never does — already asserted in Step 1 for success paths).

---

## 3. KI-18 / D6 ⚠ — release the Ask allowance when no usable answer is delivered

### 3.1 Definition

A **usable answer** is an HTTP 200 response whose body carries non-empty model text. All
other terminal outcomes after a successful reservation release it: every model failed,
non-retriable provider error, empty content from every model, unexpected exception. A
client disconnect after the answer was produced does **not** release it (the work was
delivered). Requests rejected before reservation (401, 403, 404, 422, 503 evidence
unavailable) never reserved and are unchanged.

### 3.2 Mechanism (no schema change)

- `reserveAskSlot(userId)` additionally returns the `month` it incremented
  (`RETURNING ask_count, month`), so a release lands on the reserved month even across a
  month boundary.
- New `releaseAskSlot(userId, month)` in `lib/store.js`, one statement:
  `UPDATE ask_usage SET ask_count = ask_count - 1 WHERE user_id = $1 AND month = $2 AND ask_count > 0`.
  Atomic under row locking; never negative; independent of the current month.
- **Idempotency.** The route holds one reservation per request in a local object
  `{ month, released: false }`. A single `finally`-style path releases at most once, only
  when no usable answer was sent. Client retries are new requests with their own
  reserve/release, so they can't double-release each other's slot.
- **Concurrency.** The counter is fungible: N concurrent requests reserve N slots and
  release only their own failures, so the final count equals delivered answers. A request
  near the ceiling may be refused while a failing request still holds its slot; the slot is
  freed when that request ends (acceptable, transient).
- **Failure to release** (DB error during release) is logged with `reqId` and the user
  keeps the consumed slot: the safe direction for billing, and observable.
- **Bypass / fail-open paths.** With `BYPASS_SCAN_LIMIT` or after a quota DB error
  (current fail-open, see below) nothing was reserved, so nothing is released.

**Alternative (needs a migration, not recommended now):** an `ask_reservations` ledger
(`id UUID`, `user_id`, `month`, `status reserved|consumed|released`) gives exact
idempotency across process crashes. The counter approach can, at worst, leave a slot
consumed when the process dies mid-request — the same as today.

### 3.3 Related behaviour for the owner to note (no change proposed)

- When `reserveAskSlot` throws, the route **fails open**: the question is answered without
  a quota check (pinned in `release1-runtime-auth`). This is a deliberate trade-off in the
  code; changing it is a separate billing decision.
- `ask_limit_reached` logs the Clerk user id. Allowed by current practice; flag if user ids
  count as PII for logging.

### 3.3a Implementation notes (PR 3)

- The no-key check moved before the reservation (500 `ai_unconfigured`, nothing charged).
- Responses carry `allowanceReleased` (true / false / null when nothing was charged); the
  "didn't count" sentence is added only when the release succeeded.
- Idempotency is shown by the state machine tests (50 concurrent cleanup calls → one
  release; consume/release ordering) and by the route (failure branch + finally).
- Both Ask UIs: failures shown as failures with Retry when retryable; failed turns marked and
  excluded from model context (client `askHistory`, server filter). The inline Ask's Retry
  previously resent the wrong message (the last assistant turn); fixed.
- Fail-open registered as KI-31; duplicate question in drawer context as KI-32.

### 3.4 Tests

- Flip `release1-runtime-auth` and `ask-api-resilience` KI-18 characterizations: all-models-
  failed and empty-content paths call `releaseAskSlot` exactly once with the reserved month.
- Success path never releases; pre-reservation rejections never release; bypass and
  fail-open never release; a thrown release is logged and doesn't change the response.
- Store (pg mock emulating the statement): release never goes below 0; targets the given
  month; 120 concurrent reserve/fail/release cycles end at 0; mixed success/failure ends at
  the success count.
- `ask-quota-integration` (`--with-db`, non-production DB): the same mixed cycle against
  real PostgreSQL.

---

## 4. Acceptance for Step 2 as a whole

- KI-16, KI-17, KI-18, KI-24 rows removed from `docs/known-issues.md`; their
  characterization tests flipped, not deleted.
- `npm test`: 0 new fail, 0 unexpected pass. `npm run test:browser`: 0 failed, 0 skipped.
- No browser-visible field contains provider text, exception messages or model output
  (asserted by test, not by inspection).
- No log line contains model output or provider bodies (sentinel test).
- `npm run test:guidance-live` with the production key reports `aiStatus` and
  `reasonCode` for a real request (owner-run; prints no content).
- Docs: `docs/guided-fix.md` §4/§6/§7, `docs/architecture.md` (Ask), CLAUDE.md §9
  (`_debug` contract), ADR-006 note (failure markers are cached, failed *output* never is)
  and a new ADR for the failure classes and cooldown.

## 5. Decisions needed

| # | Decision | Recommendation |
|---|---|---|
| D6 | Release mechanism (approved in principle) | Counter release on the reserved month (§3.2); no migration |
| D7 | Live diagnostics result | Tunes cooldown base/cap and the `output` attempt cap (§1.4) |
| D8 | `/api/ask` failure status: keep HTTP 200 or return 503 with an error body | 503 + honest error and Retry in the drawer |
| D9 | Legacy cached static plans: retry once on next open (keeping them if that fails) | Yes (§1.3) |

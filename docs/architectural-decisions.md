# Architectural decisions

These decisions were rebuilt from commit messages and the code on `main` at `7d293ce`
(2026-11-29). Each entry gives the decision, why it was made, and the regression it was
meant to prevent. If you reverse one, record the reversal here and update the linked tests.

Format: **ADR-NNN — title** (commit, date) · Decision · Why · Prevents · Guarded by

---

**ADR-001 — All SQL lives in `lib/store.js`; schema changes are additive** (`29a6b93`,
2026-10-26, and earlier)
- **Decision:**
  - `ensure*()` functions use `ADD COLUMN IF NOT EXISTS`.
  - Tracked migrations live in `scripts/migrate.js` (001–004 as of this writing).
  - Migrations are **not** run on DigitalOcean deploy.
- **Why:** DO App Platform has no pre-deploy hook.
- **Prevents:** assuming a committed migration is live.
- **Guarded by:** the procedure in CLAUDE.md §3.

**ADR-002 — Verification requires positive evidence** (`7727357`, 2026-11-02)
- **Decision:** a finding is "likely resolved" only when its own check `passed` in a
  completed source analyzer. Missing, failed, manual, informative or errored checks mean
  `unable_to_verify`. Unknown targets never default to resolved.
- **Why:** absence from a later scan isn't proof of a fix.
- **Prevents:** false "fixed" claims.
- **Guarded by:** `npm run test:phase1`.

**ADR-003 — Resolve the report slug to the integer ID before reading recommendations**
(`3ebbfd6`, 2026-10-26)
- **Decision:** `/api/guide-plan` and `/api/ask` resolve the slug through report lookup and
  query `recommendations.report_id` with the integer PK.
- **Prevents:** "invalid input syntax for type integer" being swallowed into an empty rec
  list, which surfaced as a 404 or generic guidance.
- **Guarded by:** handler tests in phase1.

**ADR-004 — Never show unrelated evidence** (`b8ae005`, `481bd38`, 2026-10-30)
- **Decision:** Guided Fix shows only the selected finding's items. When it has none, say
  so; never fall back to sibling findings.
- **Prevents:** a CSS finding showing a video file as "affected".

**ADR-005 — Per-finding recs resolve static plans through their parent group**
(`b8ae005`, `201086f`, 2026-10-30 / 11-04)
- **Decision:** `FINDING_TO_GROUP` is a reverse map built from `findingPrefixes`.
  `buildStaticPlan` retries with the parent group when `group_key` is null or equals the
  fingerprint (legacy self-referencing rows).
- **Prevents:** the "Detailed guidance is not yet available" bare fallback for findings
  that *do* belong to a group.
- **Limitation:** it can't help findings with no group. That gap is the root cause in
  investigations/2026-11-29.

**ADR-006 — Truncated AI output is never parsed or cached** (`8aa0b60`, `4f98107`,
2026-10-30)
- **Decision:**
  - `GUIDANCE_MAX_TOKENS` is 4096.
  - Check `stop_reason: max_tokens` before `JSON.parse`, and fall back with a labelled
    reason.
  - `getGuidancePlan` must not select columns that don't exist (that bug turned every read
    into a cache miss).
- **Guarded by:** `guidance-truncation-regression.mjs`. **Note:** it copies the logic it
  tests; see KI-8.

**ADR-007 — Recommendation and finding identities never mix** (`2e2c10f`, 2026-11-14)
- **Decision:**
  - Action Plan tasks carry a real finding `fingerprintId` or `null`, never the rec
    fingerprint.
  - Ask never receives a rec fingerprint as `findingFingerprintId`.
  - Category badges come from `rec.category`.
  - `/api/ask` validates the finding ID before reserving quota.
- **Prevents:** empty affected elements, Ask 422s that consumed quota, and wrong badges.

**ADR-008 — Scope comes from `_isRecLevelContext`, not nullness** (`e8ca436`, 2026-11-14)
- **Decision:** rec-backed tasks set `_isRecLevelContext: true`. Guided Fix evidence
  filtering, Ask scope and `guide-plan` `focusIssue` all read the flag.
- **Prevents:** a representative finding silently narrowing rec-level context.

**ADR-009 — Work items are keyed by recommendation** (`68e1cef`, 2026-11-14)
- **Decision:** status writes use the rec fingerprint. Legacy finding-keyed items are read
  conservatively (least-committed status wins) and never deleted.
- **Prevents:** Action Plan and Guided Fix disagreeing on status.

**ADR-010 — Lighthouse insight audits are diagnostic, severity `info`** (`4dd4a54`,
2026-11-05)
- **Decision:** insight audits with extractable evidence pass the score filter, but their
  severity is always `info` and they carry `diagnostic: true`.
- **Prevents:** informational insights becoming critical tasks.
- **Discrepancy:** only enforced for `INSIGHT_LIST_AUDITS` ∪ `INSIGHT_TABLE_AUDITS`.
  Failing insights outside those lists (`lcp-breakdown-insight` and others) score 0 and
  become `critical` (KI-1).

**ADR-011 — Static plans may branch on measured evidence; they never assert unmeasured
values** (`68e1cef`, 2026-11-14)
- **Decision:** the server-performance step 1 branches on TTFB (< 600 ms, ≥ 600 ms,
  unknown).
- **Prevents:** "your server is slow" claims without a measurement.
- **Guarded by:** `static-guidance-evidence.mjs`.

**ADR-012 — Per-finding recommendations** (`ee2aa9b`, 2026-10-30)
- **Decision:**
  - Each unmatched critical/warning canonical finding gets a persisted
    `rec_type: 'finding'` rec.
  - These recs are excluded from scan-time AI enrichment for cost; guidance is generated
    on demand by `/api/guide-plan`.
  - The bare fallback returns an honest unavailable state.
  - Migration `003_add_rec_type_column`.
- **Prevents:** critical findings with no Action Plan presence.
- **Consequence not addressed then:** Lighthouse per-finding recs have no actions, no
  template and often no evidence, so guidance depends entirely on one AI call (KI-3).

**ADR-013 — One access policy for AI endpoints** (`7727357`, 2026-11-02)
- **Decision:** Ask, Guided Fix and Vision authorize through `lib/report-access.js` (owner
  or public) before any recommendation read, cache read, AI call or write. Checkout-session
  access applies only to report GET and PDF.
- **Guarded by:** `test:phase1`.

**ADR-014 — Observed platform evidence is separate from AI site purpose** (`7988806`,
2026-11-02)
- **Decision:** the CMS comes only from explicit `meta[name=generator]` evidence. A
  prompt-version tag in `derivePlanFingerprint` invalidated plans built on assumed
  platforms.
- **Prevents:** WordPress-plugin advice for sites that aren't WordPress.

**ADR-015 — Summary fallback provenance** (`2a35bf7`, 2026-11-02)
- **Decision:** a deterministic fallback summary is labelled as automated, not AI.
  `aiSummaryMeta` records completed or fallback, with a reason.

**ADR-016 — Measured dependency evidence end to end** (`213a0b9`, 2026-11-02)
- **Decision:** network-tree and critical-chain evidence is bounded, flagged when partial,
  and survives persistence into Ask, Guided Fix and the rows showing affected resources.

**ADR-017 — The PDF renders through production components** (`5dfc4dc`, 2026-11-28)
- **Decision:**
  - The fixture generator requires the same `ReportPDF.js` the route uses.
  - The route loads recommendations, scoped to the report and only after the access gate.
  - The cover shows free-form narrative on partial scans only when its coverage record
    can verify it.
- **Prevents:** fixtures hiding production defects.
- **Guarded by:** `npm run test:pdf`.

---

## Principle behind recurring regressions

Most earlier Guided Fix fixes (ADR-004/005/006/007/008) had tests that **re-implement the
logic they check**. The PDF work (ADR-017) showed the alternative: test the real module and
the real handler, with only I/O mocked.

The decision going forward: **regression tests must exercise production code.**

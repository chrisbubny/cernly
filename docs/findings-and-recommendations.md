# Findings and recommendations

This is the reference for finding identity, analyzer emission rules, grouping, per-finding
recommendations and prioritization. Read it before changing anything in
`lib/analyzers/*`, `lib/scoring.js`, `lib/recommendations.js`, `lib/priority-tasks.js`,
`lib/insight-evidence.js` or `lib/lighthouse-evidence.js`.

Verified against `main` at `7d293ce` (2026-11-29). If you change a contract here, update
this file in the same change and add a test that imports the production code.

## 1. Finding identity

| Field | Format | Owner | Notes |
|---|---|---|---|
| `canonicalFingerprintId` | `lh:<auditId>` for Lighthouse, `<source>:<checkId>` for others (`seo:`, `a11y:`, `ssl:`) | `generateIssueFingerprint` in `lib/scoring.js` | The stable audit identity across rescans. Used for grouping, `finding_fingerprints`, verification and work-item legacy keys. |
| `fingerprintId` | canonical ID, plus `:N` for the Nth duplicate in one scan | `assignIssueFingerprintIds` | Used for display and dedup within a scan. Never use it as a cross-scan identity. |
| Message-hash fallback | normalized message | `generateIssueFingerprint` | Only when there's neither `auditId` nor `checkId`. Avoid it: unstable. |

`canonicalFindingId()` in `lib/finding-audits.js` strips the `:N` suffix.

**Invariant:** a recommendation fingerprint is never a finding fingerprint, and the reverse
also holds (decision ADR-007). Rec-level context is marked with `_isRecLevelContext`, not
inferred from a null `fingerprintId` (ADR-008).

## 2. Analyzer emission rules

### Lighthouse (`lib/analyzers/lighthouse.js`)

- **Performance only.** PSI runs only the Performance category (see architecture.md,
  External inputs).
- **Which audits become findings.** An audit is emitted when *any* of these hold:
  - it's a dependency audit (`DEPENDENCY_AUDITS`) with captured evidence
  - it's a listed list-insight with extracted items
  - it's a listed table-insight with table items
  - its numeric `score < 0.9`, and its details aren't `debugdata`
- **Cap.** At most 30 ordinary findings; dependency and listed insights bypass the cap.
- **Severity:**
  - Listed insight (`INSIGHT_LIST_AUDITS` ∪ `INSIGHT_TABLE_AUDITS`), or `score == null` → `info`
  - `score === 0` → `critical`
  - `score < 0.5` → `warning`
  - otherwise → `info`
- **Evidence.** `opportunity`/`table` details are mapped to items, keeping the first 20:
  `url`, `wastedMs`, `totalBytes`, `wastedBytes`, `blockingTime`, `label`, plus `node`
  fields (`snippet`, `selector`, `nodeLabel`, `src`). `forced-reflow-insight` has a
  dedicated list extractor. Dependency trees go through `lib/lighthouse-evidence.js`.
  **All other `list`/`checklist` details are discarded.**
- **`auditResults` status** (used by verification): `passed` when score is 1; `failed` for
  any other numeric score; `unavailable` for errors, manual, notApplicable, informative or
  non-numeric scores.

> **Known gap** (known-issues KI-1, KI-2): Lighthouse 13 insights move between
> `fail` (score 0), `pass` (1) and `informative` (null). Only the two allow-lists get `info`.
> Any other failing insight is labelled `critical` and becomes a task, because severity and
> remediation eligibility aren't separated. Per the 2026-11-29 review (ADR-010 revised,
> ADR-019), the fix is a per-ID catalog, **not** a blanket "insights are informational"
> rule.

### Cernly HTML analyzers

| Analyzer | Check IDs | Default severity |
|---|---|---|
| `seo.js` | `title_missing`, `title_too_short`, `title_too_long`, `meta_desc_missing`, `meta_desc_too_short`, `meta_desc_too_long`, `h1_missing`, `h1_multiple`, `canonical_missing`, `robots_noindex`, `schema_missing`, `viewport_missing`, `og_tags_incomplete`, `images_missing_alt` | per check |
| `a11y.js` | `images_missing_alt`, `buttons_missing_label`, `inputs_missing_labels`, `links_generic_text`, `html_lang_missing`, `skip_nav_missing` | per check |
| `ssl.js` | `https_missing` (critical), `http_no_redirect` (warning), `headers_unreachable` (info), `missing_header_{strict_transport_security,content_security_policy,x_frame_options}` (warning), `missing_header_{x_content_type_options,referrer_policy,permissions_policy}` (info) | as listed |

Each HTML finding carries a `fix` string. Lighthouse findings carry none.
Evidence items are capped at 20 per finding, and `totalDetected` records the full count.

## 3. Recommendations

### Group recommendations (`rec_type: 'group'`)

- **Membership.** `RECOMMENDATION_GROUPS` in `lib/recommendations.js` maps a group key,
  which is also the rec's `fingerprint`, to `findingPrefixes`. A prefix ending in `-`
  matches by prefix; anything else must match the canonical ID exactly. A finding may
  belong to several groups.
- **Groups (13).** All have a static plan in `lib/static-guidance.js`:

  | Category | Groups |
  |---|---|
  | Performance | `js-overhead`, `image-optimization`, `server-performance`, `request-chain`, `resource-efficiency`, `layout-stability` |
  | SEO | `seo-meta`, `seo-signals`, `social-sharing` |
  | Security | `security-headers`, `https-enforcement` |
  | Accessibility | `accessibility-barriers`, `navigation-a11y` |

- **Contents.** `supporting_findings` holds the full issue objects, items included;
  `finding_fingerprints` holds the canonical IDs; `evidence` comes from `extractEvidence`.
  `actions` start from finding `fix` strings, at most 3.
- **AI enrichment.** `enrichRecommendationsWithAI` fills `what_we_found`, `why_it_matters`,
  `actions`, `effort` and `verification_approach` **for group recs only**. If it fails, the
  base recs are returned unchanged.

### Per-finding recommendations (`rec_type: 'finding'`)

- **When created.** For every **critical or warning** finding whose canonical ID matches no
  group.
- **Shape:**

  | Field | Value |
  |---|---|
  | `fingerprint` | the canonical finding ID |
  | `group_key` | `null` |
  | `title` | finding message |
  | `what_we_found` | `displayValue` or description |
  | `actions` | from `fix` strings — always `null` for Lighthouse findings |
  | `evidence` | `{ items }` when items exist |

- **Not AI-enriched**, to control cost (see the comment in `enrichRecommendationsWithAI`).
- **No static plan.** `STATIC_PLANS` has no per-finding keys except `lh:unused-css-rules`,
  `lh:uses-text-compression` and `lh:total-byte-weight`, which are used as focus-specific
  plans inside groups.
- **Legacy rows.** Historical rows may have `group_key === fingerprint`;
  `buildStaticPlan` handles that (ADR-005).

### Lighthouse 13.6 Performance coverage

| Status | Audits |
|---|---|
| Grouped (live) | `total-blocking-time`, `cumulative-layout-shift`, `cache-insight`, `font-display-insight`, `forced-reflow-insight`, `image-delivery-insight`, `network-dependency-tree-insight`, `render-blocking-insight`, `unused-css-rules`, `unused-javascript`, `total-byte-weight`, `bootup-time`, `mainthread-work-breakdown`, `non-composited-animations`, `unsized-images`, `network-rtt`, `redirects`, `server-response-time`, `layout-shifts` |
| Ungrouped, can become a per-finding rec | `largest-contentful-paint`, `first-contentful-paint`, `speed-index`, `interactive`, `max-potential-fid`, `lcp-breakdown-insight`, `lcp-discovery-insight`, `document-latency-insight`, `cls-culprits-insight`, `duplicated-javascript-insight`, `legacy-javascript-insight`, `modern-http-insight`, `viewport-insight`, `unminified-css`, `unminified-javascript`, `bf-cache` |
| Ungrouped, never emitted (informative or not applicable) | `interaction-to-next-paint`, `inp-breakdown-insight` (navigation), `dom-size-insight`, `third-parties-insight`, `user-timings`, `long-tasks`, `network-requests`, `network-server-latency`, `main-thread-tasks`, and the `diagnostics`, `metrics`, `screenshot-thumbnails`, `final-screenshot`, `script-treemap-data` and `resource-summary` audits |
| Group prefixes Lighthouse 13 never emits (kept for older reports) | `render-blocking-resources`, `third-party-facades`, `no-document-write`, `uses-passive-event-listeners`, `uses-optimized-images`, `uses-responsive-images`, `uses-webp-images`, `efficiently-encode-images`, `image-size-responsive`, `uses-lazy-loading`, `image-aspect-ratio`, `uses-long-cache-ttl`, `time-to-first-byte`, `uses-rel-preconnect`, `uses-rel-preload`, `critical-request-chains`, `uses-text-compression`, `dom-size`, and all `lh:` accessibility prefixes |

Regenerate this table when Lighthouse changes. The pinned source is
`__tests__/fixtures/lighthouse-13.6-performance-audits.json`, extracted from Lighthouse's
`core/config/default-config.js`. To print the live classification for every ID, including
analyzer checks, from production code:
`node --import ./lib/__tests__/alias-loader.mjs scripts/finding-coverage.mjs --md`.
`architecture-invariants.test.mjs` pins the KI-3 and KI-10 sets, so drift fails `npm test`.

## 4. Prioritization and Action Plan

- **`calcPriority`** weights severity: critical 10, warning 4, info 1. Group
  `defaultPriority` sets the baseline.
- **Per-finding priority:** `high` if critical, otherwise `medium`.
- **`buildPriorityTasks(issues, recommendations)`** in `lib/priority-tasks.js` builds the
  Action Plan. Both the report UI and the PDF use it.
  - One task per recommendation. The representative finding is the most severe;
    `fingerprintId` is a real finding ID or `null`. Items are merged and deduplicated, and
    `_isRecLevelContext` is `true`.
  - Plus ungrouped critical/warning findings with no recommendation.
  - Ranked by severity, then priority; capped at 7.
- **Work items** are keyed by recommendation fingerprint. Legacy finding-keyed items are
  consulted conservatively (ADR-009).

## 5. Contracts to keep

1. **Canonical IDs only** for grouping, `finding_fingerprints`, verification and work-item
   legacy lookup.
2. **Every group must have a static plan.** `getSupportedGroupKeys()` must cover
   `RECOMMENDATION_GROUPS`; test it.
3. **AI never decides grouping or invents measurements** (header of
   `lib/recommendations.js`).
4. **Evidence survives persistence.** `supporting_findings[].items`, `totalDetected`,
   `evidenceTruncated` and `evidenceLimitations` must reach Ask, Guided Fix and the PDF.
5. **Planned (accepted, not implemented): a finding catalog** (ADR-019,
   `docs/phase1-plan.md` old step 2).
   - Severity is separate from remediation eligibility.
   - Unknown IDs never become tasks automatically, but stay available as unclassified
     evidence.
   - Historical Lighthouse mappings are preserved.
   - Verification strategy is declared per ID.

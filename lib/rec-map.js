/**
 * lib/rec-map.js
 *
 * Recommendation lookup used by the report UI (app/report/[slug]/ReportClient.js)
 * to decide which recommendation, if any, backs a finding row or Action Plan
 * card. That decides whether "Guide me through this fix" is offered.
 *
 * Extracted verbatim from ReportClient.js (Phase 0, 2026-11-29) so regression
 * tests exercise production code instead of copies. No behavior change.
 *
 * Contract (docs/findings-and-recommendations.md, docs/guided-fix.md §1):
 *   - A rec is indexed by its own fingerprint, and by every finding_fingerprints
 *     entry. The first rec to claim a finding fingerprint keeps it.
 *   - An issue resolves by fingerprintId, then by canonicalFingerprintId.
 *     A pre-resolved issue._rec (rec-backed Action Plan tasks) wins.
 */

export function buildRecMap(recommendations) {
  const map = {};
  if (!Array.isArray(recommendations)) return map;
  for (const rec of recommendations) {
    if (rec.fingerprint) map[rec.fingerprint] = rec;
    // Also index by each finding_fingerprint prefix so individual findings resolve
    if (Array.isArray(rec.finding_fingerprints)) {
      for (const fp of rec.finding_fingerprints) {
        if (!map[fp]) map[fp] = rec;
      }
    }
  }
  return map;
}

/**
 * Recommendation backing an issue or Action Plan task, or null.
 * @param {object|null} recMap  - from buildRecMap
 * @param {object} issue
 * @param {{ preferResolved?: boolean }} [opts] - honour issue._rec (Action Plan tasks)
 */
export function resolveIssueRec(recMap, issue, { preferResolved = false } = {}) {
  if (preferResolved && issue?._rec) return issue._rec;
  if (!recMap) return null;
  const fp  = issue?.fingerprintId || issue?.fingerprint || '';
  const cid = issue?.canonicalFingerprintId || fp;
  return recMap[fp] || recMap[cid] || null;
}

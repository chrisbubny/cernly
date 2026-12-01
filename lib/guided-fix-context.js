/**
 * lib/guided-fix-context.js
 *
 * Client-side scope decisions made by the Guided Fix drawer
 * (app/report/[slug]/GuidedFix.js). Extracted verbatim from GuidedFix.js
 * (Step 1, 2026-11-29) so regression tests exercise production code
 * (ADR-018). No behavior change.
 *
 * Contract (ADR-007, ADR-008; docs/guided-fix.md):
 *   - Rec-level context (_isRecLevelContext, Action Plan entry) is scoped to the
 *     whole recommendation: no finding fingerprint is used as a filter or sent
 *     to /api/guide-plan.
 *   - Finding-specific entries (Findings tab) keep their finding fingerprint.
 */

/**
 * Finding fingerprint the "affected elements" list filters to, or null to show
 * every supporting finding of the recommendation.
 */
export function guidedFixSelectedFindingFp(issue) {
  return issue?._isRecLevelContext
    ? null
    : (issue?.fingerprintId || issue?.fingerprint || null);
}

/**
 * `focusIssue` sent to POST /api/guide-plan so guidance is grounded in the
 * selected finding. For rec-level context, fingerprintId is omitted so the plan
 * is scoped to the full recommendation, not just the representative finding.
 * Returns undefined when there is no issue.
 */
export function guidePlanFocusIssue(issue) {
  if (!issue) return undefined;
  return {
    message:       issue.message       || undefined,
    description:   issue.description   || undefined,
    detail:        issue.detail        || undefined,
    // Only send fingerprintId for finding-specific entries (Findings tab).
    ...(!issue._isRecLevelContext && issue.fingerprintId
      ? { fingerprintId: issue.fingerprintId }
      : {}),
  };
}

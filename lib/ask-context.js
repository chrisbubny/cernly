/**
 * lib/ask-context.js
 *
 * Client-side construction of Ask Cernly context and request bodies.
 * Extracted verbatim from app/report/[slug]/ReportClient.js (Phase 0,
 * 2026-11-29) so regression tests exercise production code. No behavior change.
 *
 * Contract (ADR-007, ADR-008; docs/guided-fix.md §3):
 *   - findingFingerprintId is forwarded only for finding-specific context;
 *     rec-level Action Plan tasks (_isRecLevelContext) send rec context only.
 *   - recFingerprint is forwarded whenever a recommendation is matched.
 *
 * Known inconsistency (docs/known-issues.md KI-15): the Guided Fix drawer's Ask
 * request (GuidedFix.js) additionally refuses a findingFingerprintId equal to
 * the rec fingerprint; this drawer path relies on _isRecLevelContext alone.
 */

/** Drawer context set when a user clicks a finding/task chip (ReportClient onAskCernly). */
export function buildAskDrawerContext(iss, suggestedQ, matchedRec, extra) {
  return {
    title: iss.message,
    category: iss.area,
    detail: iss.description || iss.detail,
    // Forward finding fingerprint only for finding-specific context.
    // Rec-level tasks (_isRecLevelContext) use rec context only — the rep
    // finding fingerprint is NOT forwarded as a focus scope for Ask.
    ...(!iss._isRecLevelContext && iss.fingerprintId
      ? { _findingFingerprintId: iss.fingerprintId }
      : {}),
    // Forward rec fingerprint for full recommendation context when available
    ...(matchedRec?.fingerprint ? { _recFingerprint: matchedRec.fingerprint } : {}),
    ...(suggestedQ ? { _initialMessage: suggestedQ } : {}),
    // Per-element context: passed when user clicks "Fix this →" on a specific item
    ...(extra?.element ? { _elementContext: extra.element } : {}),
  };
}

/** POST /api/ask body sent by AskCernlyDrawer. */
export function buildAskRequestBody({
  question, reportId, messages, findingFingerprintId, recFingerprint,
  activeStep, elementContext, detectedPlatform, userPlatform,
}) {
  return {
    question, reportId, messages: messages.slice(-6),
    ...(findingFingerprintId ? { findingFingerprintId } : {}),
    ...(recFingerprint ? { recFingerprint } : {}),
    ...(activeStep ? { activeStep } : {}),
    ...(elementContext ? { elementContext } : {}),
    ...(!detectedPlatform && userPlatform?.name ? { userPlatform } : {}),
  };
}

/**
 * findingFingerprintId to send from the Guided Fix drawer's inline Ask
 * (GuidedFix.js), or null. Rec-level contexts and fingerprints equal to the
 * rec fingerprint are never forwarded as a finding scope (ADR-007, ADR-008).
 */
export function guidedFixAskFindingScope(issue, rec) {
  return !issue?._isRecLevelContext
    && issue?.fingerprintId
    && issue.fingerprintId !== rec?.fingerprint
    ? issue.fingerprintId
    : null;
}

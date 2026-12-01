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
    question, reportId, messages: askHistory(messages),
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

/**
 * Conversation history sent to /api/ask as model context (D8): the last 6 turns,
 * excluding turns that failed. A failed request's error bubble and the question
 * that failed are display-only; they never become context as if answered.
 */
export function askHistory(messages = []) {
  return messages
    .filter(m => m && !m.failed && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
    .map(m => ({ role: m.role, content: m.content }))
    .slice(-6);
}

/**
 * Interpret a /api/ask response for both Ask clients (AskCernlyDrawer, Guided Fix
 * inline Ask). Only an HTTP 200 with non-empty `answer` is an answer; everything
 * else is a failure the UI shows as such (never as an assistant answer), with
 * Retry when the server says it is retryable.
 * @returns {{ kind: 'answer', text: string } |
 *           { kind: 'failure', message: string, retryable: boolean, allowanceReleased: boolean|null }}
 */
export function interpretAskResponse(status, data) {
  const body = data && typeof data === 'object' ? data : {};
  if (status === 200 && typeof body.answer === 'string' && body.answer.trim()) {
    return { kind: 'answer', text: body.answer };
  }
  const fallbackMessage =
      status === 422 ? 'The selected finding is no longer available in this report.'
    : status === 429 ? "You've reached your Ask Cernly limit for this month."
    : status === 401 ? 'Sign in to use Ask Cernly.'
    : status === 503 ? 'Ask Cernly is temporarily unavailable. Please try again in a moment.'
    : 'Something went wrong while answering. Please try again.';
  const retryable = typeof body.retryable === 'boolean'
    ? body.retryable
    : ![401, 422, 429].includes(status);
  return {
    kind: 'failure',
    message: typeof body.message === 'string' && body.message ? body.message : fallbackMessage,
    retryable,
    allowanceReleased: typeof body.allowanceReleased === 'boolean' ? body.allowanceReleased : null,
  };
}

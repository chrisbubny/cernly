/**
 * lib/guide-progress.js
 *
 * Guided Fix progress contract between GuidedFix.js and /api/work-items (KI-26 fix,
 * Step 2 PR 4; docs/guided-fix.md §Progress). Client-safe; also used by the route to
 * validate what it stores.
 *
 * Identity (unchanged, ADR-009): a work item is (user, recFingerprint, scope_key),
 * where scope_key comes from pageUrl via lib/store.js deriveWorkItemScopeKey. The user
 * is always the signed-in caller (server side), so progress is never written to
 * another user's work item.
 *
 *   PATCH /api/work-items  { recFingerprint, pageUrl, guideProgress }   ← save
 *   GET   /api/work-items?url=…  → { workItems: { [recFp]: { guideProgress, … } } }  ← restore
 */

export const GUIDE_STEP_MAX = 3;               // understand, prepare, fix, verify
export const GUIDE_ROLES = ['owner', 'cms-admin', 'developer'];
const MAX_COMPLETED = 50;
const MAX_STEP_KEY = 120;

/**
 * Keep only well-formed progress fields. Unknown fields are dropped; invalid values
 * are omitted (never coerced), so a partial save cannot corrupt the others.
 * @returns {{ step?: number, role?: string, completedSteps?: string[] }}
 */
export function sanitizeGuideProgress(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  const out = {};
  if (Number.isInteger(input.step) && input.step >= 0 && input.step <= GUIDE_STEP_MAX) out.step = input.step;
  if (GUIDE_ROLES.includes(input.role)) out.role = input.role;
  if (Array.isArray(input.completedSteps)) {
    out.completedSteps = [...new Set(input.completedSteps
      .filter(k => typeof k === 'string' && k.length > 0 && k.length <= MAX_STEP_KEY))]
      .slice(0, MAX_COMPLETED);
  }
  return out;
}

/** PATCH body the API requires. Null when the request could not be scoped. */
export function buildGuideProgressPatch({ recFingerprint, pageUrl, progress }) {
  if (!recFingerprint || !pageUrl) return null;
  return { recFingerprint, pageUrl, guideProgress: sanitizeGuideProgress(progress) };
}

/** Saved progress from a work item as GET returns it (`guideProgress`), or null. */
export function readGuideProgress(workItem) {
  const p = workItem?.guideProgress;
  if (!p || typeof p !== 'object') return null;
  const clean = sanitizeGuideProgress(p);
  return Object.keys(clean).length ? clean : null;
}

/**
 * lib/coverage-copy.js
 *
 * Canonical assessment-category labels and the coverage-limitations copy, shared
 * by every consumer (decision D2, 2026-11-29; requirement 7: one production path):
 *   - lib/analyzers/ai.js         buildCoverageSummary (assessment), summary fallback text
 *   - app/report/[slug]/ReportClient.js  partial-scan banner, no-coverage overview,
 *                                        Action Plan unavailable state
 *   - app/api/report/[slug]/pdf           cover (coverage copy), Action Plan / Next Steps
 *
 * Client-safe: no server imports.
 */

export const CATEGORY_KEYS = ['performance', 'seo', 'security', 'accessibility'];

export const CATEGORY_LABELS = {
  performance:   'Performance',
  seo:           'SEO',
  security:      'Security',
  accessibility: 'Accessibility',
};

/** Canonical label for a category key; unknown keys are capitalised, never dropped. */
export function categoryLabel(key) {
  if (CATEGORY_LABELS[key]) return CATEGORY_LABELS[key];
  const s = String(key || '');
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** "A" · "A and B" · "A, B and C" — labels in canonical category order. */
export function formatCategoryList(keys = []) {
  const order = k => { const i = CATEGORY_KEYS.indexOf(k); return i === -1 ? CATEGORY_KEYS.length : i; };
  const labels = [...new Set(keys)].sort((a, b) => order(a) - order(b)).map(categoryLabel);
  if (labels.length <= 1) return labels[0] || '';
  return `${labels.slice(0, -1).join(', ')} and ${labels.at(-1)}`;
}

export const ALL_CATEGORIES_UNAVAILABLE =
  'None of the four assessment categories could be completed. ' +
  'This scan does not contain sufficient data to assess your website.';

export const NO_COVERAGE_HEADLINE = 'This scan could not assess your website.';

// Action Plan when noCategoryCompleted(): no recommendation can be supported by scan
// data, so the plan is unavailable rather than empty ("no issues") or stale. Shared by
// the interactive report (ReportClient) and the PDF (ActionPlanPage).
export const ACTION_PLAN_UNAVAILABLE_TITLE = 'Action plan unavailable';
export const ACTION_PLAN_UNAVAILABLE_BODY =
  'This scan did not collect enough data to identify improvements to your website, ' +
  'so there are no recommendations to act on. Run a new scan to try again.';

/**
 * Coverage-limitations sentence for the categories that did not complete,
 * or null when every category completed.
 */
export function coverageLimitations(failedKeys = []) {
  const failed = [...new Set(failedKeys)];
  if (failed.length === 0) return null;
  if (CATEGORY_KEYS.every(k => failed.includes(k))) return ALL_CATEGORIES_UNAVAILABLE;
  const one = failed.length === 1;
  return `${formatCategoryList(failed)} could not be assessed during this scan. ` +
    `Results for ${one ? 'this category are' : 'these categories are'} unavailable.`;
}

/**
 * True only when the scan recorded a status for all four categories and none
 * completed. Reports without per-category statuses (older scans) return false:
 * missing history is never read as a failure or a pass (requirement 6).
 */
export function noCategoryCompleted(auditStatuses) {
  if (!auditStatuses || typeof auditStatuses !== 'object') return false;
  if (!CATEGORY_KEYS.every(k => auditStatuses[k] && typeof auditStatuses[k] === 'object')) return false;
  return CATEGORY_KEYS.every(k => auditStatuses[k].status !== 'completed');
}

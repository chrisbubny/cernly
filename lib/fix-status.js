/**
 * lib/fix-status.js
 *
 * Action Plan fix-lifecycle status display (app/report/[slug]/ReportClient.js:
 * FixCard and the Action plan status tally). Extracted verbatim from
 * ReportClient.js (Step 1, 2026-11-29) so tests exercise production code
 * (ADR-018). No behavior change.
 *
 * Contract (ADR-002, docs/guided-fix.md):
 *   - A server verifiedStatus wins over the user's own workflow status.
 *   - "Likely resolved" (fixed) only comes from server verification; a user
 *     marking a fix complete stays "Awaiting verification".
 */

/* Status config for fix lifecycle */
export const FIX_STATUSES = {
  open:           { label: 'Open',                    color: '#efa642', bg: '#fff8ee' },
  in_progress:    { label: 'In progress',             color: '#3687fa', bg: '#eef5ff' },
  verify:         { label: 'Awaiting verification',   color: '#7948f6', bg: '#f1edff' },
  fixed:          { label: 'Likely resolved',         color: '#19b987', bg: '#edf9f4' },
  still_open:     { label: 'Still detected',          color: '#ef6473', bg: '#fff0f2' },
  dismissed:      { label: 'Dismissed',               color: '#b0b4c8', bg: '#f4f5fb' },
  unable_verify:  { label: 'Unable to verify',        color: '#83899c', bg: '#f4f5fb' },
};

/** Map verified_status from server to display FIX_STATUS key; otherwise the user's own workflow status. */
export function effectiveStatusKey(verifiedStatus, persistedStatus) {
  if (verifiedStatus === 'likely_resolved')    return 'fixed';
  if (verifiedStatus === 'still_detected')     return 'still_open';
  if (verifiedStatus === 'partially_resolved') return 'still_open';
  if (verifiedStatus === 'unable_to_verify')   return 'unable_verify';
  return persistedStatus; // user's own workflow status
}

/**
 * Work-item status tally shown under the Action plan heading.
 *
 * Known issue KI-27: work items are looked up by the task's finding fingerprint
 * (issue.fingerprintId), but rec-backed tasks store status under the rec
 * fingerprint (ADR-009, lib/rec-map.js workItemKey), so their status is not
 * counted here. Characterized in lib/__tests__/milestone1.test.mjs.
 */
export function tallyActionPlanStatuses(priorities, workItems) {
  const counts = { open: 0, in_progress: 0, verify: 0, fixed: 0, still_open: 0, unable_verify: 0 };
  priorities.forEach(issue => {
    const fp = issue.fingerprintId || issue.fingerprint || '';
    const wi = workItems[fp];
    const vs = wi?.verifiedStatus;
    const us = wi?.userStatus || 'open';
    const key = effectiveStatusKey(vs, us);
    if (counts[key] !== undefined) counts[key]++;
  });
  return counts;
}

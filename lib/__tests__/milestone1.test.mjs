/**
 * milestone1.test.mjs — Guided Product Experience Milestone 1 tests
 *
 * Covers:
 *   Suite 1 — FIX_STATUSES labels and completeness
 *   Suite 2 — effectiveStatusKey logic (including unable_to_verify)
 *   Suite 3 — work-item status tally logic
 *   Suite 4 — URL param ?rec= parsing produces correct intent
 *   Suite 5 — Cernly's Take next-step impact field priority chain
 *
 * Run: node --import ./lib/__tests__/alias-loader.mjs --test lib/__tests__/milestone1.test.mjs
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

// PRODUCTION code (ADR-018). FIX_STATUSES, the status mapping and the tally were
// parsed out of ReportClient.js source or mirrored here (KI-25, KI-22); they are now
// extracted verbatim into lib/fix-status.js and used by ReportClient.
// Suites 4 (?rec= deep link) and 5 (Cernly's Take impact text) are rendered-UI
// behaviour and moved to __tests__/browser/report-ui.spec.mjs (npm run test:browser).
import { FIX_STATUSES, effectiveStatusKey, tallyActionPlanStatuses } from '../fix-status.js';
import { buildPriorityTasks } from '../priority-tasks.js';
import { buildBaseRecommendations } from '../recommendations.js';
import { workItemKey, resolveTaskWorkItem } from '../rec-map.js';

const parseFIX_STATUSES = () => Object.fromEntries(Object.entries(FIX_STATUSES).map(([k, v]) => [k, v.label]));
// FixCard passes `workItem?.userStatus || 'open'` as the persisted status.
const deriveEffectiveKey = (verifiedStatus, userStatus) => effectiveStatusKey(verifiedStatus, userStatus || 'open');
const tallyStatuses = tallyActionPlanStatuses;

// ─────────────────────────────────────────────────────────────────────────────
// Suite 1 — FIX_STATUSES labels and completeness
// ─────────────────────────────────────────────────────────────────────────────

describe('Milestone 1 — FIX_STATUSES labels', () => {

  it('FIX_STATUSES contains all seven required keys', () => {
    const st = parseFIX_STATUSES();
    const required = ['open', 'in_progress', 'verify', 'fixed', 'still_open', 'dismissed', 'unable_verify'];
    for (const key of required) {
      assert.ok(key in st, `FIX_STATUSES must include "${key}" key`);
    }
  });

  it('"verify" label is "Awaiting verification" (not "Ready to verify")', () => {
    const st = parseFIX_STATUSES();
    assert.equal(
      st.verify,
      'Awaiting verification',
      '"verify" state must be labelled "Awaiting verification" to match the six-state spec',
    );
    assert.notEqual(st.verify, 'Ready to verify', 'Old label "Ready to verify" must be removed');
  });

  it('"unable_verify" label exists and is user-readable', () => {
    const st = parseFIX_STATUSES();
    assert.ok(st.unable_verify, '"unable_verify" must have a non-empty label');
    assert.ok(
      st.unable_verify.toLowerCase().includes('unable') || st.unable_verify.toLowerCase().includes('verify'),
      '"unable_verify" label must convey inability to verify',
    );
  });

  it('"fixed" label reflects verification language ("likely" or "verified")', () => {
    const st = parseFIX_STATUSES();
    assert.ok(
      st.fixed.toLowerCase().includes('likely') || st.fixed.toLowerCase().includes('verified'),
      '"fixed" label should convey server-side verification semantics',
    );
  });

  it('none of the seven keys are missing a label', () => {
    const st = parseFIX_STATUSES();
    for (const [key, label] of Object.entries(st)) {
      assert.ok(typeof label === 'string' && label.length > 0, `FIX_STATUSES.${key} label must be a non-empty string`);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Suite 2 — effectiveStatusKey logic
// ─────────────────────────────────────────────────────────────────────────────

describe('Milestone 1 — effectiveStatusKey mapping', () => {

  it('likely_resolved → "fixed"', () => {
    assert.equal(deriveEffectiveKey('likely_resolved', 'verify'), 'fixed');
  });

  it('still_detected → "still_open"', () => {
    assert.equal(deriveEffectiveKey('still_detected', 'verify'), 'still_open');
  });

  it('partially_resolved → "still_open"', () => {
    assert.equal(deriveEffectiveKey('partially_resolved', 'verify'), 'still_open');
  });

  it('unable_to_verify → "unable_verify" (new in Milestone 1)', () => {
    assert.equal(deriveEffectiveKey('unable_to_verify', 'verify'), 'unable_verify',
      'unable_to_verify must map to its own display state, not fall through to user status');
  });

  it('null verifiedStatus preserves userStatus "in_progress"', () => {
    assert.equal(deriveEffectiveKey(null, 'in_progress'), 'in_progress');
  });

  it('null verifiedStatus + null userStatus → "open" (default)', () => {
    assert.equal(deriveEffectiveKey(null, null), 'open');
  });

  it('clicking "Mark complete" → userStatus "verify" does NOT become "fixed" on its own', () => {
    // "fixed" requires verifiedStatus from the server, not just userStatus
    const key = deriveEffectiveKey(null, 'verify');
    assert.equal(key, 'verify',
      '"verify" userStatus must stay "verify" — server scan is needed to produce "fixed"');
    assert.notEqual(key, 'fixed', 'clicking Mark complete alone must NOT show "Likely resolved"');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Suite 3 — work-item status tally (renderActionPlan summary bar)
// ─────────────────────────────────────────────────────────────────────────────

describe('Milestone 1 — work-item status tally', () => {

  const priorities = [
    { fingerprintId: 'fp-a' },
    { fingerprintId: 'fp-b' },
    { fingerprintId: 'fp-c' },
    { fingerprintId: 'fp-d' },
    { fingerprintId: 'fp-e' },
  ];

  it('all-open when no workItems tracked', () => {
    const counts = tallyStatuses(priorities, {});
    assert.equal(counts.open, 5);
    assert.equal(counts.in_progress, 0);
    assert.equal(counts.fixed, 0);
  });

  it('counts mix of user statuses correctly', () => {
    const workItems = {
      'fp-a': { userStatus: 'in_progress', verifiedStatus: null },
      'fp-b': { userStatus: 'verify',      verifiedStatus: null },
      'fp-c': { userStatus: 'open',        verifiedStatus: null },
    };
    const counts = tallyStatuses(priorities, workItems);
    assert.equal(counts.open,        3); // fp-c, fp-d, fp-e (no workItem → open)
    assert.equal(counts.in_progress, 1);
    assert.equal(counts.verify,      1);
  });

  it('server verifiedStatus overrides userStatus for tally', () => {
    const workItems = {
      'fp-a': { userStatus: 'verify', verifiedStatus: 'likely_resolved' },
      'fp-b': { userStatus: 'verify', verifiedStatus: 'still_detected' },
      'fp-c': { userStatus: 'verify', verifiedStatus: 'unable_to_verify' },
    };
    const counts = tallyStatuses(priorities, workItems);
    assert.equal(counts.fixed,         1, 'likely_resolved → fixed');
    assert.equal(counts.still_open,    1, 'still_detected → still_open');
    assert.equal(counts.unable_verify, 1, 'unable_to_verify → unable_verify');
    assert.equal(counts.verify,        0, 'userStatus "verify" should be superseded by verifiedStatus');
  });

  it('partially_resolved adds to still_open not its own bucket', () => {
    const workItems = {
      'fp-a': { userStatus: 'verify', verifiedStatus: 'partially_resolved' },
    };
    const counts = tallyStatuses(priorities, workItems);
    assert.equal(counts.still_open, 1);
  });

  it('total tally always equals priorities.length', () => {
    const workItems = {
      'fp-a': { userStatus: 'in_progress', verifiedStatus: null },
      'fp-b': { userStatus: 'verify',      verifiedStatus: 'likely_resolved' },
    };
    const counts = tallyStatuses(priorities, workItems);
    const total = Object.values(counts).reduce((s, n) => s + n, 0);
    assert.equal(total, priorities.length, 'tally must account for every priority item exactly once');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// KI-27 (characterization) — tally ignores rec-keyed work items
// ─────────────────────────────────────────────────────────────────────────────

describe('KI-27 (characterization): Action plan tally and rec-keyed work items', () => {
  // A rec-backed Action plan task carries its representative finding fingerprint in
  // fingerprintId and the rec fingerprint in _recFingerprint. Status changes are
  // stored under _recFingerprint (ADR-009). The tally looks up fingerprintId.
  const issues = [{ fingerprintId: 'a11y:images_missing_alt', canonicalFingerprintId: 'a11y:images_missing_alt', source: 'a11y', checkId: 'images_missing_alt', severity: 'critical', area: 'Accessibility', message: '4 images missing alt text' }];
  const [task] = buildPriorityTasks(issues, buildBaseRecommendations(issues, {}));
  // Status as handleStatusChange stores it (lib/rec-map.js workItemKey):
  const workItems = { [workItemKey(task)]: { userStatus: 'in_progress', verifiedStatus: null } };

  it('precondition: the task is rec-backed and FixCard resolves its status', () => {
    assert.ok(task._recFingerprint && task._recFingerprint !== task.fingerprintId);
    assert.equal(resolveTaskWorkItem(task, workItems).userStatus, 'in_progress');
  });

  it('a rec-backed task marked in progress is tallied as open', () => {
    const counts = tallyStatuses([task], workItems);
    assert.equal(counts.in_progress, 0, 'KI-27: status stored under the rec fingerprint is not found');
    assert.equal(counts.open, 1);
    // When KI-27 is fixed: counts.in_progress === 1 (same lookup as FixCard, lib/rec-map.js resolveTaskWorkItem).
  });
});

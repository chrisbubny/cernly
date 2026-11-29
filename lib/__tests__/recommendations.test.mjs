// Tests for lib/recommendations.js
// Run with: node --test lib/__tests__/recommendations.test.mjs
// (Node 18+ built-in test runner, no test framework needed)

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

// Tests import the PRODUCTION implementation (ADR-018; was an inline copy — KI-25).
import { RECOMMENDATION_GROUPS, groupIssues, calcPriority, buildBaseRecommendations } from '../recommendations.js';


// ----------------------------------------------------------------
// groupIssues
// ----------------------------------------------------------------
describe('groupIssues', () => {
  it('groups a Lighthouse finding into the correct group', () => {
    const issues = [
      { fingerprintId: 'lh:unused-javascript', source: 'lighthouse', severity: 'warning' },
    ];
    const grouped = groupIssues(issues);
    assert.ok('js-overhead' in grouped, 'should create js-overhead group');
    assert.equal(grouped['js-overhead'].length, 1);
  });

  it('groups an SEO finding into seo-meta', () => {
    const issues = [
      { fingerprintId: 'seo:title_missing', source: 'seo', severity: 'critical' },
    ];
    const grouped = groupIssues(issues);
    assert.ok('seo-meta' in grouped);
  });

  it('groups multiple findings into the same group', () => {
    const issues = [
      { fingerprintId: 'lh:unused-javascript', source: 'lighthouse', severity: 'warning' },
      { fingerprintId: 'lh:bootup-time', source: 'lighthouse', severity: 'warning' },
    ];
    const grouped = groupIssues(issues);
    assert.equal(grouped['js-overhead'].length, 2);
  });

  it('returns empty object when no issues match any group', () => {
    const issues = [
      { fingerprintId: 'unknown:some_check', source: 'unknown', severity: 'info' },
    ];
    const grouped = groupIssues(issues);
    assert.equal(Object.keys(grouped).length, 0);
  });

  it('handles prefix matching for Lighthouse aria audits', () => {
    const issues = [
      { fingerprintId: 'lh:aria-hidden-body', source: 'lighthouse', severity: 'warning' },
      { fingerprintId: 'lh:aria-allowed-attr', source: 'lighthouse', severity: 'critical' },
    ];
    const grouped = groupIssues(issues);
    assert.ok('accessibility-barriers' in grouped);
    assert.equal(grouped['accessibility-barriers'].length, 2);
  });

  it('does not match a finding to wrong group even if prefix is substring', () => {
    // 'ssl:http_no_redirect' should only match https-enforcement, not security-headers
    const issues = [
      { fingerprintId: 'ssl:http_no_redirect', source: 'ssl', severity: 'warning' },
    ];
    const grouped = groupIssues(issues);
    assert.ok('https-enforcement' in grouped, 'should be in https-enforcement');
    assert.ok(!('security-headers' in grouped), 'should NOT be in security-headers');
  });

  it('handles empty issues array', () => {
    assert.deepEqual(groupIssues([]), {});
  });

  it('handles issues with no fingerprintId', () => {
    const issues = [{ source: 'seo', severity: 'warning' }]; // no fingerprintId
    const grouped = groupIssues(issues);
    assert.equal(Object.keys(grouped).length, 0);
  });
});

// ----------------------------------------------------------------
// calcPriority
// ----------------------------------------------------------------
describe('calcPriority', () => {
  it('returns critical when a critical finding is present', () => {
    const issues = [{ severity: 'critical' }];
    assert.equal(calcPriority('seo-meta', issues), 'critical');
  });

  it('returns high for multiple warnings in js-overhead (default high)', () => {
    const issues = [{ severity: 'warning' }, { severity: 'warning' }];
    // score = 8 → computed = high; default = high → result = high
    assert.equal(calcPriority('js-overhead', issues), 'high');
  });

  it('never downgrades below group default priority', () => {
    // https-enforcement has defaultPriority = 'critical'
    // Even with a single info finding (score 1 → low), should still be critical
    const issues = [{ severity: 'info' }];
    assert.equal(calcPriority('https-enforcement', issues), 'critical');
  });

  it('upgrades above default when findings are severe', () => {
    // security-headers default = 'medium'
    // Two critical findings → score = 20 → computed = 'critical'
    const issues = [{ severity: 'critical' }, { severity: 'critical' }];
    assert.equal(calcPriority('security-headers', issues), 'critical');
  });

  it('returns low for a single info finding in a low-default group', () => {
    const issues = [{ severity: 'info' }];
    // Adds an 'image-optimization' equivalent with low default
    // — use security-headers (medium default) to test lower bound
    // score = 1 → low; default = medium → medium
    assert.equal(calcPriority('security-headers', issues), 'medium');
  });

  it('returns low for unknown group key', () => {
    assert.equal(calcPriority('nonexistent-group', [{ severity: 'critical' }]), 'low');
  });
});

// ----------------------------------------------------------------
// buildBaseRecommendations
// ----------------------------------------------------------------
describe('buildBaseRecommendations', () => {
  it('returns one recommendation per matched group', () => {
    const issues = [
      { fingerprintId: 'lh:unused-javascript', source: 'lighthouse', severity: 'warning' },
      { fingerprintId: 'seo:title_missing',    source: 'seo',        severity: 'critical' },
    ];
    const recs = buildBaseRecommendations(issues);
    assert.equal(recs.length, 2);
  });

  it('sorts critical priority before high', () => {
    const issues = [
      { fingerprintId: 'lh:unused-javascript', source: 'lighthouse', severity: 'warning' }, // → high
      { fingerprintId: 'seo:title_missing',    source: 'seo',        severity: 'critical' }, // → critical
    ];
    const recs = buildBaseRecommendations(issues);
    assert.equal(recs[0].priority, 'critical');
    assert.equal(recs[1].priority, 'high');
  });

  it('includes finding_fingerprints array', () => {
    const issues = [
      { fingerprintId: 'lh:unused-javascript', source: 'lighthouse', severity: 'warning', message: 'Unused JS' },
      { fingerprintId: 'lh:bootup-time',       source: 'lighthouse', severity: 'warning', message: 'Long JS execution' },
    ];
    const recs = buildBaseRecommendations(issues);
    const jsRec = recs.find(r => r.fingerprint === 'js-overhead');
    assert.ok(jsRec, 'should have js-overhead rec');
    assert.ok(jsRec.finding_fingerprints.includes('lh:unused-javascript'));
    assert.ok(jsRec.finding_fingerprints.includes('lh:bootup-time'));
  });

  it('marks confidence high when any finding is critical', () => {
    const issues = [
      { fingerprintId: 'seo:title_missing', source: 'seo', severity: 'critical' },
    ];
    const recs = buildBaseRecommendations(issues);
    assert.equal(recs[0].confidence, 'high');
  });

  it('marks confidence medium with 2+ findings of non-critical severity', () => {
    const issues = [
      { fingerprintId: 'lh:unused-javascript', source: 'lighthouse', severity: 'warning' },
      { fingerprintId: 'lh:bootup-time',       source: 'lighthouse', severity: 'warning' },
    ];
    const recs = buildBaseRecommendations(issues);
    const jsRec = recs.find(r => r.fingerprint === 'js-overhead');
    assert.equal(jsRec.confidence, 'medium');
  });

  // The inline copy predated ADR-012: an unmatched critical/warning finding now gets
  // its own per-finding rec. The original intent (no GROUP rec without a matching
  // group) is kept; the per-finding contract is asserted alongside it.
  it('emits no group rec when no issues match any group', () => {
    const issues = [
      { fingerprintId: 'unknown:something', source: 'unknown', severity: 'warning', message: 'Unknown check' },
    ];
    const recs = buildBaseRecommendations(issues);
    assert.equal(recs.filter(r => r.rec_type === 'group').length, 0);
  });

  it('ADR-012: an unmatched warning becomes exactly one per-finding rec keyed by its canonical ID', () => {
    const issues = [
      { fingerprintId: 'unknown:something', source: 'unknown', severity: 'warning', message: 'Unknown check' },
    ];
    const recs = buildBaseRecommendations(issues);
    assert.equal(recs.length, 1);
    assert.equal(recs[0].rec_type, 'finding');
    assert.equal(recs[0].fingerprint, 'unknown:something');
    assert.equal(recs[0].priority, 'medium');
  });

  it('returns empty array when the only unmatched issue is info-level', () => {
    const issues = [
      { fingerprintId: 'unknown:something', source: 'unknown', severity: 'info', message: 'Unknown check' },
    ];
    assert.deepEqual(buildBaseRecommendations(issues), []);
  });

  it('does not include AI-enriched marker on base recommendations', () => {
    const issues = [
      { fingerprintId: 'lh:unused-javascript', source: 'lighthouse', severity: 'warning' },
    ];
    const recs = buildBaseRecommendations(issues);
    assert.equal(recs[0].aiEnriched, false);
  });

  it('handles empty issues array', () => {
    assert.deepEqual(buildBaseRecommendations([]), []);
  });
});

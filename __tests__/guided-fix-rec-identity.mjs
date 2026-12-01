/**
 * Regression tests: Guided Fix issue identity threading.
 *
 * The selected issue must stay the authoritative context throughout Guided Fix:
 * the drawer heading, the Ask scope, and the guide-plan focus.
 *
 * Converted 2026-11-29 (Phase 0). The previous version only searched source
 * text. Behavior is now exercised through production code:
 *   B1  GuidedFix.js rendered with react-dom/server (real component) — the
 *       heading shows the selected issue, falling back to the rec title.
 *   B2  lib/ask-context.js guidedFixAskFindingScope() — the rule GuidedFix.js
 *       uses when its inline Ask forwards findingFingerprintId.
 *   B3  guide-plan focusIssue sanitisation and the SELECTED FINDING prompt block
 *       are exercised through the real handler in guide-plan-regression.mjs.
 *
 * STRUCTURAL GUARDS (section S) remain source checks. They assert that removed
 * workarounds stay removed and that React state wiring exists. They are NOT
 * behavioral coverage. The browser harness now exists (npm run test:browser);
 * replacing these guards with browser interactions is tracked as KI-28.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
require('@swc/register')({
  jsc: { parser: { syntax: 'ecmascript', jsx: true }, transform: { react: { runtime: 'automatic' } }, baseUrl: ROOT, paths: { '@/*': ['./*'] } },
  module: { type: 'commonjs' },
});
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const GuidedFix = require(path.join(ROOT, 'app/report/[slug]/GuidedFix.js')).default;
const { guidedFixAskFindingScope } = await import('../lib/ask-context.js');

const rec = { fingerprint: 'image-optimization', title: 'Optimize images', category: 'Performance', supporting_findings: [], finding_fingerprints: ['lh:image-delivery-insight'] };
const render = issue => renderToStaticMarkup(React.createElement(GuidedFix, { rec, issue, reportId: 's', domain: 'site.test', onClose() {} }));

test('B1. heading shows the selected issue, not the rec title', () => {
  const html = render({ message: 'Improve image delivery', fingerprintId: 'lh:image-delivery-insight' });
  assert.match(html, /Improve image delivery/);
});

test('B1. heading falls back to the rec title without an issue', () => {
  assert.match(render(null), /Optimize images/);
});

test('B2. finding-specific issue forwards its fingerprint to Ask', () => {
  assert.equal(guidedFixAskFindingScope({ fingerprintId: 'lh:image-delivery-insight' }, rec), 'lh:image-delivery-insight');
});

test('B2. rec-level context never forwards a finding scope (ADR-008)', () => {
  assert.equal(guidedFixAskFindingScope({ fingerprintId: 'lh:image-delivery-insight', _isRecLevelContext: true }, rec), null);
});

test('B2. a rec fingerprint is never sent as a finding fingerprint (ADR-007)', () => {
  assert.equal(guidedFixAskFindingScope({ fingerprintId: 'image-optimization' }, rec), null);
  assert.equal(guidedFixAskFindingScope(null, rec), null);
  assert.equal(guidedFixAskFindingScope({}, rec), null);
});

// ── S. Structural guards (source checks — see header) ─────────────────────────
const src = f => readFileSync(path.join(ROOT, f), 'utf8');
const reportClient = src('app/report/[slug]/ReportClient.js');
const guidedFix = src('app/report/[slug]/GuidedFix.js');

test('S1. removed workarounds stay removed', () => {
  for (const banned of ['FINGERPRINT_GROUP_CORRECTIONS', 'guidedFixHidden', '_fromGuidedFix', '_seedMessages', '_initialExpanded']) {
    assert.ok(!reportClient.includes(banned), `${banned} must not return to ReportClient.js`);
  }
  assert.ok(!/visibility:\s*'hidden'/.test(reportClient), 'no visibility:hidden wrapper around GuidedFix');
  assert.ok(!guidedFix.includes('onExpandChat'), 'expansion is width-only; no onExpandChat');
});

test('S2. every onGuide call site passes the issue (state wiring; browser test pending)', () => {
  assert.ok([...reportClient.matchAll(/onGuide\s*\([^)]*,\s*iss/g)].length >= 2);
  assert.equal([...reportClient.matchAll(/onGuide\s*\(\s*(?:rec|r)\s*\)/g)].length, 0);
  assert.ok(reportClient.includes('setGuidedFixIssue'));
});

test('S3. closing Guided Fix clears both rec and issue (state wiring; browser test pending)', () => {
  assert.match(reportClient, /onClose\s*=\s*\{\s*\(\)\s*=>\s*\{[^}]*setGuidedFixRec\(null\)[^}]*setGuidedFixIssue\(null\)/);
});

test('S4. expand state drives panel width (browser test pending)', () => {
  assert.ok(guidedFix.includes('setExpanded'));
  assert.ok(/maxWidth:\s*expanded \?/.test(guidedFix));
});

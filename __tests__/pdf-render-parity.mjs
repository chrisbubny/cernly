/**
 * __tests__/pdf-render-parity.mjs
 *
 * Verifies the fixture generator and the production PDF route share one
 * rendering path, then renders fixtures through the production ReportPDF and
 * checks the extracted text.
 *
 * Run: node __tests__/pdf-render-parity.mjs   (requires pdftotext / poppler-utils)
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
let passed = 0;
const ok = msg => { passed++; console.log(`  ✓ ${msg}`); };

// ── 1. Static: one rendering path ─────────────────────────────────────────────
const routeSrc   = fs.readFileSync(path.join(ROOT, 'app/api/report/[slug]/pdf/route.js'), 'utf8');
const fixtureSrc = fs.readFileSync(path.join(ROOT, 'scripts/render-pdf-fixture.cjs'), 'utf8');

assert.match(routeSrc, /import ReportPDF, \{ resolvePageSize \} from '\.\/ReportPDF\.js'/);
assert.match(routeSrc, /renderToBuffer\(\s*React\.createElement\(ReportPDF, \{ report: \{ \.\.\.report, recommendations \}, size: pageSize \}\)/);
ok('route renders production ReportPDF with report + recommendations');

assert.match(fixtureSrc, /require\(path\.join\(ROOT, 'app\/api\/report\/\[slug\]\/pdf\/ReportPDF\.js'\)\)/);
assert.match(fixtureSrc, /renderToBuffer\(React\.createElement\(ReportPDF, \{ report, size: resolvePageSize\(size\) \}\)\)/);
for (const forbidden of [/StyleSheet\.create/, /\bDocument\b,/, /e\(Page\b/, /function CoverPage/, /function FindingsPage/]) {
  assert.doesNotMatch(fixtureSrc, forbidden, `fixture must not re-implement layout (${forbidden})`);
}
ok('fixture generator requires the same ReportPDF module and re-implements no components');

assert.doesNotMatch(fixtureSrc, /analyzerStatuses/, 'fixture must use production auditStatuses');
assert.doesNotMatch(fixtureSrc, /more images also missing/i, 'fixture must not contain fabricated evidence rows');
assert.doesNotMatch(fixtureSrc, /\bbytes: \d/, 'fixture must use production totalBytes field');
ok('fixture data uses production field shapes (auditStatuses, totalBytes, totalDetected)');

// ── 2. Runtime: render fixtures through production ReportPDF ─────────────────
const fixtures            = require(path.join(ROOT, 'scripts/render-pdf-fixture.cjs')); // registers @swc/register
const { default: ReportPDF, resolvePageSize } = require(path.join(ROOT, 'app/api/report/[slug]/pdf/ReportPDF.js'));
const { renderToBuffer }  = require('@react-pdf/renderer');
const React               = require('react');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cernly-pdf-parity-'));
async function pages(report) {
  const buf  = await renderToBuffer(React.createElement(ReportPDF, { report, size: resolvePageSize('letter') }));
  const file = path.join(tmp, `${Math.random().toString(36).slice(2)}.pdf`);
  fs.writeFileSync(file, buf);
  const text = execFileSync('pdftotext', ['-layout', file, '-'], { encoding: 'utf8' });
  return text.split('\f').map(p => p.replace(/\s+/g, ' '));
}

{
  const p = await pages(fixtures.fixtureFailedLighthouse);
  assert.match(p[0], /PARTIAL ANALYSIS/);
  assert.match(p[0], /The executive summary reflects only analyzers that produced data/);
  assert.match(p[0], /Performance data unavailable — accessibility and security issues detected/);
  const all = p.join(' ');
  assert.match(all, /Performance Failed/, 'Methodology reads auditStatuses');
  assert.match(all, /Disable TLS 1\.0 and TLS 1\.1/, 'Action Plan uses recommendation actions');
  assert.match(all, /6 of 11 detected elements listed/);
  ok('failed-analyzer fixture: verified narrative shown, status Failed, evidence disclosure present');
}
{
  const p = await pages(fixtures.fixtureStaleAssessment);
  assert.match(p[0], /The automated summary is not shown because it could not be verified/);
  assert.doesNotMatch(p[0], /excellent at under 1 s/, 'stale headline must not render');
  assert.doesNotMatch(p[0], /Core Web Vitals are all in the good range/, 'stale summary must not render');
  assert.doesNotMatch(p[0], /Fast first contentful paint/, 'strength from failed category must not render');
  assert.doesNotMatch(p[0], /EXECUTIVE SUMMARY/);
  ok('stale legacy assessment: free-form headline, summary and Performance strength withheld and disclosed');
}
{
  const p = await pages(fixtures.fixtureReport);
  assert.doesNotMatch(p[0], /PARTIAL ANALYSIS/);
  assert.match(p[0], /Critical performance and accessibility barriers are limiting reach/);
  const all = p.join(' ');
  for (const img of ['hero-banner.jpg', 'services-bg.jpg', 'team-photo.jpg', 'testimonial-1.jpg', 'testimonial-2.jpg', 'testimonial-3.jpg']) {
    assert.ok(all.includes(`/images/${img}`), `alt-text evidence must list ${img}`);
  }
  assert.match(all, /\(892 KB\)/, 'Lighthouse totalBytes rendered');
  assert.match(all, /Analyzer Status Coverage/, 'Methodology table header present');
  assert.doesNotMatch(all, /Status Time Coverage/, 'no Time column when no durations are recorded');
  ok('main fixture: full narrative, every stored image path listed, byte sizes rendered');

  // Copy corrections
  assert.match(p[0], /Single-page scan · Assessment generated/, 'cover states single-page scope');
  assert.doesNotMatch(all, /✓/, 'no unsupported checkmark glyph in text layer (vector icon used)');
  assert.match(all, /findings on the scanned page across 4 categories/);
  assert.doesNotMatch(all, /Composite of Core Web Vitals/, 'TBT no longer called a Core Web Vital');
  assert.match(all, /TBT is a lab metric related to responsiveness, not a Core Web Vital/);
  assert.match(all, /does not measure the third, Interaction to Next Paint \(INP\)/);
  assert.match(all, /Element-level evidence is limited to 20 affected elements per finding/);
  assert.match(all, /6 of 11 detected elements listed\. The other 5 had no recorded source path/);
  ok('copy: single-page scope, CWV vs lab metrics, 20-item evidence limit, vector check');
}
{
  const buf = await renderToBuffer(React.createElement(ReportPDF, { report: fixtures.fixtureA4, size: resolvePageSize('a4') }));
  const file = path.join(tmp, 'a4.pdf'); fs.writeFileSync(file, buf);
  const info = execFileSync('pdfinfo', [file], { encoding: 'utf8' });
  assert.match(info, /Page size:\s+595\.\d* x 841\.\d* pts \(A4\)/, 'A4 page size');
  const letter = path.join(tmp, 'letter.pdf');
  fs.writeFileSync(letter, await renderToBuffer(React.createElement(ReportPDF, { report: fixtures.fixtureReport, size: resolvePageSize('letter') })));
  assert.match(execFileSync('pdfinfo', [letter], { encoding: 'utf8' }), /Page size:\s+612 x 792 pts \(letter\)/, 'Letter page size');
  ok('Letter and A4 render through production ReportPDF with correct page sizes');
}
{
  const unpartialNoAssess = await pages(fixtures.fixtureNoAssessment);
  assert.match(unpartialNoAssess[0], /Automated summary: performance is below average/, 'aiSummary fallback on a full scan');
  const partialNoAssess = await pages({ ...fixtures.fixtureFailedLighthouse, assessment: null,
    aiSummary: 'Your site is fast and well optimised.' });
  assert.doesNotMatch(partialNoAssess[0], /fast and well optimised/, 'unverifiable aiSummary withheld on partial scan');
  assert.match(partialNoAssess[0], /PARTIAL ANALYSIS/, 'partial notice shown even without an assessment');
  ok('aiSummary fallback: shown on full scans, withheld and disclosed on partial scans');
}

{
  // D2 copy (lib/coverage-copy.js) on the PDF cover.
  const failedAs = keys => Object.fromEntries(['performance', 'seo', 'security', 'accessibility']
    .map(k => [k, keys.includes(k) ? { status: 'failed', score: null } : { status: 'completed', score: 80 }]));
  const scoresFor = keys => Object.fromEntries(['performance', 'seo', 'security', 'accessibility']
    .map(k => [k, keys.includes(k) ? null : 80]));
  const one = await pages(fixtures.fixtureFailedLighthouse);
  assert.match(one[0], /Performance could not be assessed during this scan\. Results for this category are unavailable\./);
  const three = ['performance', 'seo', 'accessibility'];
  const p3 = await pages({ ...fixtures.fixtureFailedLighthouse, auditStatuses: failedAs(three), scores: scoresFor(three) });
  assert.match(p3[0], /Performance, SEO and Accessibility could not be assessed during this scan\. Results for these categories are unavailable\./);
  assert.doesNotMatch(p3[0], / and SEO and /);
  const all = ['performance', 'seo', 'security', 'accessibility'];
  const p4 = await pages({ ...fixtures.fixtureFailedLighthouse, auditStatuses: failedAs(all), scores: scoresFor(all),
    assessment: { headline: 'Your site is in great shape', summary: 'Everything looks healthy.', strengths: [{ finding: 'Solid foundations.' }], concerns: [], top_opportunity: { title: 'Keep it up', rationale: 'x' } },
    aiSummary: 'Analysis complete. Review the issues below for recommendations.' });
  assert.match(p4[0], /NOT ASSESSED/);
  assert.match(p4[0], /None of the four assessment categories could be completed\. This scan does not contain sufficient data to assess your website\./);
  for (const stale of [/great shape/, /Everything looks healthy/, /Solid foundations/, /Keep it up/, /Analysis complete/, /PARTIAL ANALYSIS/]) {
    assert.doesNotMatch(p4[0], stale, `nothing assessed: ${stale} must not render`);
  }
  ok('coverage copy (D2): 1, 3 and 4 unavailable categories; nothing-assessed cover shows no narrative');
}

{
  // All-failed Action Plan (D2 follow-up): shared noCategoryCompleted() + copy with the
  // interactive report. The failed-Lighthouse fixture carries real recommendations; when
  // every category failed they are not supported by scan data and must not print.
  const KEYS = ['performance', 'seo', 'security', 'accessibility'];
  const statuses = failed => Object.fromEntries(KEYS.map(k => [k, failed.includes(k) ? { status: 'failed', score: null } : { status: 'completed', score: 80 }]));
  const scoresOf = failed => Object.fromEntries(KEYS.map(k => [k, failed.includes(k) ? null : 80]));
  const base = fixtures.fixtureFailedLighthouse;
  assert.ok((base.recommendations || []).length > 0, 'fixture has stored recommendations');

  const none = (await pages({ ...base, auditStatuses: statuses(KEYS), scores: scoresOf(KEYS) })).join(' ');
  assert.match(none, /ACTION PLAN UNAVAILABLE/i);
  assert.match(none, /This scan did not collect enough data to identify improvements to your website, so there are no recommendations to act on\. Run a new scan to try again\./);
  assert.doesNotMatch(none, /Disable TLS 1\.0 and TLS 1\.1/, 'stored recommendation actions not printed');
  assert.doesNotMatch(none, /prioritized recommendation/, 'no task count');
  assert.doesNotMatch(none, /Recommended Next Steps/, 'no next-step sequence');
  assert.doesNotMatch(none, /Action Plan #\d/, 'findings carry no references to unprinted Action Plan tasks');

  const partial = (await pages({ ...base, auditStatuses: statuses(['performance', 'seo', 'accessibility']), scores: scoresOf(['performance', 'seo', 'accessibility']) })).join(' ');
  assert.doesNotMatch(partial, /ACTION PLAN UNAVAILABLE/i);
  assert.match(partial, /Disable TLS 1\.0 and TLS 1\.1/, 'partial scan keeps its recommendations');
  assert.match(partial, /prioritized recommendation/);
  assert.match(partial, /Recommended Next Steps/);
  assert.match(partial, /Action Plan #\d/, 'partial scan keeps findings → Action Plan cross-references');

  const legacy = (await pages({ ...base, auditStatuses: undefined })).join(' ');
  assert.doesNotMatch(legacy, /ACTION PLAN UNAVAILABLE/i, 'older report without statuses is not treated as nothing assessed');
  ok('Action Plan: unavailable when no category completed (stored recs withheld); partial and legacy scans keep their plan');
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\npdf-render-parity: ${passed} checks passed.`);

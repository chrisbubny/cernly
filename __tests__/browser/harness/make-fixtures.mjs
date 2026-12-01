// Builds the browser-test report fixture with PRODUCTION code:
//   PSI response (Lighthouse 13.6 shapes) → runLighthouse → assignIssueFingerprintIds
//   → buildBaseRecommendations; SEO findings go through the same identity/grouping.
// Run with the alias loader (playwright globalSetup does this):
//   node --import ./lib/__tests__/alias-loader.mjs __tests__/browser/harness/make-fixtures.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(HERE, '..', '.dist', 'fixtures.json');

const psi = { lighthouseResult: { categories: { performance: { score: 0.41 } }, audits: {
  'largest-contentful-paint': { id: 'largest-contentful-paint', title: 'Largest Contentful Paint', score: 0.12, scoreDisplayMode: 'numeric', numericValue: 6100, displayValue: '6.1 s' },
  // Exactly as Lighthouse 13.6 emits a failing LCP breakdown insight (score 0, list details).
  'lcp-breakdown-insight': { id: 'lcp-breakdown-insight', title: 'LCP breakdown', score: 0, scoreDisplayMode: 'numeric',
    description: 'Each [subpart has specific improvement strategies](https://developer.chrome.com/docs/performance/insights/lcp-breakdown). Ideally, most of the LCP time should be spent on loading the resources, not within delays.',
    details: { type: 'list', items: [
      { type: 'table', headings: [{ key: 'label' }, { key: 'duration' }], items: [
        { subpart: 'timeToFirstByte', label: 'Time to first byte', duration: 610 },
        { subpart: 'resourceLoadDelay', label: 'Resource load delay', duration: 2300 },
        { subpart: 'resourceLoadDuration', label: 'Resource load duration', duration: 1900 },
        { subpart: 'elementRenderDelay', label: 'Element render delay', duration: 1290 } ] },
      { type: 'node', selector: 'section.hero > img', snippet: '<img src="/hero.jpg">', nodeLabel: 'Hero image' } ] } },
  'image-delivery-insight': { id: 'image-delivery-insight', title: 'Improve image delivery', score: 0, scoreDisplayMode: 'metricSavings', displayValue: 'Est savings of 420 KiB',
    details: { type: 'table', headings: [], items: [{ url: 'https://site.test/hero.jpg', totalBytes: 512000, wastedBytes: 430080 }] } },
} } };

globalThis.fetch = async () => new Response(JSON.stringify(psi), { status: 200 });
for (const m of ['log', 'info', 'warn', 'error']) console[m] = () => {};

const { runLighthouse } = await import('../../../lib/analyzers/lighthouse.js');
const { assignIssueFingerprintIds } = await import('../../../lib/scoring.js');
const { buildBaseRecommendations } = await import('../../../lib/recommendations.js');

const lh = await runLighthouse('https://site.test/');
const seo = [{ source: 'seo', checkId: 'meta_desc_missing', area: 'SEO', severity: 'critical', message: 'Meta description is missing', fix: 'Add a unique meta description of 120–155 characters.' }];
const issues = assignIssueFingerprintIds([...lh.issues, ...seo]);
const recommendations = buildBaseRecommendations(issues, { lhData: lh }).map((r, i) => ({ ...r, id: i + 1 }));

const report = {
  id: 101, slug: 'fixture-slug', url: 'https://site.test/', createdAt: '2026-11-29T12:00:00.000Z',
  scores: { performance: 41, seo: 78, security: 90, accessibility: 88 },
  auditStatuses: { performance: { status: 'completed', score: 41 }, seo: { status: 'completed', score: 78 }, security: { status: 'completed', score: 90 }, accessibility: { status: 'completed', score: 88 } },
  issues, recommendations, isOwner: true, isPublic: false, paid: false,
  assessment: null, assessmentStatus: null, aiSummary: 'Automated summary fixture.', lhData: null,
};
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify({ report }, null, 1));
process.stdout.write(`fixtures: ${issues.length} issues, ${recommendations.length} recs → ${path.relative(process.cwd(), OUT)}\n`);

/**
 * Regression test — the a11y analyzer must capture element-level evidence
 * for images missing alt text, not just the count.
 *
 * Fix under test: "Cernly reported 4 images missing alt attributes but couldn't
 * identify which images."
 *
 * Runs the PRODUCTION analyzer (lib/analyzers/a11y.js → runA11yCheck) against
 * fixture HTML; only the network fetch (lib/proxy-fetch.js) is mocked.
 * (ADR-018; previously an inline copy of the extractor — KI-25.)
 */
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';

let html = '';
mock.module(new URL('../lib/proxy-fetch.js', import.meta.url).href, {
  namedExports: { proxyFetch: async () => new Response(html, { status: 200, headers: { 'content-type': 'text/html' } }) },
});
const { runA11yCheck } = await import('../lib/analyzers/a11y.js');

const ITEM_CAP = 20; // documented cap in lib/analyzers/a11y.js
async function missingAlt(page) {
  html = page;
  const res = await runA11yCheck('https://site.test/');
  return { res, issue: res.issues.find(i => i.checkId === 'images_missing_alt') || null };
}

test('only images missing alt are captured, with specific URLs and filename labels', async () => {
  const { res, issue } = await missingAlt(`
    <html lang="en"><body>
      <img src="/hero.jpg" alt="Hero image">
      <img src="/logo.png">
      <img src="https://cdn.example.com/banner.webp?v=2" class="banner">
      <img src="/icons/arrow.svg" alt="">
      <img src="/product-photo.jpg">
    </body></html>`);
  assert.equal(res.checks.imgsNoAlt, 3, 'empty alt="" is intentionally excluded');
  assert.ok(issue, 'images_missing_alt finding emitted');
  assert.equal(issue.totalDetected, 3);
  assert.equal(issue.items.length, 3);
  const urls = issue.items.map(i => i.url);
  assert.ok(urls.includes('/logo.png'));
  assert.ok(urls.includes('https://cdn.example.com/banner.webp?v=2'), 'full URL preserved');
  assert.ok(urls.includes('/product-photo.jpg'));
  const labels = issue.items.map(i => i.label);
  assert.ok(labels.includes('logo.png'));
  assert.ok(labels.includes('banner.webp'), 'label strips the query string');
  assert.ok(!urls.includes('/hero.jpg') && !urls.includes('/icons/arrow.svg'), 'images with alt are not listed');
});

test('data: URIs are counted but excluded from items', async () => {
  const { issue } = await missingAlt('<img src="data:image/png;base64,abc123"><img src="/real-image.jpg">');
  assert.equal(issue.totalDetected, 2, 'both images counted');
  assert.equal(issue.items.length, 1);
  assert.equal(issue.items[0].url, '/real-image.jpg');
});

test('no images missing alt → no finding', async () => {
  const { res, issue } = await missingAlt('<img src="/logo.png" alt="Company logo"><img src="/hero.jpg" alt="Hero">');
  assert.equal(res.checks.imgsNoAlt, 0);
  assert.equal(issue, null);
});

test(`items are capped at ${ITEM_CAP} while the count stays complete`, async () => {
  const total = ITEM_CAP + 5;
  const { issue } = await missingAlt(`<html><body>${Array.from({ length: total }, (_, i) => `<img src="/img${i}.jpg">`).join('\n')}</body></html>`);
  assert.equal(issue.totalDetected, total);
  assert.equal(issue.items.length, ITEM_CAP);
});

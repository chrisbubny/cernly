// Report UI behaviour that was previously asserted by grepping ReportClient.js
// (__tests__/implementation-pass1.mjs sections C and D — KI-25). These run the
// bundled PRODUCTION ReportClient; only /api/* is answered from fixtures.
import { test, expect } from '@playwright/test';
import { openReport, fixture } from './support.mjs';

const ok = (route, body) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
const FP = 'lh:lcp-breakdown-insight';
const outcomes = [
  { fingerprintId: 'lh:lcp-breakdown-insight', outcome: 'still_detected', message: 'LCP breakdown' },
  { fingerprintId: 'lh:largest-contentful-paint', outcome: 'likely_resolved', message: 'Largest Contentful Paint' },
];
const verifyWith = verifiedStatus => (b, route) => ok(route, { verifiedStatus, findingOutcomes: outcomes, comparabilityLevel: 'full', comparedAt: '2026-11-29T12:00:00Z', currentReportId: 101 });
const SEARCH = `?verify=${encodeURIComponent(FP)}&prevReportId=100`;

test.describe('Verification result banner', () => {
  test('?verify= runs server verification for that rec against the previous report', async ({ page }) => {
    const { calls } = await openReport(page, { search: SEARCH, verify: verifyWith('partially_resolved') });
    await expect.poll(() => calls.verify.length).toBe(1);
    expect(calls.verify[0]).toEqual({ recFingerprint: FP, previousReportId: 100, currentReportId: 101 });
  });

  test('partially resolved: shows the outcome and a "Fix remaining issue →" action that opens the Action plan', async ({ page }) => {
    await openReport(page, { search: SEARCH, verify: verifyWith('partially_resolved') });
    await expect(page.getByText('Partially resolved', { exact: true })).toBeVisible();
    const fixRemaining = page.getByRole('button', { name: 'Fix remaining issue →' });
    await expect(fixRemaining).toBeVisible();
    await fixRemaining.click();
    // The tab bar marks the active tab by style only (no aria-selected).
    await expect(page.getByRole('button', { name: /^Action plan/ })).toHaveCSS('font-weight', '800');
    await expect(page.getByRole('button', { name: /^Progress/ })).toHaveCSS('font-weight', '600');
  });

  test('"Fix remaining" is offered only for partially_resolved', async ({ page }) => {
    await openReport(page, { search: SEARCH, verify: verifyWith('still_detected') });
    await expect(page.getByText('Still detected', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: /Fix remaining/ })).toHaveCount(0);
  });

  test('"View full comparison →" (no "in Progress tab") opens Progress, where the banner is suppressed', async ({ page }) => {
    await openReport(page, { search: SEARCH, verify: verifyWith('partially_resolved') });
    await expect(page.getByText('Partially resolved', { exact: true })).toBeVisible();
    await expect(page.getByText(/View full comparison in Progress tab/)).toHaveCount(0);
    await page.getByRole('button', { name: 'View full comparison →' }).click();
    await expect(page.getByRole('button', { name: /^Progress/ })).toHaveCSS('font-weight', '800');
    await expect(page.getByText('Partially resolved', { exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'View full comparison →' })).toHaveCount(0);
  });
});

test.describe('Ask Cernly drawer expand/collapse', () => {
  test('toggle widens the drawer to min(90vw, 680px) and back, with an accessible label', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await openReport(page, { ask: (b, route) => ok(route, { answer: 'Answer.' }) });
    await page.getByRole('button', { name: /^Action plan/ }).click();
    await page.getByText('LCP breakdown', { exact: true }).first().click();
    await page.getByRole('button', { name: 'Why is this happening?' }).first().click();
    const expand = page.getByRole('button', { name: 'Expand panel' });
    await expect(expand).toBeVisible();
    const panel = page.getByText('Ask Cernly AI', { exact: true })
      .locator('xpath=ancestor::div[contains(@style,"position: fixed") and contains(@style,"right: 0")][1]');
    const width = async () => (await panel.boundingBox()).width;
    await expect.poll(width).toBe(380);
    expect(await panel.evaluate(el => getComputedStyle(el).transitionProperty)).toContain('width');
    await expand.click();
    await expect(page.getByRole('button', { name: 'Collapse panel' })).toBeVisible();
    await expect.poll(width).toBe(680);
    await page.getByRole('button', { name: 'Collapse panel' }).click();
    await expect(page.getByRole('button', { name: 'Expand panel' })).toBeVisible();
    await expect.poll(width).toBe(380);
  });
});

// ── Milestone 1 (lib/__tests__/milestone1.test.mjs suites 4–5 were source greps — KI-22, KI-25) ──

test.describe('?rec= deep link', () => {
  test('opens the Action plan with that card expanded', async ({ page }) => {
    await openReport(page, { search: '?rec=' + encodeURIComponent(FP) });
    await expect(page.getByRole('button', { name: /^Action plan/ })).toHaveCSS('font-weight', '800');
    // Expanded without a click: the card's Ask chips are visible.
    const card = page.locator('div').filter({ has: page.getByText('LCP breakdown', { exact: true }) })
      .filter({ has: page.getByRole('button', { name: 'Why is this happening?' }) }).last();
    await expect(card.getByRole('button', { name: 'Why is this happening?' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Why is this happening?' })).toHaveCount(1);   // only that card
  });

  test('current behaviour: highlighting matches the task finding fingerprint, not a group rec fingerprint', async ({ page }) => {
    // seo-meta is a group rec; its Action plan task carries fingerprintId seo:meta_desc_missing.
    await openReport(page, { search: '?rec=seo-meta' });
    await expect(page.getByRole('button', { name: /^Action plan/ })).toHaveCSS('font-weight', '800');
    await expect(page.getByRole('button', { name: 'Why is this happening?' })).toHaveCount(0);
  });
});

test.describe("Overview next-best-step card (Cernly's Take impact text)", () => {
  const base = () => fixture().report;
  const withRecs = (patch0, patch1 = {}, extra = {}) => {
    const r = base();
    r.recommendations = [{ ...r.recommendations[0], ...patch0 }, { ...r.recommendations[1], ...patch1 }, ...r.recommendations.slice(2)];
    return { ...r, ...extra };
  };
  const card = page => page.locator('div[style*="linear-gradient(145deg"]').first();
  const open = async (page, report) => {
    const errors = []; page.on('pageerror', e => errors.push(e.message));
    await openReport(page, { report });
    await expect(card(page)).toBeVisible();
    return errors;
  };

  test('why_it_matters is the impact text; what_we_found is shown as evidence', async ({ page }) => {
    const errors = await open(page, withRecs({ why_it_matters: 'WHY-A', what_we_found: 'FOUND-A', explanation: 'EXPL-A' }));
    await expect(card(page).getByText('WHY-A', { exact: true })).toBeVisible();
    await expect(card(page).getByText('What we found', { exact: true })).toBeVisible();
    await expect(card(page).getByText('FOUND-A', { exact: true })).toBeVisible();
    await expect(card(page).getByText('EXPL-A')).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  test('falls back to what_we_found, then explanation', async ({ page }) => {
    await open(page, withRecs({ why_it_matters: null, what_we_found: 'FOUND-A', explanation: 'EXPL-A' }));
    await expect(card(page).getByText('FOUND-A', { exact: true })).toBeVisible();
    await expect(card(page).getByText('What we found', { exact: true })).toHaveCount(0);
  });

  test('falls back to explanation when the other two are absent', async ({ page }) => {
    await open(page, withRecs({ why_it_matters: null, what_we_found: null, explanation: 'EXPL-A' }));
    await expect(card(page).getByText('EXPL-A', { exact: true })).toBeVisible();
  });

  test('never uses actions[0].detail as impact text (it appears once, as the first action)', async ({ page }) => {
    await open(page, withRecs({ why_it_matters: null, what_we_found: null, explanation: null, actions: [{ title: 'Fix: x', detail: 'DETAIL-ONLY' }] }));
    await expect(card(page).getByText('First action', { exact: true })).toBeVisible();
    await expect(card(page).getByText('DETAIL-ONLY', { exact: true })).toHaveCount(1);
  });

  test('KI-22: with a completed assessment the card shows the linked top-opportunity rec and its impact text', async ({ page }) => {
    const r0 = base().recommendations;
    const report = withRecs({ why_it_matters: 'WHY-A' }, { why_it_matters: 'WHY-B', what_we_found: 'FOUND-B' }, {
      assessmentStatus: 'completed',
      assessment: { headline: 'Assessment headline', summary: 'Assessment summary.',
        top_opportunity: { title: 'Top', rationale: 'Because.', recommendation_fingerprints: [r0[1].fingerprint] },
        strengths: [], concerns: [], next_steps: [], confidence: { level: 'medium', explanation: '' },
        coverage: { audits_ran: ['performance', 'seo', 'security', 'accessibility'], audits_failed: [], limitations: null } },
    });
    const errors = await open(page, report);
    await expect(card(page).getByText(r0[1].title, { exact: true })).toBeVisible();
    await expect(card(page).getByText('WHY-B', { exact: true })).toBeVisible();
    await expect(card(page).getByText('FOUND-B', { exact: true })).toBeVisible();
    await expect(card(page).getByText('WHY-A')).toHaveCount(0);
    expect(errors).toEqual([]);
  });
});

// ── D2: coverage-limitations copy (lib/coverage-copy.js) ──────────────────────
test.describe('Coverage limitations (D2)', () => {
  const KEYS = ['performance', 'seo', 'security', 'accessibility'];
  const statusesFailing = failed => Object.fromEntries(KEYS.map(k => [k, failed.includes(k) ? { status: 'failed', score: null } : { status: 'completed', score: 70 }]));
  const assessmentWith = failed => ({ headline: 'A confident verdict', summary: 'Everything was measured.',
    top_opportunity: { title: 'Top', rationale: 'x', recommendation_fingerprints: [] }, strengths: [], concerns: [], next_steps: [],
    confidence: { level: 'medium', explanation: '' },
    coverage: { audits_ran: KEYS.filter(k => !failed.includes(k)), audits_failed: failed, limitations: 'stored legacy text' } });

  test('partial scan banner uses canonical labels and list formatting', async ({ page }) => {
    const failed = ['performance', 'seo', 'accessibility'];
    const report = { ...fixture().report, auditStatuses: statusesFailing(failed), assessmentStatus: 'completed', assessment: assessmentWith(failed) };
    await openReport(page, { report });
    // Same shared sentence in the assessment banner and under the score tiles.
    await expect(page.getByText('Performance, SEO and Accessibility could not be assessed during this scan. Results for these categories are unavailable.')).toHaveCount(2);
    await expect(page.getByText(/\bSeo\b/)).toHaveCount(0);
    await expect(page.getByText('stored legacy text')).toHaveCount(0);
  });

  test('nothing assessed: the overview states it and does not present a stored assessment as completed', async ({ page }) => {
    const errors = []; page.on('pageerror', e => errors.push(e.message));
    const report = { ...fixture().report, auditStatuses: statusesFailing(KEYS), scores: { performance: null, seo: null, security: null, accessibility: null },
      issues: [], recommendations: [], assessmentStatus: 'completed', assessment: assessmentWith(KEYS) };
    await openReport(page, { report });
    await expect(page.getByText('This scan could not assess your website.')).toBeVisible();
    await expect(page.getByRole('status').getByText('None of the four assessment categories could be completed. This scan does not contain sufficient data to assess your website.')).toBeVisible();
    await expect(page.getByText(/Some checks couldn.t be completed\. None of the four assessment categories could be completed\./)).toBeVisible();
    await expect(page.getByText('A confident verdict')).toHaveCount(0);
    await expect(page.getByText(/CERNLY.S TAKE/)).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  // ── Action Plan when nothing was assessed (shared noCategoryCompleted) ──
  // Stored recommendations are kept in the fixture on purpose: when no category
  // completed they are not supported by scan data and must not be presented.
  const allFailedWithStaleRecs = () => ({ ...fixture().report, auditStatuses: statusesFailing(KEYS),
    scores: { performance: null, seo: null, security: null, accessibility: null },
    assessmentStatus: 'completed', assessment: assessmentWith(KEYS) });

  test('all failed: no "Action plan is ready", no remediation suggestions, honest unavailable Action Plan with Re-scan', async ({ page }) => {
    const errors = []; page.on('pageerror', e => errors.push(e.message));
    const report = allFailedWithStaleRecs();
    expect(report.recommendations.length).toBeGreaterThan(0);
    const { unhandled } = await openReport(page, { report });
    await expect(page.getByText('This scan could not assess your website.')).toBeVisible();
    await expect(page.getByText(/Action plan.*is ready/)).toHaveCount(0);
    for (const q of ['What should I fix first?', 'How do I improve my LCP score?', 'What SEO issues hurt me most?', /How do I fix "/]) {
      await expect(page.getByRole('button', { name: q })).toHaveCount(0);
    }
    const tab = page.getByRole('button', { name: /^Action plan/ });
    await expect(tab).toHaveText(/^\s*Action plan\s*$/);                              // no task-count badge
    await tab.click();
    const state = page.getByRole('status').filter({ hasText: 'Action plan unavailable' });
    await expect(state).toBeVisible();
    await expect(state).toContainText('This scan did not collect enough data to identify improvements to your website, so there are no recommendations to act on. Run a new scan to try again.');
    await expect(page.getByText('No critical issues found')).toHaveCount(0);
    await expect(page.getByText(/good shape/)).toHaveCount(0);
    for (const r of report.recommendations) await expect(page.getByText(r.title, { exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: /Guide me through this fix/ })).toHaveCount(0);
    // The existing rescan entry point (handleRescan → POST /api/analyze).
    await state.getByRole('button', { name: 'Re-scan' }).click();
    await expect.poll(() => unhandled).toContain('POST /api/analyze');
    expect(errors).toEqual([]);
  });

  test('all failed: the Ask drawer offers no finding-based suggestions', async ({ page }) => {
    await openReport(page, { report: allFailedWithStaleRecs() });
    await page.getByRole('button', { name: 'Ask Cernly' }).first().click();
    await expect(page.getByPlaceholder('Ask anything about this report…')).toBeVisible();
    await expect(page.getByRole('button', { name: 'How do I improve my LCP score?' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'What should I fix first?' })).toHaveCount(0);
  });

  test('partial failure keeps the Action Plan, its recommendations, the ready banner and suggestions', async ({ page }) => {
    const failed = ['performance', 'seo', 'accessibility'];
    const report = { ...fixture().report, auditStatuses: statusesFailing(failed), assessmentStatus: 'completed', assessment: assessmentWith(failed) };
    await openReport(page, { report });
    await expect(page.getByText(/Action plan.*is ready/)).toBeVisible();
    await expect(page.getByRole('button', { name: /How do I fix "/ }).first()).toBeVisible();
    await page.getByRole('button', { name: /^Action plan/ }).click();
    await expect(page.getByText('Action plan unavailable')).toHaveCount(0);
    await expect(page.getByText('LCP breakdown', { exact: true }).first()).toBeVisible();
    await expect(page.getByText(/\d+ prioritized fixes · mark progress/)).toBeVisible();
  });

  test('older report without per-category statuses is not shown as "nothing assessed"', async ({ page }) => {
    const report = { ...fixture().report, auditStatuses: undefined };
    await openReport(page, { report });
    await expect(page.getByText('This scan could not assess your website.')).toHaveCount(0);
  });
});

// ── D8 / KI-18: Ask failures are shown as failures, retryable, never sent as context ──
test.describe('Ask failures (D8)', () => {
  const unavailable = { error: 'ai_unavailable', message: "Ask Cernly is temporarily unavailable. Please try again in a moment. This request didn't count toward your monthly allowance.", retryable: true, allowanceReleased: true, _debug: { reqId: 'r1', stage: 'all_models_failed' } };
  const fail = (status, body) => route => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
  async function openAskFromActionPlan(page) {
    await page.getByRole('button', { name: /^Action plan/ }).click();
    await page.getByText('LCP breakdown', { exact: true }).first().click();
    await page.getByRole('button', { name: 'Why is this happening?' }).first().click();
  }

  test('503 → an error turn with Retry and the allowance note; not shown as an assistant answer', async ({ page }) => {
    await openReport(page, { ask: (b, route) => fail(503, unavailable)(route) });
    await openAskFromActionPlan(page);
    const alert = page.getByRole('alert').filter({ hasText: 'temporarily unavailable' });
    await expect(alert).toBeVisible();
    await expect(alert).toContainText("didn't count toward your monthly allowance");
    await expect(alert.getByRole('button', { name: 'Retry' })).toBeVisible();
  });

  test('Retry resends the question once; failed turns are not sent as context; success replaces the error', async ({ page }) => {
    let n = 0;
    const { calls } = await openReport(page, { ask: (b, route) => (++n === 1 ? fail(503, unavailable)(route) : ok(route, { answer: 'Here is why.' })) });
    await openAskFromActionPlan(page);
    await page.getByRole('alert').getByRole('button', { name: 'Retry' }).click();
    await expect(page.getByText('Here is why.')).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
    const retry = calls.ask.at(-1);
    expect(retry.question).toBe(calls.ask[0].question);
    expect(JSON.stringify(retry.messages)).not.toContain('temporarily unavailable');
    expect(retry.messages.filter(m => m.content === retry.question)).toHaveLength(1);
  });

  test('a new question after a failure does not carry the failed turn as context', async ({ page }) => {
    let n = 0;
    const { calls } = await openReport(page, { ask: (b, route) => (++n === 1 ? fail(503, unavailable)(route) : ok(route, { answer: 'OK.' })) });
    await openAskFromActionPlan(page);
    await expect(page.getByRole('alert')).toBeVisible();
    await page.getByPlaceholder('Ask anything about this report…').fill('A different question');
    await page.keyboard.press('Enter');
    await expect(page.getByText('OK.')).toBeVisible();
    const second = calls.ask.at(-1);
    expect(second.question).toBe('A different question');
    expect(JSON.stringify(second.messages)).not.toContain('temporarily unavailable');
    expect(second.messages.some(m => m.content === calls.ask[0].question)).toBe(false);
  });

  test('429 allowance reached → error without Retry', async ({ page }) => {
    await openReport(page, { ask: (b, route) => fail(429, { error: 'ask_limit_reached', message: "You've reached the 100 Ask Cernly requests allowed this month.", used: 100, limit: 100 })(route) });
    await openAskFromActionPlan(page);
    const alert = page.getByRole('alert').filter({ hasText: 'requests allowed this month' });
    await expect(alert).toBeVisible();
    await expect(alert.getByRole('button', { name: 'Retry' })).toHaveCount(0);
  });
});

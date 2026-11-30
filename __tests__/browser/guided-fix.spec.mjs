// Guided Fix in a real browser, driving the PRODUCTION ReportClient + GuidedFix bundle.
// The report fixture is produced by the production analyzer/recommendation code
// (harness/make-fixtures.mjs); only /api/* responses are scripted.
//
// Tests named "KI-n (characterization)" pin CURRENT defective behavior documented in
// docs/known-issues.md. Flip them when the fix lands (docs/phase1-plan.md); do not delete.
import { test, expect } from '@playwright/test';
import { openReport } from './support.mjs';

const ok = (route, body) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
const bareFallback = reason => (b, route) => ok(route, { plan: null, fallback: true, actions: [], reason, persona: b.persona });
const plan = (planSource, b) => ({ plan: {
  planFingerprint: 'fp', generatedAt: '2026-11-29T12:00:00Z', evidenceSummary: 'Your LCP is 6.1 s.', isStatic: planSource === 'static', planSource, persona: b.persona,
  steps: [{ id: 's1', title: 'Preload the hero image', owner: { action: 'Ask your developer to preload /hero.jpg.' }, developer: { action: 'Add <link rel="preload" as="image" href="/hero.jpg">.' } }],
}, cached: false, persona: b.persona });

/** Findings tab → LCP breakdown row → "Help me fix this" → Guided Fix drawer. */
async function openLcpGuidedFix(page) {
  await page.getByRole('button', { name: /^Findings/ }).click();
  const row = page.locator('div')
    .filter({ has: page.getByText('LCP breakdown', { exact: true }) })
    .filter({ has: page.getByRole('button', { name: 'Help me fix this' }) }).last();
  await row.getByRole('button', { name: 'Help me fix this' }).click();
  const drawer = page.locator('text=CERNLY GUIDED FIX').locator('xpath=ancestor::div[.//button[contains(., "Continue")]][1]');
  await expect(page.getByText('CERNLY GUIDED FIX')).toBeVisible();
  await expect(drawer.getByText('LCP breakdown').first()).toBeVisible();
  return drawer;
}
async function toFixStep(page, persona = 'CMS administrator') {
  const drawer = await openLcpGuidedFix(page);
  await drawer.getByRole('button', { name: /Continue/ }).click();          // Understand → Prepare
  await drawer.getByText(persona, { exact: true }).click();                // choose role
  await drawer.getByRole('button', { name: /Continue/ }).click();          // Prepare → Fix
  await expect(drawer.getByText('Step-by-step fix')).toBeVisible();
  return drawer;
}

test('reproduces the reported state: LCP breakdown at Fix shows no instructions and redirects to Ask', async ({ page }) => {
  const { calls } = await openReport(page, { guidePlan: bareFallback('api_529') });
  const drawer = await toFixStep(page);
  await expect(drawer.getByText(/Detailed guidance is not yet available for this finding/)).toBeVisible();
  await expect(drawer.getByText(/The scan did not capture specific actions for this finding/)).toBeVisible();
  await expect(drawer.getByRole('button', { name: /Ask Cernly about this/ })).toBeVisible();
  await expect(drawer.getByRole('button', { name: /Retry/ })).toBeVisible();
  // The request was for the per-finding rec, scoped to the finding, for each persona used
  expect(calls.guidePlan.map(c => c.recFingerprint)).toEqual(expect.arrayContaining(['lh:lcp-breakdown-insight']));
  expect(calls.guidePlan.at(-1)).toMatchObject({ persona: 'cms-admin', focusIssue: { fingerprintId: 'lh:lcp-breakdown-insight' } });
});

test('KI-4 (characterization): Continue to Verify stays enabled with no instructions', async ({ page }) => {
  await openReport(page, { guidePlan: bareFallback('timeout') });
  const drawer = await toFixStep(page);
  const cont = drawer.getByRole('button', { name: /Continue/ });
  await expect(cont).toBeEnabled();
  await cont.click();
  await expect(page.getByText('Verify your fix')).toBeVisible();   // reached Verify without any instructions
  // When KI-4 is fixed: Continue is disabled at Fix when guidanceStatus is 'unavailable'.
});

for (const [name, handler] of [
  ['HTTP 500', (b, route) => route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"x"}' })],
  ['network failure', (b, route) => route.abort('failed')],
  ['unrecognised body', (b, route) => ok(route, { something: 'else' })],
]) {
  test(`KI-4 (characterization): ${name} shows the same message as a missing template`, async ({ page }) => {
    await openReport(page, { guidePlan: handler });
    const drawer = await toFixStep(page);
    await expect(drawer.getByText(/Detailed guidance is not yet available for this finding/)).toBeVisible();
  });
}

test('AI plan renders steps with the personalised label', async ({ page }) => {
  await openReport(page, { guidePlan: (b, route) => ok(route, plan('ai', b)) });
  const drawer = await toFixStep(page);
  await expect(drawer.getByText('Preload the hero image')).toBeVisible();
  await expect(drawer.getByText('AI-personalised guidance')).toBeVisible();
  await expect(drawer.getByText(/Detailed guidance is not yet available/)).toHaveCount(0);
});

test('static plan renders steps with the "AI personalisation unavailable" label', async ({ page }) => {
  await openReport(page, { guidePlan: (b, route) => ok(route, plan('static', b)) });
  const drawer = await toFixStep(page);
  await expect(drawer.getByText('Preload the hero image')).toBeVisible();
  await expect(drawer.getByText(/Evidence-based guidance • AI personalisation unavailable/)).toBeVisible();
});

test('Retry re-requests guidance for the selected persona', async ({ page }) => {
  let n = 0;
  const { calls } = await openReport(page, { guidePlan: (b, route) => (++n <= 2 ? bareFallback('timeout')(b, route) : ok(route, plan('ai', b))) });
  const drawer = await toFixStep(page);
  const before = calls.guidePlan.length;
  await drawer.getByRole('button', { name: /Retry/ }).click();
  await expect(drawer.getByText('Preload the hero image')).toBeVisible();
  expect(calls.guidePlan.length).toBe(before + 1);
  expect(calls.guidePlan.at(-1).persona).toBe('cms-admin');
});

// ── Step 2 PR 2 (KI-16): retryable standard guidance ─────────────────────────
const failedStatic = (b, route) => ok(route, { plan: { ...plan('static', b).plan, aiStatus: 'failed', reasonCode: 'transient:api_529' },
  persona: b.persona, aiStatus: 'failed', reasonCode: 'transient:api_529', retryable: true });

test('the first request for a plan is not a user retry', async ({ page }) => {
  const { calls } = await openReport(page, { guidePlan: (b, route) => ok(route, plan('ai', b)) });
  await toFixStep(page, 'Developer');
  expect(calls.guidePlan.every(c => !('retry' in c))).toBe(true);
});

test('standard guidance after an AI failure offers "Try personalising again", which sends retry: true', async ({ page }) => {
  const { calls } = await openReport(page, { guidePlan: failedStatic });
  const drawer = await toFixStep(page, 'Developer');
  await expect(drawer.getByText('Preload the hero image').first()).toBeVisible();     // usable guidance shown
  const again = drawer.getByRole('button', { name: 'Try personalising again' });
  await expect(again).toBeVisible();
  const n = calls.guidePlan.length;
  await again.click();
  await expect.poll(() => calls.guidePlan.length).toBe(n + 1);
  expect(calls.guidePlan.at(-1)).toMatchObject({ persona: 'developer', retry: true });
});

test('no retry offer on personalised guidance or on legacy standard guidance without a failure marker', async ({ page }) => {
  await openReport(page, { guidePlan: (b, route) => ok(route, plan('ai', b)) });
  let drawer = await toFixStep(page, 'Developer');
  await expect(drawer.getByText('AI-personalised guidance')).toBeVisible();
  await expect(drawer.getByRole('button', { name: 'Try personalising again' })).toHaveCount(0);
  await page.reload();
  await openReport(page, { guidePlan: (b, route) => ok(route, plan('static', b)) });
  drawer = await toFixStep(page, 'Developer');
  await expect(drawer.getByText(/AI personalisation unavailable/)).toBeVisible();
  await expect(drawer.getByRole('button', { name: 'Try personalising again' })).toHaveCount(0);
});

test('Retry on a bare fallback sends retry: true', async ({ page }) => {
  const { calls } = await openReport(page, { guidePlan: bareFallback('api_529') });
  const drawer = await toFixStep(page);
  await drawer.getByRole('button', { name: /Retry/ }).click();
  await expect.poll(() => calls.guidePlan.length).toBeGreaterThan(1);
  expect(calls.guidePlan.at(-1).retry).toBe(true);
});

test('KI-6 (characterization): fallback actions show titles but not their detail text', async ({ page }) => {
  await openReport(page, { guidePlan: (b, route) => ok(route, { plan: null, fallback: true, reason: 'timeout', persona: b.persona,
    actions: [{ title: 'Preload the LCP image', detail: 'DETAIL-TEXT-FROM-SCANNER' }] }) });
  const drawer = await toFixStep(page);
  await expect(drawer.getByText('Preload the LCP image')).toBeVisible();
  await expect(drawer.getByText('DETAIL-TEXT-FROM-SCANNER')).toHaveCount(0);
  // When KI-6 is fixed: the detail text is rendered.
});

for (const persona of ['Website owner', 'CMS administrator', 'Developer']) {
  test(`initialization requests a plan for persona "${persona}"`, async ({ page }) => {
    const { calls } = await openReport(page, { guidePlan: (b, route) => ok(route, plan('ai', b)) });
    const drawer = await toFixStep(page, persona);
    await expect(drawer.getByText('Preload the hero image')).toBeVisible();
    const id = { 'Website owner': 'owner', 'CMS administrator': 'cms-admin', Developer: 'developer' }[persona];
    expect(calls.guidePlan.some(c => c.persona === id)).toBe(true);
  });
}

test('KI-26 (characterization): progress PATCH omits the fields the work-items API requires', async ({ page }) => {
  const { calls, report } = await openReport(page, {
    guidePlan: (b, route) => ok(route, plan('ai', b)),
    workItemsMap: { 'lh:lcp-breakdown-insight': { id: 77, recFingerprint: 'lh:lcp-breakdown-insight', userStatus: 'in_progress', guideProgress: null } },
  });
  await toFixStep(page);
  await expect.poll(() => calls.workItemsPatch.length).toBeGreaterThan(0);
  const body = calls.workItemsPatch.at(-1);
  expect(body).toHaveProperty('id', 77);
  expect(body).toHaveProperty('guide_progress');
  expect(body).not.toHaveProperty('recFingerprint');   // route: 400 'recFingerprint is required'
  expect(body).not.toHaveProperty('guideProgress');
  expect(report.url).toBeTruthy();
  // __tests__/work-items-progress-contract.test.mjs feeds this exact shape to the real route handler.
});

test('KI-26 (characterization): saved progress is not restored on reopen', async ({ page }) => {
  await openReport(page, {
    guidePlan: (b, route) => ok(route, plan('ai', b)),
    workItemsMap: { 'lh:lcp-breakdown-insight': { id: 77, recFingerprint: 'lh:lcp-breakdown-insight', userStatus: 'in_progress',
      guideProgress: { step: 2, role: 'cms-admin', completedSteps: [] } } },
  });
  const drawer = await openLcpGuidedFix(page);
  // API shape is `guideProgress`; GuidedFix reads `guide_progress`, so it opens at Understand, not Fix.
  await expect(drawer.getByText(/Here.s what we found/)).toBeVisible();
  await expect(drawer.getByText('Step-by-step fix')).toHaveCount(0);
});

/** Action plan tab → expand the task card titled `title`; returns the card locator. */
async function openActionPlanCard(page, title) {
  await page.getByRole('button', { name: /^Action plan/ }).click();
  await page.getByText(title, { exact: true }).first().click();
  const card = page.locator('div')
    .filter({ has: page.getByText(title, { exact: true }) })
    .filter({ has: page.getByRole('button', { name: 'Why is this happening?' }) }).last();
  await expect(card.getByRole('button', { name: 'Why is this happening?' })).toBeVisible();
  return card;
}

test('reproduces the reported path: Action plan → LCP breakdown → Guide me through this fix → Fix', async ({ page }) => {
  await openReport(page, { guidePlan: bareFallback('api_529') });
  const card = await openActionPlanCard(page, 'LCP breakdown');
  await expect(card.getByText('Explain this in simpler terms')).toBeVisible();   // chips visible behind the drawer in the report
  await card.getByRole('button', { name: /Guide me through this fix/ }).click();
  const drawer = page.locator('text=CERNLY GUIDED FIX').locator('xpath=ancestor::div[.//button[contains(., "Continue")]][1]');
  await expect(drawer.getByText('LCP breakdown').first()).toBeVisible();
  await expect(drawer.getByText('PERFORMANCE', { exact: false }).first()).toBeVisible();
  await drawer.getByRole('button', { name: /Continue/ }).click();
  await drawer.getByText('CMS administrator', { exact: true }).click();
  await drawer.getByRole('button', { name: /Continue/ }).click();
  await expect(drawer.getByText('CMS ADMINISTRATOR', { exact: false }).first()).toBeVisible();
  await expect(drawer.getByText(/Detailed guidance is not yet available for this finding/)).toBeVisible();
  await expect(drawer.getByText(/The scan did not capture specific actions for this finding/)).toBeVisible();
  await expect(drawer.getByRole('button', { name: /Ask Cernly about this/ })).toBeVisible();
  await page.screenshot({ path: '__tests__/browser/.dist/repro-lcp-breakdown-fix-step.png' });
});

test('Action plan chip sends rec-level Ask context (ADR-008): recFingerprint, no finding scope', async ({ page }) => {
  const { calls } = await openReport(page, { ask: (b, route) => ok(route, { answer: 'Grounded answer about LCP.' }) });
  const card = await openActionPlanCard(page, 'LCP breakdown');
  await card.getByRole('button', { name: 'Why is this happening?' }).click();
  await expect.poll(() => calls.ask.length).toBeGreaterThan(0);
  expect(calls.ask[0]).toMatchObject({ reportId: 'fixture-slug', recFingerprint: 'lh:lcp-breakdown-insight' });
  expect(calls.ask[0]).not.toHaveProperty('findingFingerprintId');
  await expect(page.getByText('Grounded answer about LCP.')).toBeVisible();
});

test('Guided Fix inline Ask sends the selected finding scope (finding-specific context)', async ({ page }) => {
  const { calls } = await openReport(page, { guidePlan: bareFallback('timeout'), ask: (b, route) => ok(route, { answer: 'Inline answer.' }) });
  const drawer = await toFixStep(page);
  await drawer.getByRole('button', { name: /Ask Cernly about this/ }).click();
  await expect.poll(() => calls.ask.length + calls.guidePlan.length).toBeGreaterThan(0);
  // Opened from the Findings row (finding-specific): any inline Ask carries the finding ID, never the rec ID as a finding.
  for (const b of calls.ask) {
    if ('findingFingerprintId' in b) expect(b.findingFingerprintId).toBe('lh:lcp-breakdown-insight');
  }
});

// ── D8: Guided Fix inline Ask failures ────────────────────────────────────────
test('inline Ask: a 503 shows an error banner (not an assistant answer); Retry resends the question that failed', async ({ page }) => {
  let n = 0;
  const unavailable = { error: 'ai_unavailable', message: 'Ask Cernly is temporarily unavailable. Please try again in a moment.', retryable: true, allowanceReleased: true };
  const { calls } = await openReport(page, { guidePlan: (b, route) => ok(route, plan('ai', b)),
    ask: (b, route) => (++n === 1 ? route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify(unavailable) }) : ok(route, { answer: 'Inline answer.' })) });
  const drawer = await toFixStep(page, 'Developer');
  await drawer.getByRole('button', { name: 'Ask Cernly', exact: true }).first().click();
  const input = page.getByPlaceholder('Ask a follow-up question…');
  await input.fill('Where is the preload tag added?');
  await input.press('Enter');
  await expect(page.getByText('Ask Cernly is temporarily unavailable. Please try again in a moment.')).toBeVisible();
  await expect(page.getByText('Where is the preload tag added?')).toHaveCount(0);   // failed question not left in the thread as asked
  await page.getByRole('button', { name: 'Retry' }).last().click();
  await expect(page.getByText('Inline answer.')).toBeVisible();
  expect(calls.ask.at(-1).question).toBe('Where is the preload tag added?');
  expect(JSON.stringify(calls.ask.at(-1).messages)).not.toContain('temporarily unavailable');
});

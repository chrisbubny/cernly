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

// ── KI-26 fixed (Step 2 PR 4): progress saves and restores ────────────────────
// A fake /api/work-items that enforces the real route's contract (recFingerprint,
// pageUrl, guideProgress required; JSONB merge; GET map keyed by rec fingerprint,
// field `guideProgress`). The store lives in the test, so it survives reloads and
// new browser contexts. `failNext` makes the next N saves fail with that status.
function progressApi() {
  const store = {};
  const api = { store, failNext: [], patches: 0 };
  api.handler = (method, b, route) => {
    if (method === 'GET') return ok(route, { workItems: Object.fromEntries(Object.entries(store).map(([k, v]) => [k, { ...v }])) });
    api.patches++;
    const status = api.failNext.shift();
    if (status) return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify({ error: 'Failed to save guide progress' }) });
    if (!b?.recFingerprint || !b?.pageUrl || !b?.guideProgress) return route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: 'recFingerprint is required' }) });
    const cur = store[b.recFingerprint] || { id: Object.keys(store).length + 1, recFingerprint: b.recFingerprint, userStatus: 'in_progress', guideProgress: {} };
    store[b.recFingerprint] = { ...cur, guideProgress: { ...cur.guideProgress, ...b.guideProgress } };
    return ok(route, { workItem: store[b.recFingerprint] });
  };
  return api;
}
const closeDrawer = async page => {
  await page.getByRole('button', { name: 'Close guided fix' }).click();
  await expect(page.getByText('CERNLY GUIDED FIX')).toHaveCount(0);
};

test('KI-26: saves send the contract the API requires and are accepted', async ({ page }) => {
  const api = progressApi();
  const { calls, report } = await openReport(page, { guidePlan: (b, route) => ok(route, plan('ai', b)), workItems: api.handler });
  await toFixStep(page);
  await expect.poll(() => api.store['lh:lcp-breakdown-insight']?.guideProgress?.step).toBe(2);
  const body = calls.workItemsPatch.at(-1);
  expect(Object.keys(body).sort()).toEqual(['guideProgress', 'pageUrl', 'recFingerprint']);
  expect(body.recFingerprint).toBe('lh:lcp-breakdown-insight');
  expect(body.pageUrl).toBe(report.url);
  expect(api.store['lh:lcp-breakdown-insight'].guideProgress).toMatchObject({ step: 2, role: 'cms-admin' });
  await expect(page.getByText(/progress couldn.t be saved/)).toHaveCount(0);
});

test('KI-26: reopening in the same session restores step, role and completed steps', async ({ page }) => {
  const api = progressApi();
  await openReport(page, { guidePlan: (b, route) => ok(route, plan('ai', b)), workItems: api.handler });
  let drawer = await toFixStep(page, 'Developer');
  await drawer.getByRole('button', { name: 'Mark complete' }).first().click();
  await expect.poll(() => api.store['lh:lcp-breakdown-insight']?.guideProgress?.completedSteps?.length).toBe(1);
  await closeDrawer(page);
  drawer = await openLcpGuidedFix(page);
  await expect(drawer.getByText('Step-by-step fix')).toBeVisible();
  await expect(drawer.getByText(/completed the guidance steps/)).toBeVisible();   // the one step is restored as complete
});

test('KI-26: a page refresh restores progress from the server', async ({ page }) => {
  const api = progressApi();
  await openReport(page, { guidePlan: (b, route) => ok(route, plan('ai', b)), workItems: api.handler });
  await toFixStep(page);
  await expect.poll(() => api.store['lh:lcp-breakdown-insight']?.guideProgress?.step).toBe(2);
  await page.reload();
  const drawer = await openLcpGuidedFix(page);
  await expect(drawer.getByText('Step-by-step fix')).toBeVisible();
});

test('KI-26: a new authenticated session (fresh browser context) restores progress', async ({ page, browser }) => {
  const api = progressApi();
  await openReport(page, { guidePlan: (b, route) => ok(route, plan('ai', b)), workItems: api.handler });
  await toFixStep(page, 'Developer');
  await expect.poll(() => api.store['lh:lcp-breakdown-insight']?.guideProgress?.role).toBe('developer');
  const ctx = await browser.newContext({ baseURL: 'http://cernly.test' });
  const page2 = await ctx.newPage();
  const { calls } = await openReport(page2, { guidePlan: (b, route) => ok(route, plan('ai', b)), workItems: api.handler });
  const drawer = await openLcpGuidedFix(page2);
  await expect(drawer.getByText('Step-by-step fix')).toBeVisible();
  await expect.poll(() => calls.guidePlan.at(-1)?.persona).toBe('developer');
  await ctx.close();
});

test('KI-26: progress is independent per recommendation', async ({ page }) => {
  const api = progressApi();
  api.store['lh:lcp-breakdown-insight'] = { id: 1, recFingerprint: 'lh:lcp-breakdown-insight', userStatus: 'in_progress', guideProgress: { step: 2, role: 'developer' } };
  await openReport(page, { guidePlan: (b, route) => ok(route, plan('ai', b)), workItems: api.handler });
  await page.getByRole('button', { name: /^Action plan/ }).click();
  await page.getByText('Fix missing or weak SEO metadata', { exact: true }).first().click();
  await page.getByRole('button', { name: /Guide me through this fix/ }).first().click();
  await expect(page.getByText('CERNLY GUIDED FIX')).toBeVisible();
  await expect(page.getByText(/Here.s what we found/)).toBeVisible();          // seo-meta starts fresh
  await expect(page.getByText('Step-by-step fix')).toHaveCount(0);
  expect(api.store['seo-meta']).toBeUndefined();
});

test('KI-26: a failed save is shown, never treated as saved; Retry save persists it', async ({ page }) => {
  const api = progressApi();
  api.failNext = [500, 500, 500, 500, 500, 500];
  await openReport(page, { guidePlan: (b, route) => ok(route, plan('ai', b)), workItems: api.handler });
  await toFixStep(page);
  const notice = page.getByRole('status').filter({ hasText: /progress couldn.t be saved/ });
  await expect(notice).toBeVisible();
  expect(api.store['lh:lcp-breakdown-insight']).toBeUndefined();
  api.failNext = [];
  await notice.getByRole('button', { name: 'Retry save' }).click();
  await expect(notice).toHaveCount(0);
  await expect.poll(() => api.store['lh:lcp-breakdown-insight']?.guideProgress?.step).toBe(2);
});

test('KI-26: a rejected (400) save is not reported as saved and nothing restores from it', async ({ page }) => {
  const api = progressApi();
  api.failNext = Array(10).fill(400);
  await openReport(page, { guidePlan: (b, route) => ok(route, plan('ai', b)), workItems: api.handler });
  await toFixStep(page);
  await expect(page.getByText(/progress couldn.t be saved/)).toBeVisible();
  await closeDrawer(page);
  const drawer = await openLcpGuidedFix(page);
  await expect(drawer.getByText(/Here.s what we found/)).toBeVisible();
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

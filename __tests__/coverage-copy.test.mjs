// D2 (2026-11-29): coverage-limitations copy and the nothing-assessed state.
// Production modules: lib/coverage-copy.js, lib/analyzers/ai.js (runAiSummary,
// runAssessment). The assessment copy is also asserted in lib/__tests__/stage2,
// the PDF cover in __tests__/pdf-render-parity.mjs and the report overview in
// __tests__/browser/report-ui.spec.mjs.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  CATEGORY_LABELS, formatCategoryList, coverageLimitations, noCategoryCompleted,
  ALL_CATEGORIES_UNAVAILABLE,
} from '../lib/coverage-copy.js';
import { runAiSummary, runAssessment } from '../lib/analyzers/ai.js';

const ALL = ['performance', 'seo', 'security', 'accessibility'];
const statuses = failed => Object.fromEntries(ALL.map(k => [k, failed.includes(k) ? { status: 'failed', score: null } : { status: 'completed', score: 70 }]));

test('canonical labels', () => {
  assert.deepEqual(CATEGORY_LABELS, { performance: 'Performance', seo: 'SEO', security: 'Security', accessibility: 'Accessibility' });
});

test('list formatting: one, two, three, canonical order, duplicates ignored', () => {
  assert.equal(formatCategoryList(['accessibility']), 'Accessibility');
  assert.equal(formatCategoryList(['accessibility', 'security']), 'Security and Accessibility');
  assert.equal(formatCategoryList(['accessibility', 'seo', 'performance']), 'Performance, SEO and Accessibility');
  assert.equal(formatCategoryList(['seo', 'seo']), 'SEO');
  assert.equal(formatCategoryList([]), '');
});

test('the owner-approved sentences', () => {
  assert.equal(coverageLimitations([]), null);
  assert.equal(coverageLimitations(['accessibility']), 'Accessibility could not be assessed during this scan. Results for this category are unavailable.');
  assert.equal(coverageLimitations(['security', 'accessibility']), 'Security and Accessibility could not be assessed during this scan. Results for these categories are unavailable.');
  assert.equal(coverageLimitations(['performance', 'seo', 'security']), 'Performance, SEO and Security could not be assessed during this scan. Results for these categories are unavailable.');
  assert.equal(coverageLimitations(ALL), 'None of the four assessment categories could be completed. This scan does not contain sufficient data to assess your website.');
});

test('noCategoryCompleted: true only when all four statuses exist and none completed', () => {
  assert.equal(noCategoryCompleted(statuses(ALL)), true);
  assert.equal(noCategoryCompleted(statuses(['performance', 'seo', 'security'])), false);
  assert.equal(noCategoryCompleted({ performance: { status: 'blocked' }, seo: { status: 'unavailable' }, security: { status: 'failed' }, accessibility: { status: 'failed' } }), true);
});

test('noCategoryCompleted: older reports without statuses are never read as failed (requirement 6)', () => {
  for (const legacy of [undefined, null, {}, { performance: { status: 'failed' } }, { performance: { status: 'failed' }, seo: { status: 'failed' }, security: { status: 'failed' } }]) {
    assert.equal(noCategoryCompleted(legacy), false, JSON.stringify(legacy));
  }
});

// ── AI summary and assessment on a scan where nothing completed ─────────────
let calls;
beforeEach(() => { calls = 0; process.env.ANTHROPIC_API_KEY = 'sk-test-fake'; globalThis.fetch = async () => { calls++; throw new Error('must not be called'); }; });
const quiet = async fn => { const saved = console.log; console.log = () => {}; try { return await fn(); } finally { console.log = saved; } };

test('runAiSummary: no category completed → no AI call; the summary states nothing was assessed', async () => {
  const r = await runAiSummary({ url: 'https://site.test/', scores: { performance: null, seo: null, security: null, accessibility: null }, auditStatuses: statuses(ALL), issues: [] });
  assert.equal(calls, 0);
  assert.equal(r.aiSummary, ALL_CATEGORIES_UNAVAILABLE);
  assert.deepEqual({ status: r.aiSummaryMeta.status, reason: r.aiSummaryMeta.reason }, { status: 'fallback', reason: 'no_completed_audits' });
  assert.equal(r.siteType, null);
  assert.equal(r.uxInsights, null);
});

test('runAiSummary: deterministic fallback with no numeric score no longer says "Analysis complete"', async () => {
  delete process.env.ANTHROPIC_API_KEY;
  const r = await runAiSummary({ url: 'https://site.test/', scores: {}, issues: [] });
  assert.equal(r.aiSummary, ALL_CATEGORIES_UNAVAILABLE);
  assert.ok(!/Analysis complete/.test(r.aiSummary));
});

test('runAssessment: no category completed → null without an AI call', async () => {
  const r = await quiet(() => runAssessment({ url: 'https://site.test/', recommendations: [], scores: {}, auditStatuses: statuses(ALL), issues: [] }));
  assert.equal(r, null);
  assert.equal(calls, 0);
});

test('control: one completed category still calls the model', async () => {
  globalThis.fetch = async () => { calls++; return Response.json({ stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: 'text', text: 'not json' }] }); };
  const saved = { ...console }; for (const m of ['log', 'warn', 'error']) console[m] = () => {};
  try { await runAiSummary({ url: 'https://site.test/', scores: { performance: 60 }, auditStatuses: statuses(['seo', 'security', 'accessibility']), issues: [] }); }
  finally { Object.assign(console, saved); }
  assert.equal(calls, 1);
});

test('Action Plan unavailable copy: states insufficient data and points to a new scan, claims no findings', async () => {
  const { ACTION_PLAN_UNAVAILABLE_TITLE, ACTION_PLAN_UNAVAILABLE_BODY } = await import('../lib/coverage-copy.js');
  assert.equal(ACTION_PLAN_UNAVAILABLE_TITLE, 'Action plan unavailable');
  assert.match(ACTION_PLAN_UNAVAILABLE_BODY, /did not collect enough data to identify improvements/);
  assert.match(ACTION_PLAN_UNAVAILABLE_BODY, /Run a new scan/);
  assert.doesNotMatch(ACTION_PLAN_UNAVAILABLE_BODY, /no (critical )?issues|good shape|ready/i);
});

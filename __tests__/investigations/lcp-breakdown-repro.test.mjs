// CHARACTERIZATION TEST: asserts CURRENT behavior documented in
// docs/investigations/2026-11-29-guided-fix-guidance-gaps.md. When the fixes land,
// flip the assertions (severity info, phase evidence kept, no standalone task,
// explicit guidanceStatus) rather than deleting this file.
//
// Real analyzer, scoring, recommendation builder, priority tasks, guidance generator
// and /api/guide-plan handler; mocked network, DB and Clerk only.
// node --experimental-test-module-mocks --import ./lib/__tests__/alias-loader.mjs \
//   --test __tests__/investigations/lcp-breakdown-repro.test.mjs
import { mock, test } from 'node:test';
import assert from 'node:assert/strict';

// PSI response: lcp-breakdown-insight exactly as Lighthouse 13.6.0 emits it when
// insight.state === 'fail' (LCP not "good"): score 0, list details [table, node].
const psi = {
  lighthouseResult: {
    categories: { performance: { score: 0.41, auditRefs: [{ id: 'lcp-breakdown-insight' }, { id: 'largest-contentful-paint' }] } },
    audits: {
      'largest-contentful-paint': { id: 'largest-contentful-paint', title: 'Largest Contentful Paint', score: 0.12, scoreDisplayMode: 'numeric', numericValue: 6100, displayValue: '6.1 s' },
      'lcp-breakdown-insight': {
        id: 'lcp-breakdown-insight', title: 'LCP breakdown',
        description: 'Each [subpart has specific improvement strategies](https://developer.chrome.com/docs/performance/insights/lcp-breakdown). Ideally, most of the LCP time should be spent on loading the resources, not within delays.',
        score: 0, scoreDisplayMode: 'numeric',
        details: { type: 'list', items: [
          { type: 'table', headings: [{ key: 'label' }, { key: 'duration' }], items: [
            { subpart: 'timeToFirstByte', label: 'Time to first byte', duration: 610 },
            { subpart: 'resourceLoadDelay', label: 'Resource load delay', duration: 2300 },
            { subpart: 'resourceLoadDuration', label: 'Resource load duration', duration: 1900 },
            { subpart: 'elementRenderDelay', label: 'Element render delay', duration: 1290 },
          ] },
          { type: 'node', selector: 'section.hero > img', snippet: '<img src="/hero.jpg" class="hero-img">', nodeLabel: 'Hero image' },
        ] },
      },
    },
  },
};

let anthropic; // (body) => Response
let stored;
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (String(url).includes('pagespeedonline')) return new Response(JSON.stringify(psi), { status: 200 });
  if (String(url).includes('api.anthropic.com')) return anthropic(JSON.parse(init.body));
  return realFetch(url, init);
};
process.env.ANTHROPIC_API_KEY = 'sk-test-fake';

mock.module('@clerk/nextjs/server', { namedExports: { auth: async () => ({ userId: 'u1' }) } });
mock.module(new URL('../../lib/report-access.js', import.meta.url).href, { namedExports: {
  authorizeReport: async () => ({ report: { id: 9, slug: 's', url: 'https://site.test/', userId: 'u1', seoData: null } }),
} });
mock.module(new URL('../../lib/store.js', import.meta.url).href, { namedExports: {
  ensureGuidanceColumns: async () => {}, getGuidancePlan: async () => null, setGuidancePlanEntry: async () => true, claimGuidanceGeneration: async () => true, releaseGuidanceGeneration: async () => {},
  getRecommendationsByReport: async () => stored,
} });

const { runLighthouse } = await import('../../lib/analyzers/lighthouse.js');
const { assignIssueFingerprintIds } = await import('../../lib/scoring.js');
const { buildBaseRecommendations } = await import('../../lib/recommendations.js');
const { buildPriorityTasks } = await import('../../lib/priority-tasks.js');
const route = await import('../../app/api/guide-plan/route.js');

const lh = await runLighthouse('https://site.test/');
const issues = assignIssueFingerprintIds(lh.issues);
const finding = issues.find(i => i.auditId === 'lcp-breakdown-insight');
const recs = buildBaseRecommendations(issues, { lhData: lh });
const rec = recs.find(r => r.fingerprint === 'lh:lcp-breakdown-insight');
stored = recs;

test('analyzer: LCP breakdown becomes a critical finding with its evidence discarded', () => {
  console.log('FINDING', JSON.stringify({ sev: finding.severity, fp: finding.fingerprintId, items: finding.items, totalDetected: finding.totalDetected, diagnostic: finding.diagnostic ?? null, fix: finding.fix ?? null }));
  assert.equal(finding.severity, 'critical');
  assert.equal(finding.items, null);
});
test('recommendations: ungrouped per-finding rec with no actions, no evidence', () => {
  console.log('REC', JSON.stringify({ type: rec.rec_type, group: rec.group_key, actions: rec.actions, evidence: rec.evidence, why: rec.why_it_matters, prio: rec.priority }));
  assert.equal(rec.rec_type, 'finding');
  assert.equal(rec.actions, null);
  const t = buildPriorityTasks(issues, recs).find(t => t._recFingerprint === 'lh:lcp-breakdown-insight');
  console.log('ACTION PLAN TASK', JSON.stringify({ sev: t?.severity, msg: t?.message }));
});

const call = (persona = 'cms-admin') => route.POST(new Request('https://x/api/guide-plan', { method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ recFingerprint: 'lh:lcp-breakdown-insight', reportId: 's', persona, focusIssue: { message: 'LCP breakdown', fingerprintId: finding.fingerprintId } }) }));
const okPlan = { evidenceSummary: 'LCP breakdown shows delays.', steps: [{ title: 'Preload the hero image', owner: { action: 'a' }, developer: { action: 'b' } }] };
const msg = text => new Response(JSON.stringify({ model: 'claude-haiku-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text }], usage: {} }), { status: 200 });

for (const [name, fn] of [
  ['AI succeeds', () => msg(JSON.stringify(okPlan))],
  ['AI 529 overloaded', () => new Response(JSON.stringify({ error: { message: 'Overloaded' } }), { status: 529 })],
  ['AI timeout', () => { const e = new Error('The operation was aborted due to timeout'); e.name = 'TimeoutError'; throw e; }],
  ['AI truncated (max_tokens)', () => new Response(JSON.stringify({ stop_reason: 'max_tokens', content: [{ type: 'text', text: '{"evidenceSummary": "LCP' }], usage: { output_tokens: 4096 } }), { status: 200 })],
  ['AI only thinking block', () => new Response(JSON.stringify({ stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: '...' }] }), { status: 200 })],
]) {
  test(`guide-plan: ${name}`, async () => {
    anthropic = fn;
    const res = await call();
    const body = await res.json();
    let prompt = '';
    if (name === 'AI succeeds') {
      anthropic = b => { prompt = b.messages[0].content; return msg(JSON.stringify(okPlan)); };
      await call('developer');
      console.log('PROMPT EVIDENCE SECTION:\n' + prompt.slice(prompt.indexOf('SCAN EVIDENCE'), prompt.indexOf('TASK:')));
    }
    console.log(`RESULT [${name}] status=${res.status}`, JSON.stringify({ planSource: body.plan?.planSource ?? null, fallback: body.fallback ?? false, reason: body.reason ?? null, actions: body.actions ?? null }));
  });
}

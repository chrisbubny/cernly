// Architectural invariants enforced against PRODUCTION modules.
// Each test names the invariant (CLAUDE.md §5 / docs/*) it guards. Characterization
// tests (KI-*) pin documented current gaps so the docs and code cannot drift silently;
// flip them when the Phase 1 change that fixes the gap lands.
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';

const { RECOMMENDATION_GROUPS, buildBaseRecommendations } = await import('../lib/recommendations.js');
const { getSupportedGroupKeys } = await import('../lib/static-guidance.js');
const { assignIssueFingerprintIds } = await import('../lib/scoring.js');
const { buildPriorityTasks } = await import('../lib/priority-tasks.js');
const { generateGuidancePlan } = await import('../lib/guidance.js');
const { runLighthouse } = await import('../lib/analyzers/lighthouse.js');
const { classify, analyzerChecks } = await import('../scripts/finding-coverage.mjs');

const quiet = () => { for (const m of ['log', 'info', 'warn', 'error']) mock.method(console, m, () => {}); };

test('findings §5.2: every recommendation group has a static plan', () => {
  const statics = new Set(getSupportedGroupKeys());
  for (const k of Object.keys(RECOMMENDATION_GROUPS)) assert.ok(statics.has(k), `group ${k} has no static plan`);
});

test('findings §2: every SEO, accessibility and security check that can be critical/warning belongs to a group', () => {
  for (const { id, severity } of analyzerChecks()) {
    if (severity === 'info') continue;
    const [source, checkId] = id.split(':');
    const issues = assignIssueFingerprintIds([{ source, checkId, area: 'X', severity: 'critical', message: id }]);
    const recs = buildBaseRecommendations(issues, {});
    assert.ok(recs.some(r => r.rec_type === 'group' && r.finding_fingerprints.includes(id)), `${id} has no group recommendation`);
    assert.ok(!recs.some(r => r.rec_type === 'finding'), `${id} produced a per-finding rec`);
  }
});

test('CLAUDE.md §5.3 identity: canonical IDs are <source>:<id>; duplicates get ordinal display IDs only', () => {
  const out = assignIssueFingerprintIds([
    { source: 'lighthouse', auditId: 'unused-javascript', severity: 'warning', message: 'a' },
    { source: 'lighthouse', auditId: 'unused-javascript', severity: 'warning', message: 'b' },
    { source: 'seo', checkId: 'title_missing', severity: 'critical', message: 'c' },
    { source: 'ssl', checkId: 'https_missing', severity: 'critical', message: 'd' },
    { source: 'a11y', checkId: 'html_lang_missing', severity: 'warning', message: 'e' },
  ]);
  assert.deepEqual(out.map(i => i.canonicalFingerprintId), ['lh:unused-javascript', 'lh:unused-javascript', 'seo:title_missing', 'ssl:https_missing', 'a11y:html_lang_missing']);
  assert.equal(out[0].fingerprintId, 'lh:unused-javascript');
  assert.equal(out[1].fingerprintId, 'lh:unused-javascript:2');
});

test('CLAUDE.md §5.3 / ADR-007/008: Action Plan tasks never carry a rec fingerprint as a finding ID; rec-backed tasks are rec-level', () => {
  const issues = assignIssueFingerprintIds([
    { source: 'lighthouse', auditId: 'unused-javascript', area: 'Performance', severity: 'warning', message: 'Unused JS' },
    { source: 'seo', checkId: 'title_missing', area: 'SEO', severity: 'critical', message: 'No title' },
    { source: 'lighthouse', auditId: 'legacy-javascript-insight', area: 'Performance', severity: 'critical', message: 'Legacy JS' },
  ]);
  const recs = buildBaseRecommendations(issues, {});
  const recFps = new Set(recs.map(r => r.fingerprint));
  const tasks = buildPriorityTasks(issues, recs);
  assert.ok(tasks.length >= 3);
  for (const t of tasks) {
    if (t._rec) assert.equal(t._isRecLevelContext, true, `${t._recFingerprint} task must be rec-level`);
    if (t._rec?.rec_type === 'group' && t.fingerprintId) {
      assert.ok(!(t.fingerprintId in RECOMMENDATION_GROUPS) && !recFps.has(t.fingerprintId), `task fingerprintId ${t.fingerprintId} is a group rec fingerprint`);
    }
  }
});

test('ADR-005: a grouped finding stored as a legacy per-finding rec still resolves to its group static plan', async () => {
  quiet();
  const saved = process.env.ANTHROPIC_API_KEY; delete process.env.ANTHROPIC_API_KEY;
  try {
    for (const [groupKey, g] of Object.entries(RECOMMENDATION_GROUPS)) {
      const exact = g.findingPrefixes.find(p => !p.endsWith('-'));
      if (!exact) continue;
      for (const rec of [{ fingerprint: exact, rec_type: 'finding', group_key: null, category: g.category, title: 't' },
                         { fingerprint: exact, rec_type: 'finding', group_key: exact, category: g.category, title: 't' }]) {
        const plan = await generateGuidancePlan(rec, 'site.test', 'owner', null, null, 'https://site.test/');
        assert.ok(!plan.fallback, `${exact} (group ${groupKey}) fell through to bare fallback`);
        assert.equal(plan.planSource, 'static');
      }
    }
  } finally { if (saved !== undefined) process.env.ANTHROPIC_API_KEY = saved; }
});

test('CLAUDE.md §5.8: Lighthouse is requested for the Performance category only (PSI default)', async () => {
  quiet();
  let url = null;
  const real = global.fetch;
  global.fetch = async u => { url = String(u); return Response.json({ lighthouseResult: { categories: { performance: { score: 0.9 } }, audits: {} } }); };
  try { await runLighthouse('https://site.test'); } finally { global.fetch = real; }
  assert.ok(url?.includes('pagespeedonline'), 'PSI called');
  assert.ok(!/[?&]category=/.test(url), `PSI request names a category: ${url}`);
  assert.match(url, /strategy=mobile/);
});

test('KI-1/KI-3 (characterization): exactly these Lighthouse IDs reach a template-less per-finding rec', () => {
  const ids = classify().rows.filter(r => r.guidedFix === 'per-finding rec: AI → bare fallback').map(r => r.id).sort();
  assert.deepEqual(ids, [
    'lh:bf-cache', 'lh:cls-culprits-insight', 'lh:document-latency-insight', 'lh:duplicated-javascript-insight',
    'lh:first-contentful-paint', 'lh:interactive', 'lh:largest-contentful-paint', 'lh:lcp-breakdown-insight',
    'lh:lcp-discovery-insight', 'lh:legacy-javascript-insight', 'lh:max-potential-fid', 'lh:modern-http-insight',
    'lh:speed-index', 'lh:unminified-css', 'lh:unminified-javascript', 'lh:viewport-insight',
  ]);
});

test('KI-10 (characterization): 25 group prefixes name audits Lighthouse 13.6 does not emit', () => {
  assert.equal(classify().deadPrefixes.length, 25);
});

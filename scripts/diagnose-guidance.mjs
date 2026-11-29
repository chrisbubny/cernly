#!/usr/bin/env node
/**
 * scripts/diagnose-guidance.mjs — LIVE guidance generation check (not in CI).
 *
 *   ANTHROPIC_API_KEY=<real key> node --import ./lib/__tests__/alias-loader.mjs scripts/diagnose-guidance.mjs [--all-personas] [--json]
 *   (npm run test:guidance-live -- [--all-personas] passes the same flags)
 *
 * Answers: "is AI guidance working right now, and if not, why?"
 * (docs/investigations/2026-11-29 §1.4, docs/known-issues.md KI-3/KI-16).
 *
 * It calls the PRODUCTION generateGuidancePlan() from lib/guidance.js for two
 * recommendations built by the production builders from a synthetic issue set:
 *   - a GROUP rec (image-delivery-insight → image-optimization): AI failure
 *     falls back to its static template (planSource 'static');
 *   - a PER-FINDING rec (lcp-breakdown-insight): no template, so AI failure
 *     gives the bare "not yet available" fallback the user saw.
 *
 * Privacy: prints only planSource, the fallback reason code, model, token
 * counts, step count and duration. It never prints prompts, plan text, model
 * output or the key. guidance.js's own console output is suppressed while it
 * runs; only its reason/model fields are parsed out of those lines.
 * Cost: one small Anthropic request per rec × persona (2 by default).
 */
import { performance } from 'node:perf_hooks';

const args = process.argv.slice(2);
const personas = args.includes('--all-personas') ? ['owner', 'cms-admin', 'developer'] : ['owner'];
const asJson = args.includes('--json');

const key = process.env.ANTHROPIC_API_KEY || '';
if (!key || key === 'sk-test-fake') {
  console.error('ANTHROPIC_API_KEY must be a real key for this live check (it is never printed).');
  process.exit(2);
}

const { generateGuidancePlan } = await import('../lib/guidance.js');
const { buildBaseRecommendations } = await import('../lib/recommendations.js');
const { assignIssueFingerprintIds } = await import('../lib/scoring.js');

const issues = assignIssueFingerprintIds([
  { source: 'lighthouse', auditId: 'image-delivery-insight', area: 'Performance', severity: 'warning',
    message: 'Improve image delivery', displayValue: 'Est savings of 420 KiB',
    items: [{ url: 'https://example.com/hero.jpg', totalBytes: 512000, wastedBytes: 430080 }] },
  { source: 'lighthouse', auditId: 'lcp-breakdown-insight', area: 'Performance', severity: 'critical',
    message: 'LCP breakdown', description: 'Each subpart has specific improvement strategies.' },
]);
const recs = buildBaseRecommendations(issues, {});
const targets = [
  ['group', recs.find(r => r.rec_type === 'group' && r.finding_fingerprints.includes('lh:image-delivery-insight'))],
  ['per-finding', recs.find(r => r.fingerprint === 'lh:lcp-breakdown-insight')],
];

const captured = [];
const real = { info: console.info, warn: console.warn, error: console.error, log: console.log };
const capture = () => { for (const m of Object.keys(real)) console[m] = (...a) => captured.push(a.map(String).join(' ')); };
const restore = () => Object.assign(console, real);
const field = (re) => { for (const l of captured) { const m = l.match(re); if (m) return m[1]; } return null; };

const results = [];
for (const [kind, rec] of targets) {
  for (const persona of personas) {
    captured.length = 0;
    capture();
    const t0 = performance.now();
    let plan, thrown = null;
    try { plan = await generateGuidancePlan(rec, 'example.com', persona, null, null, 'https://example.com/'); }
    catch (e) { thrown = e?.name || 'Error'; }
    const ms = Math.round(performance.now() - t0);
    restore();
    results.push({
      rec: rec.fingerprint, kind, persona, ms,
      outcome: thrown ? 'threw' : plan?.fallback ? 'unavailable' : plan?.planSource || 'unknown',
      reason: (plan?.reason || field(/using static fallback \| reason: (.+?) \| rec:/) || null)?.slice(0, 160) ?? null,
      model: field(/ai_success .*\| model: (\S+)/),
      inputTokens: field(/input_tokens: (\d+)/), outputTokens: field(/output_tokens: (\d+)/),
      steps: Array.isArray(plan?.steps) ? plan.steps.length : null,
      thrown,
    });
  }
}

if (asJson) { console.log(JSON.stringify({ at: new Date().toISOString(), results }, null, 2)); }
else {
  for (const r of results) {
    console.log(`${r.kind.padEnd(11)} ${r.rec.padEnd(26)} ${r.persona.padEnd(9)} ${r.outcome.padEnd(11)} ${String(r.ms).padStart(6)}ms` +
      (r.model ? `  model=${r.model} in=${r.inputTokens} out=${r.outputTokens} steps=${r.steps}` : '') +
      (r.reason ? `  reason=${r.reason}` : '') + (r.thrown ? `  threw=${r.thrown}` : ''));
  }
  const ai = results.filter(r => r.outcome === 'ai').length;
  console.log(`\n${ai}/${results.length} AI plans. ` + (ai === results.length
    ? 'AI guidance is working for these recs.'
    : 'AI guidance failed — group recs fall back to static templates, per-finding recs to "not yet available". See reason codes (docs/guided-fix.md §5).'));
}
process.exit(results.every(r => r.outcome === 'ai') ? 0 : 1);

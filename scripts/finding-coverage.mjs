#!/usr/bin/env node
/**
 * scripts/finding-coverage.mjs — finding-ID coverage report (diagnostic, read-only).
 *
 *   node --import ./lib/__tests__/alias-loader.mjs scripts/finding-coverage.mjs [--md] [--json]
 *
 * Lists every finding ID Cernly can emit and how PRODUCTION code treats it today:
 *   - Lighthouse Performance audits from the pinned list
 *     (__tests__/fixtures/lighthouse-13.6-performance-audits.json)
 *   - HTML analyzer check IDs (seo / a11y / ssl), enumerated from analyzer source
 * For each: recommendation group(s) (RECOMMENDATION_GROUPS), static plan
 * (lib/static-guidance.js), severity handling (insight allow-lists in
 * lib/insight-evidence.js / DEPENDENCY_AUDITS), and the resulting Guided Fix path.
 *
 * Phase 1 input for the finding catalog (docs/phase1-plan.md). Changes nothing.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const { RECOMMENDATION_GROUPS } = await import('../lib/recommendations.js');
const { getSupportedGroupKeys, getStaticGuidance } = await import('../lib/static-guidance.js');
const { INSIGHT_LIST_AUDITS, INSIGHT_TABLE_AUDITS } = await import('../lib/insight-evidence.js');
const { DEPENDENCY_AUDITS } = await import('../lib/lighthouse-evidence.js');

// Enumerates analyzer check IDs and the severity literal declared in the same
// object (nearest `severity:` within the enclosing braces). Enumeration only —
// the classification below always goes through production modules.
export function analyzerChecks() {
  const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');
  const out = new Map();
  const severityNear = (code, idx) => {
    const start = code.lastIndexOf('{', idx), end = code.indexOf('}', idx);
    const m = code.slice(start, end).match(/severity:\s*['"]([a-z]+)['"]/);
    return m ? m[1] : 'computed';
  };
  for (const [src, file] of [['seo', 'lib/analyzers/seo.js'], ['a11y', 'lib/analyzers/a11y.js'], ['ssl', 'lib/analyzers/ssl.js']]) {
    const code = read(file);
    for (const m of code.matchAll(/checkId:\s*['"]([a-z0-9_]+)['"]/g)) out.set(`${src}:${m[1]}`, severityNear(code, m.index));
    if (src === 'ssl') for (const m of code.matchAll(/key:\s*'([a-z-]+)'/g)) out.set(`ssl:missing_header_${m[1].replace(/-/g, '_')}`, severityNear(code, m.index));
  }
  return [...out.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([id, severity]) => ({ id, severity }));
}

export function classify() {
  const pinned = JSON.parse(fs.readFileSync(path.join(ROOT, '__tests__/fixtures/lighthouse-13.6-performance-audits.json'), 'utf8'));
  const statics = new Set(getSupportedGroupKeys());
  const groupsOf = fid => Object.entries(RECOMMENDATION_GROUPS)
    .filter(([, g]) => g.findingPrefixes.some(p => p.endsWith('-') ? fid.startsWith(p) : fid === p)).map(([k]) => k);
  const focusPlan = fid => { try { return !!getStaticGuidance({ fingerprint: fid, group_key: null }, 'owner', fid); } catch { return false; } };
  const nonScoring = new Set(pinned.nonScoringAudits || []);

  const row = (fid, source, kind, declaredSeverity = null) => {
    const auditId = fid.replace(/^lh:/, '');
    const groups = groupsOf(fid);
    const staticPlan = groups.some(g => statics.has(g)) || focusPlan(fid);
    const allowListed = source === 'lighthouse' && (INSIGHT_LIST_AUDITS.has(auditId) || INSIGHT_TABLE_AUDITS.has(auditId) || DEPENDENCY_AUDITS.has(auditId));
    const severity = source !== 'lighthouse' ? `analyzer: ${declaredSeverity}`
      : allowListed ? 'info (allow-listed)'
      : nonScoring.has(auditId) ? 'not emitted (informative/n.a.)'
      : 'score 0 → critical, <0.5 → warning';
    const guidedFix = groups.length ? (staticPlan ? 'group rec: AI → static' : 'group rec: AI → NONE')
      : severity.startsWith('not emitted') ? '—'
      : allowListed || declaredSeverity === 'info' ? 'info only: no rec'
      : 'per-finding rec: AI → bare fallback';
    return { id: fid, source, kind, groups, staticPlan, severity, guidedFix };
  };

  const rows = pinned.audits.map(a => row(`lh:${a.id}`, 'lighthouse', a.kind))
    .concat(analyzerChecks().map(c => row(c.id, c.id.split(':')[0], 'check', c.severity)));
  const deadPrefixes = Object.entries(RECOMMENDATION_GROUPS).flatMap(([k, g]) => g.findingPrefixes
    .filter(p => p.startsWith('lh:') && !pinned.audits.some(a => (p.endsWith('-') ? `lh:${a.id}`.startsWith(p) : `lh:${a.id}` === p)))
    .map(p => ({ group: k, prefix: p })));
  return { lighthouseVersion: pinned.lighthouseVersion, rows, deadPrefixes };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const { lighthouseVersion, rows, deadPrefixes } = classify();
  if (process.argv.includes('--json')) { console.log(JSON.stringify({ lighthouseVersion, rows, deadPrefixes }, null, 2)); process.exit(0); }
  const md = process.argv.includes('--md');
  if (md) {
    console.log(`| Finding ID | Kind | Group(s) | Static plan | Severity handling | Guided Fix path |\n|---|---|---|---|---|---|`);
    for (const r of rows) console.log(`| \`${r.id}\` | ${r.kind} | ${r.groups.join(', ') || '—'} | ${r.staticPlan ? 'yes' : 'no'} | ${r.severity} | ${r.guidedFix} |`);
  } else {
    for (const r of rows) console.log(`${r.id.padEnd(44)} ${r.kind.padEnd(10)} ${(r.groups.join(',') || '—').padEnd(24)} ${r.guidedFix}`);
  }
  const at = s => rows.filter(r => r.guidedFix === s).length;
  console.log(`\nLighthouse ${lighthouseVersion} + analyzer checks: ${rows.length} IDs · group→static ${at('group rec: AI → static')} · per-finding→bare fallback ${at('per-finding rec: AI → bare fallback')} · group→NONE ${at('group rec: AI → NONE')}`);
  console.log(`Group prefixes never emitted by Lighthouse ${lighthouseVersion}: ${deadPrefixes.length}`);
}

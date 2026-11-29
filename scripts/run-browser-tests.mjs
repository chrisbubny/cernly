#!/usr/bin/env node
/**
 * scripts/run-browser-tests.mjs — required browser-test command (`npm run test:browser`).
 *
 * Runs the Playwright suite in __tests__/browser/ against the bundled PRODUCTION
 * ReportClient (see docs/testing.md §Browser tests). It is a REQUIRED check:
 *
 *   - Browser unavailable (no @playwright/test, or no Chromium build)  → exit 1,
 *     printed as "BROWSER TESTS NOT RUN" with the reason. Never a silent pass.
 *   - Any failed test                                                   → exit 1
 *   - Any skipped test (test.skip / test.fixme / filtered out by a
 *     project condition)                                                → exit 1,
 *     each skipped test listed by name. Pass --allow-skipped to report
 *     them without failing (local iteration only — not for completion).
 *   - Zero tests executed                                               → exit 1
 *
 * Usage:
 *   npm run test:browser                    all browser tests
 *   npm run test:browser -- guided-fix      only files/titles matching (Playwright filter)
 *   npm run test:browser -- --allow-skipped
 *
 * Environment: PLAYWRIGHT_BROWSERS_PATH is honoured; if unset and /opt/pw-browsers
 * exists (preinstalled Chromium in the cloud workspace) it is used.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const allowSkipped = args.includes('--allow-skipped');
const passthrough = args.filter(a => a !== '--allow-skipped');
const REPORT = path.join(ROOT, '__tests__/browser/.dist/report.json');

function notRun(reason) {
  console.log(`\nBROWSER TESTS NOT RUN — ${reason}`);
  console.log('This is a required check: it fails rather than skipping silently. See docs/testing.md §Browser tests.');
  process.exit(1);
}

// ── Availability ─────────────────────────────────────────────────────────────
const env = { ...process.env };
if (!env.PLAYWRIGHT_BROWSERS_PATH && fs.existsSync('/opt/pw-browsers')) env.PLAYWRIGHT_BROWSERS_PATH = '/opt/pw-browsers';
let chromiumPath;
try {
  const require = createRequire(path.join(ROOT, 'package.json'));
  require.resolve('@playwright/test');
  const probe = spawnSync(process.execPath, ['-e', "process.stdout.write(require('playwright').chromium.executablePath())"], { cwd: ROOT, env, encoding: 'utf8' });
  chromiumPath = probe.stdout.trim();
} catch {
  notRun('@playwright/test is not installed (run npm install).');
}
if (!chromiumPath || !fs.existsSync(chromiumPath)) {
  notRun(`no Chromium build found${chromiumPath ? ` at ${chromiumPath}` : ''} (set PLAYWRIGHT_BROWSERS_PATH, or run npx playwright install chromium).`);
}

// ── Run ──────────────────────────────────────────────────────────────────────
fs.mkdirSync(path.dirname(REPORT), { recursive: true });
fs.rmSync(REPORT, { force: true });
const run = spawnSync(process.execPath, [path.join(ROOT, 'node_modules/@playwright/test/cli.js'), 'test', '--reporter=list,json', ...passthrough], {
  cwd: ROOT, stdio: ['ignore', 'inherit', 'inherit'],
  env: { ...env, PLAYWRIGHT_JSON_OUTPUT_NAME: REPORT },
});
if (!fs.existsSync(REPORT)) notRun(`Playwright exited (${run.status}) without producing a report — see output above.`);

// ── Summarize ────────────────────────────────────────────────────────────────
const report = JSON.parse(fs.readFileSync(REPORT, 'utf8'));
const tests = [];
const walk = (suite, trail) => {
  for (const s of suite.suites || []) walk(s, [...trail, s.title].filter(Boolean));
  for (const spec of suite.specs || []) for (const t of spec.tests || []) {
    tests.push({ title: [...trail, spec.title].join(' › '), status: t.status, outcome: t.results?.at(-1)?.status });
  }
};
for (const s of report.suites || []) walk(s, [s.title]);

const skipped = tests.filter(t => t.status === 'skipped');
const failed  = tests.filter(t => t.status === 'unexpected' || t.status === 'flaky');
const passed  = tests.filter(t => t.status === 'expected');
const errors  = report.errors || [];

if (skipped.length) {
  console.log(`\nSKIPPED browser tests (${skipped.length}):`);
  for (const t of skipped) console.log(`  SKIPPED  ${t.title}`);
}
if (failed.length) {
  console.log(`\nFAILED browser tests (${failed.length}):`);
  for (const t of failed) console.log(`  ${t.status === 'flaky' ? 'FLAKY ' : 'FAILED'}   ${t.title}`);
}
for (const e of errors) console.log(`\nGLOBAL ERROR: ${(e.message || '').split('\n')[0]}`);

console.log(`\nBrowser: ${tests.length} tests · ${passed.length} passed · ${failed.length} failed · ${skipped.length} skipped · Chromium ${report.config?.version ? `(Playwright ${report.config.version})` : ''}`);

if (!tests.length) notRun('no browser tests were collected (check the filter).');
if (failed.length || errors.length || run.status !== 0 && !skipped.length) process.exit(1);
if (skipped.length && !allowSkipped) {
  console.log('Skipped tests fail this required command. Use --allow-skipped only while iterating locally.');
  process.exit(1);
}
process.exit(0);

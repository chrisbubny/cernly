#!/usr/bin/env node
/**
 * scripts/run-tests.mjs — unified test harness (`npm test`).
 *
 * Runs every test file under __tests__/ and lib/__tests__/ with the environment
 * the suite was written for, and compares results with the documented
 * known-failure registry (__tests__/known-failures.json).
 *
 * Environment (forced, so a developer shell can never leak into tests):
 *   ANTHROPIC_API_KEY=sk-test-fake   fetch is mocked in every AI test
 *   DATABASE_URL, PAGESPEED_API_KEY, BRIGHTDATA_API_KEY, STRIPE_* removed
 * Invocation per file:
 *   node --experimental-test-module-mocks --import ./lib/__tests__/alias-loader.mjs [--test] <file>
 *   (--test for *.test.mjs; plain scripts and node:test files both report via exit code)
 *
 * Outcomes per file:
 *   PASS            exit 0, not registered as a known failure
 *   KNOWN FAIL      non-zero exit, registered in known-failures.json (with issue ID)
 *   NEW FAIL        non-zero exit, not registered          → harness exits 1
 *   UNEXPECTED PASS exit 0 but registered as failing       → harness exits 1
 *                   (fixed: remove the registry entry and the known-issues row)
 *
 * Usage:
 *   npm test                         all files
 *   npm test -- guidance ask         only files whose path contains a filter
 *   npm test -- --json               machine-readable summary on stdout
 *   npm test -- --with-db            also run DATABASE_URL-dependent files
 *                                    (requires DATABASE_URL in the shell; never production)
 *
 * Browser tests (__tests__/browser/*.spec.mjs, Playwright) are NOT run here; the
 * summary says so on every run. They are required separately:
 *   npm run test:browser             (scripts/run-browser-tests.mjs; fails if not run)
 *   npm run test:all                 npm test && npm run test:browser
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const asJson = args.includes('--json');
const withDb = args.includes('--with-db');
const filters = args.filter(a => !a.startsWith('--'));

// Files that are not tests, or need resources the harness does not provide.
const NOT_TESTS = [/__tests__\/helpers\//, /__tests__\/browser\//, /alias-(hooks|loader)\.mjs$/];
const NEEDS_DB = [/ask-quota-integration\.mjs$/, /guidance-cache-db\.mjs$/, /ask-allowance-db\.mjs$/, /guide-progress-db\.mjs$/, /migrate-db\.mjs$/];

function discover() {
  const out = [];
  const walk = dir => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.mjs')) out.push(path.relative(ROOT, p));
    }
  };
  walk(path.join(ROOT, '__tests__'));
  walk(path.join(ROOT, 'lib/__tests__'));
  return out.sort()
    .filter(f => !NOT_TESTS.some(re => re.test(f)))
    .filter(f => withDb || !NEEDS_DB.some(re => re.test(f)))
    .filter(f => !filters.length || filters.some(x => f.includes(x)));
}

const registry = JSON.parse(fs.readFileSync(path.join(ROOT, '__tests__/known-failures.json'), 'utf8'));
const known = new Map(registry.failures.map(k => [k.file, k]));

function env() {
  const e = { ...process.env, ANTHROPIC_API_KEY: 'sk-test-fake', NODE_ENV: 'test', NODE_NO_WARNINGS: '1' };
  for (const k of ['PAGESPEED_API_KEY', 'BRIGHTDATA_API_KEY', 'STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'CLERK_SECRET_KEY']) delete e[k];
  if (!withDb) delete e.DATABASE_URL;
  return e;
}

function run(file) {
  return new Promise(resolve => {
    const argv = ['--experimental-test-module-mocks', '--import', './lib/__tests__/alias-loader.mjs'];
    if (file.endsWith('.test.mjs')) argv.push('--test');
    argv.push(file);
    const started = Date.now();
    const child = spawn(process.execPath, argv, { cwd: ROOT, env: env() });
    let out = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { out += d; });
    const timer = setTimeout(() => { out += '\n[harness] timeout after 180s'; child.kill('SIGKILL'); }, 180_000);
    child.on('close', code => {
      clearTimeout(timer);
      // node:test reports nested failures indented; a failing suite also reports
      // its own "not ok" line. Plain scripts print "✗ …" or throw.
      const failing = [...new Set([...out.matchAll(/^\s*not ok \d+ - (.+?)(?: # .*)?$/gm)].map(m => m[1].trim())
        .concat([...out.matchAll(/^\s*✗ (?:FAIL: )?(.+)$/gm)].map(m => m[1].trim())))]
        .filter(n => !/\.m?js$/.test(n)); // file-level wrapper lines under --test
      const firstError = (out.match(/(AssertionError[^\n]*|Error: [^\n]*|✗ [^\n]*)/) || [])[1] || null;
      resolve({ file, code, ms: Date.now() - started, failing, firstError, out });
    });
  });
}

async function pool(items, size, fn) {
  const results = []; let i = 0;
  await Promise.all(Array.from({ length: size }, async () => { while (i < items.length) { const it = items[i++]; results.push(await fn(it)); } }));
  return results;
}

const files = discover();
const results = (await pool(files, Math.max(2, Math.min(6, os.cpus().length)), run)).sort((a, b) => a.file.localeCompare(b.file));

// Test-level comparison: a registered file is KNOWN FAIL only when exactly its
// registered tests fail. Any other failing test in that file is a NEW FAIL; a
// registered test that now passes is an UNEXPECTED PASS.
const rows = results.map(r => {
  const k = known.get(r.file);
  if (!k) return { ...r, status: r.code === 0 ? 'PASS' : 'NEW FAIL', issue: null, unexpected: r.failing, fixed: [] };
  const expected = new Set(k.failing);
  const unexpected = r.failing.filter(n => !expected.has(n));
  const fixed = k.failing.filter(n => !r.failing.includes(n));
  const status = r.code !== 0 && (unexpected.length || !r.failing.length) ? 'NEW FAIL'
    : fixed.length ? 'UNEXPECTED PASS'
    : r.code === 0 ? 'UNEXPECTED PASS' : 'KNOWN FAIL';
  return { ...r, status, issue: k.issue, unexpected, fixed };
});
const missing = registry.failures.filter(k => !files.includes(k.file) && (!filters.length || filters.some(x => k.file.includes(x))));

if (asJson) {
  console.log(JSON.stringify({ node: process.version, files: rows.map(({ out, ...r }) => r), missingRegistered: missing }, null, 2));
} else {
  const w = Math.max(...rows.map(r => r.file.length), 20);
  for (const r of rows) {
    const note = r.status === 'PASS' ? ''
      : r.status === 'KNOWN FAIL' ? `  [${r.issue}] ${r.failing.length} registered`
      : r.status === 'UNEXPECTED PASS' ? `  [${r.issue}] now passing: ${r.fixed.join('; ') || 'all'}`
      : `  ${r.unexpected[0] || r.firstError || `exit ${r.code}`}`;
    console.log(`${r.status.padEnd(15)} ${r.file.padEnd(w)} ${String(r.ms).padStart(6)}ms${note}`);
  }
  for (const r of rows.filter(r => r.status === 'NEW FAIL')) {
    console.log(`\n── ${r.file} (last 25 lines) ──\n${r.out.trim().split('\n').slice(-25).join('\n')}`);
  }
  const count = s => rows.filter(r => r.status === s).length;
  console.log(`\n${rows.length} files · ${count('PASS')} pass · ${count('KNOWN FAIL')} known fail · ${count('NEW FAIL')} new fail · ${count('UNEXPECTED PASS')} unexpected pass · Node ${process.version}`);
  if (missing.length) console.log(`Registry entries with no matching file: ${missing.map(m => m.file).join(', ')}`);
  if (!withDb) console.log('Skipped (needs --with-db and a non-production DATABASE_URL): ' + NEEDS_DB.map(String).join(', '));
  const specs = fs.readdirSync(path.join(ROOT, '__tests__/browser')).filter(f => f.endsWith('.spec.mjs'));
  console.log(`NOT RUN here: ${specs.length} browser spec files (__tests__/browser) — required separately: npm run test:browser (or npm run test:all)`);
}
process.exit(rows.some(r => r.status === 'NEW FAIL' || r.status === 'UNEXPECTED PASS') || missing.length ? 1 : 0);

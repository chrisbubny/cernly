// Verifies scripts/diagnose-guidance.mjs end to end with a mocked Anthropic transport:
// it reports outcome/reason/model fields and never prints prompt or plan text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const ROOT = path.join(path.dirname(new URL(import.meta.url).pathname), '..');
function runWith(mockBody) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'diag-'));
  const preload = path.join(dir, 'mock-fetch.mjs');
  fs.writeFileSync(preload, `globalThis.fetch = async () => (${mockBody})();`);
  const r = spawnSync(process.execPath, ['--import', './lib/__tests__/alias-loader.mjs', '--import', preload, 'scripts/diagnose-guidance.mjs', '--json'],
    { cwd: ROOT, env: { ...process.env, ANTHROPIC_API_KEY: 'sk-live-looking-key-for-test' }, encoding: 'utf8' });
  fs.rmSync(dir, { recursive: true, force: true });
  return r;
}
const SECRET_PLAN_TEXT = 'SECRET-PLAN-TEXT-should-never-print';

test('reports AI success with model and tokens, without plan text or key', () => {
  const plan = JSON.stringify({ evidenceSummary: SECRET_PLAN_TEXT, steps: [{ title: SECRET_PLAN_TEXT, owner: { action: 'a' }, developer: { action: 'b' } }] });
  const r = runWith(`() => new Response(JSON.stringify({ model: 'claude-haiku-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: ${JSON.stringify(plan)} }], usage: { input_tokens: 900, output_tokens: 300 } }), { status: 200 })`);
  const out = JSON.parse(r.stdout);
  assert.equal(r.status, 0);
  assert.deepEqual(out.results.map(x => x.outcome), ['ai', 'ai']);
  assert.equal(out.results[0].model, 'claude-haiku-5-5');
  assert.ok(!r.stdout.includes(SECRET_PLAN_TEXT) && !r.stderr.includes(SECRET_PLAN_TEXT), 'plan text never printed');
  assert.ok(!r.stdout.includes('sk-live-looking-key') && !r.stderr.includes('sk-live-looking-key'), 'key never printed');
});

test('reports failure reasons: static for group rec, unavailable for per-finding rec', () => {
  const r = runWith(`() => new Response(JSON.stringify({ error: { message: 'Overloaded' } }), { status: 529 })`);
  const out = JSON.parse(r.stdout);
  assert.equal(r.status, 1);
  const [group, finding] = out.results;
  assert.equal(group.outcome, 'static');
  assert.match(group.reason, /^api_529/);
  assert.equal(finding.outcome, 'unavailable');
  assert.match(finding.reason, /^api_529/);
});

test('refuses to run with the fake test key', () => {
  const r = spawnSync(process.execPath, ['--import', './lib/__tests__/alias-loader.mjs', 'scripts/diagnose-guidance.mjs'],
    { cwd: ROOT, env: { ...process.env, ANTHROPIC_API_KEY: 'sk-test-fake' }, encoding: 'utf8' });
  assert.equal(r.status, 2);
});

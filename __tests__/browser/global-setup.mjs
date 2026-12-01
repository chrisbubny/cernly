// Builds the production report client bundle and the production-generated fixture.
import { spawnSync } from 'node:child_process';
import { buildHarness } from './harness/build.mjs';

export default async function globalSetup() {
  await buildHarness();
  const r = spawnSync(process.execPath, ['--import', './lib/__tests__/alias-loader.mjs', '__tests__/browser/harness/make-fixtures.mjs'],
    { encoding: 'utf8', env: { ...process.env, ANTHROPIC_API_KEY: 'sk-test-fake', NODE_NO_WARNINGS: '1' } });
  if (r.status !== 0) throw new Error(`fixture generation failed:\n${r.stderr}`);
}

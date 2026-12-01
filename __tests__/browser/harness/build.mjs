// Bundles harness/entry.jsx with esbuild for the Playwright browser tests.
// Output: __tests__/browser/.dist/app.js (gitignored). Called from playwright globalSetup.
import { build } from 'esbuild';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..', '..', '..');

export async function buildHarness() {
  await build({
    entryPoints: [path.join(HERE, 'entry.jsx')],
    outfile: path.join(HERE, '..', '.dist', 'app.js'),
    bundle: true, format: 'esm', platform: 'browser', target: 'chrome120',
    jsx: 'automatic', loader: { '.js': 'jsx' }, sourcemap: 'inline', logLevel: 'warning',
    define: { 'process.env.NODE_ENV': '"development"' },
    alias: {
      'next/link': path.join(HERE, 'stubs/next-link.jsx'),
      'next/navigation': path.join(HERE, 'stubs/next-navigation.js'),
      '@clerk/nextjs': path.join(HERE, 'stubs/clerk.js'),
      '@': ROOT,
    },
  });
}
if (process.argv[1] === fileURLToPath(import.meta.url)) await buildHarness();

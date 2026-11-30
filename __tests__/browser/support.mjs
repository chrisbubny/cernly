// Shared browser-test setup: serves the bundled production ReportClient on a fake
// origin and answers every /api/* call from fixtures. Unhandled API calls fail the test.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIST = path.join(path.dirname(fileURLToPath(import.meta.url)), '.dist');
export const fixture = () => JSON.parse(fs.readFileSync(path.join(DIST, 'fixtures.json'), 'utf8'));

const json = (route, body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

/**
 * @param {import('@playwright/test').Page} page
 * @param {{ guidePlan?: (body, route) => any, ask?: (body, route) => any, verify?: (body, route) => any,
 *           workItemsMap?: object, report?: object, search?: string }} opts
 *   search — query string for the report URL (e.g. '?verify=x&prevReportId=1')
 * @returns {{ calls: Record<string, any[]>, unhandled: string[] }}
 */
export async function openReport(page, opts = {}) {
  const { report } = opts.report ? { report: opts.report } : fixture();
  const calls = { guidePlan: [], ask: [], workItemsPatch: [], verify: [] };
  const unhandled = [];
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Cernly report (test)</title></head>
    <body><div id="root"></div><script>window.__HARNESS__=${JSON.stringify({ slug: report.slug, search: opts.search || '' })}</script>
    <script type="module" src="/app.js"></script></body></html>`;

  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    const method = route.request().method();
    const body = () => { try { return JSON.parse(route.request().postData() || 'null'); } catch { return null; } };
    if (url.hostname !== 'cernly.test') return route.abort();              // no external network
    if (!url.pathname.startsWith('/api/')) {
      if (url.pathname === '/app.js') return route.fulfill({ path: path.join(DIST, 'app.js'), contentType: 'text/javascript' });
      return route.fulfill({ status: 200, contentType: 'text/html', body: html });
    }
    switch (url.pathname) {
      case '/api/report': return json(route, report);
      case '/api/work-items':
        // opts.workItems(method, body, route) lets a test model the real API (e.g. a
        // stateful store that survives reloads); otherwise a static map is served.
        if (method === 'PATCH') {
          const b = body(); calls.workItemsPatch.push(b);
          if (opts.workItems) return opts.workItems('PATCH', b, route);
          // Default: the production success shape (app/api/work-items PATCH).
          return json(route, { workItem: { id: 1, recFingerprint: b?.recFingerprint, userStatus: b?.userStatus || 'in_progress', guideProgress: b?.guideProgress || null } });
        }
        if (method === 'POST') return json(route, { item: { id: 1, rec_fingerprint: body()?.recFingerprint, status: 'in_progress', guide_progress: {} } });
        if (opts.workItems) return opts.workItems('GET', null, route);
        return json(route, { workItems: opts.workItemsMap || {} });   // production shape: map keyed by rec fingerprint
      case '/api/work-items/verify': {
        const b = body(); calls.verify.push(b);
        return opts.verify ? opts.verify(b, route) : json(route, { error: 'no handler' }, 500);
      }
      case '/api/scan-history': return json(route, { scans: [], history: [] });
      case '/api/site-preferences': return json(route, { preference: null });
      case '/api/capture-desktop': return json(route, { error: 'not in test' }, 404);
      case '/api/guide-plan': {
        const b = body(); calls.guidePlan.push(b);
        return opts.guidePlan ? opts.guidePlan(b, route) : json(route, { error: 'no handler' }, 500);
      }
      case '/api/ask': {
        const b = body(); calls.ask.push(b);
        return opts.ask ? opts.ask(b, route) : json(route, { answer: 'Test answer.' });
      }
      default:
        unhandled.push(`${method} ${url.pathname}`);
        return json(route, { error: 'unhandled in test' }, 501);
    }
  });
  await page.goto(`/report/${report.slug}${opts.search || ''}`);
  return { calls, unhandled, report };
}

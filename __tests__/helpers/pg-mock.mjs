// Shared pg mock for tests that drive the real lib/store.js.
// Call installPgMock() BEFORE importing lib/store.js. The test runs under
// --experimental-test-module-mocks (the unified harness always passes it).
//
//   const db = installPgMock();
//   db.onQuery(/FROM recommendations/, () => ({ rows: [...] }));
//   const store = await import('../lib/store.js');
//   ... db.calls → [{ sql, params }]
import { mock } from 'node:test';

export function installPgMock() {
  const handlers = [];
  const calls = [];
  async function query(sql, params = []) {
    calls.push({ sql: String(sql), params });
    for (const [re, fn] of handlers) if (re.test(sql)) return fn(sql, params) ?? { rows: [], rowCount: 0 };
    return { rows: [], rowCount: 0 };
  }
  class Pool {
    query = query;
    async connect() { return { query, release() {} }; }
    on() {}
  }
  mock.module('pg', { namedExports: { Pool }, defaultExport: { Pool } });
  process.env.DATABASE_URL = 'postgres://test:test@localhost:5432/test';
  return {
    calls,
    onQuery(re, fn) { handlers.push([re, fn]); },
    reset() { calls.length = 0; handlers.length = 0; },
  };
}

// D8 client contract (lib/ask-context.js): only an HTTP 200 answer is an answer;
// failed turns never become model context. Used by both Ask UIs (ReportClient
// AskCernlyDrawer and GuidedFix inline Ask); browser coverage in report-ui.spec.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { interpretAskResponse, askHistory, buildAskRequestBody } from '../ask-context.js';

test('200 with an answer → answer', () => {
  assert.deepEqual(interpretAskResponse(200, { answer: 'Do X.' }), { kind: 'answer', text: 'Do X.' });
});

test('200 without usable text is a failure, never an empty answer', () => {
  for (const body of [{}, { answer: '' }, { answer: '   ' }, { answer: null }, null, 'oops']) {
    assert.equal(interpretAskResponse(200, body).kind, 'failure', JSON.stringify(body));
  }
});

test('server message, retryable and allowance flags are passed through', () => {
  const r = interpretAskResponse(503, { error: 'ai_unavailable', message: "Temporarily unavailable. This request didn't count toward your monthly allowance.", retryable: true, allowanceReleased: true });
  assert.deepEqual(r, { kind: 'failure', message: "Temporarily unavailable. This request didn't count toward your monthly allowance.", retryable: true, allowanceReleased: true });
});

test('status defaults when the body has no message: 503/500 retryable; 401/422/429 not', () => {
  assert.equal(interpretAskResponse(503, {}).retryable, true);
  assert.equal(interpretAskResponse(500, {}).retryable, true);
  for (const s of [401, 422, 429]) assert.equal(interpretAskResponse(s, {}).retryable, false, String(s));
  assert.match(interpretAskResponse(429, {}).message, /limit/);
  assert.equal(interpretAskResponse(500, { retryable: false }).retryable, false, 'server decides when it says so');
  assert.equal(interpretAskResponse(503, {}).allowanceReleased, null, 'no claim without the server saying so');
});

test('a 4xx/5xx body carrying an `answer` (old servers) is still a failure', () => {
  assert.equal(interpretAskResponse(500, { answer: 'Something went wrong — please try again.' }).kind, 'failure');
});

test('askHistory drops failed turns and keeps the last 6 of the rest', () => {
  const msgs = [
    { role: 'assistant', content: 'Hi' },
    { role: 'user', content: 'Q1' }, { role: 'assistant', content: 'A1' },
    { role: 'user', content: 'Q2', failed: true }, { role: 'assistant', content: 'Unavailable', failed: true, retryable: true, question: 'Q2' },
    { role: 'user', content: 'Q3' }, { role: 'assistant', content: 'A3' },
    { role: 'user', content: 'Q4' }, { role: 'assistant', content: 'A4' },
  ];
  const h = askHistory(msgs);
  assert.ok(!h.some(m => m.content === 'Unavailable' || m.content === 'Q2'));
  assert.equal(h.length, 6);
  assert.deepEqual(h.at(-1), { role: 'assistant', content: 'A4' });
  assert.ok(h.every(m => Object.keys(m).join() === 'role,content'), 'UI-only fields stripped');
});

test('buildAskRequestBody sends askHistory (no failed turns)', () => {
  const body = buildAskRequestBody({ question: 'Q', reportId: 's', messages: [
    { role: 'user', content: 'Q0', failed: true }, { role: 'assistant', content: 'Err', failed: true }, { role: 'user', content: 'Q' },
  ] });
  assert.deepEqual(body.messages, [{ role: 'user', content: 'Q' }]);
});

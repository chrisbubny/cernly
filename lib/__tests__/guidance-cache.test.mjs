// Guided Fix plan cache policy (Step 2 PR 2 — KI-16, D9). Production module:
// lib/guidance-cache.js. Route behaviour: __tests__/guidance-cache-route.test.mjs;
// SQL on a real database: __tests__/guidance-cache-db.mjs (--with-db).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyGuidanceFailure, isValidAiEntry, isFallbackEntry, platformKeyFor, cooldownMs, decideCacheUse,
  aiEntry, failedEntry, responseMeta, publicPlan,
  COOLDOWN_BASE_MS, COOLDOWN_CAP_MS, CONFIG_RETRY_MS, OUTPUT_MAX_ATTEMPTS, RETRY_FLOOR_MS,
} from '../guidance-cache.js';

const FP = 'fp-current';
const T0 = Date.parse('2026-11-29T12:00:00Z');
const AI = { planFingerprint: FP, planSource: 'ai', steps: [{ title: 'x' }], evidenceSummary: 'AI' };
const STATIC = { planFingerprint: FP, planSource: 'static', isStatic: true, steps: [{ title: 's' }], evidenceSummary: 'Standard' };
const ctx = (o = {}) => ({ currentFp: FP, platformKey: 'none', apiKeyPresent: true, now: T0, ...o });
const failed = (o = {}) => failedEntry({ staticPlan: STATIC, previous: null, reason: 'timeout', platformKey: 'none', now: T0, rand: 0.5, ...o });

test('failure classes', () => {
  for (const r of ['timeout', 'network_error', 'empty_response', 'api_429', 'api_408', 'api_500', 'api_529', 'api_503']) assert.equal(classifyGuidanceFailure(r), 'transient', r);
  for (const r of ['truncated', 'json_parse', 'validation']) assert.equal(classifyGuidanceFailure(r), 'output', r);
  for (const r of ['no_api_key', 'api_400', 'api_401', 'api_403', 'api_404']) assert.equal(classifyGuidanceFailure(r), 'config', r);
});

test('valid AI entries: marked, and legacy without aiStatus; fallbacks are not', () => {
  assert.equal(isValidAiEntry(aiEntry(AI, { platformKey: 'none' })), true);
  assert.equal(isValidAiEntry(AI), true, 'legacy AI entry');
  assert.equal(isValidAiEntry({ ...AI, planSource: undefined }), true, 'oldest entries had no planSource');
  assert.equal(isValidAiEntry(STATIC), false);
  assert.equal(isValidAiEntry(failed()), false);
  assert.equal(isValidAiEntry({ ...AI, steps: [] }), false, 'no steps is not usable guidance');
  assert.equal(isFallbackEntry(STATIC), true);
  assert.equal(isFallbackEntry(failed()), true);
  assert.equal(isFallbackEntry(AI), false);
});

test('platform key precedence matches the route (scan, then user-confirmed, else none)', () => {
  assert.equal(platformKeyFor({ name: 'WordPress' }, { name: 'Wix' }), 'scan:wordpress');
  assert.equal(platformKeyFor(null, { name: 'Wix' }), 'user:wix');
  assert.equal(platformKeyFor(null, null), 'none');
});

test('cooldown: exponential from base, capped, ±20 % jitter, output attempts capped', () => {
  assert.equal(cooldownMs('transient', 1, 0.5), COOLDOWN_BASE_MS);
  assert.equal(cooldownMs('transient', 2, 0.5), 2 * COOLDOWN_BASE_MS);
  assert.equal(cooldownMs('transient', 50, 0.5), COOLDOWN_CAP_MS);
  assert.equal(cooldownMs('transient', 1, 0), Math.round(COOLDOWN_BASE_MS * 0.8));
  assert.equal(cooldownMs('transient', 1, 0.999999), Math.round(COOLDOWN_BASE_MS * (1 + 0.2 * (2 * 0.999999 - 1))));
  assert.ok(cooldownMs('transient', 50, 0.999999) <= COOLDOWN_CAP_MS * 1.2);
  assert.equal(cooldownMs('output', OUTPUT_MAX_ATTEMPTS - 1, 0.5) > 0, true);
  assert.equal(cooldownMs('output', OUTPUT_MAX_ATTEMPTS, 0.5), null);
  assert.equal(cooldownMs('config', 1, 0.5), CONFIG_RETRY_MS);
});

test('miss and fingerprint change → generate (cache identity unchanged)', () => {
  assert.equal(decideCacheUse(null, ctx()).action, 'generate');
  assert.equal(decideCacheUse({ ...AI, planFingerprint: 'old' }, ctx()).action, 'generate');
});

test('valid AI guidance is served, also with a user retry, an outage or no key', () => {
  for (const o of [{}, { userRetry: true }, { apiKeyPresent: false }]) {
    assert.deepEqual(decideCacheUse(aiEntry(AI, { platformKey: 'none' }), ctx(o)), { action: 'serve', why: 'ai_hit' });
    assert.equal(decideCacheUse(AI, ctx(o)).action, 'serve', 'legacy AI entry');
  }
});

test('AI guidance is regenerated only when the platform it was tailored to changed', () => {
  assert.equal(decideCacheUse(aiEntry(AI, { platformKey: 'none' }), ctx({ platformKey: 'user:wordpress' })).why, 'platform_changed');
  assert.equal(decideCacheUse(AI, ctx({ platformKey: 'user:wordpress' })).action, 'serve', 'legacy entries carry no platform key');
});

test('cooldown boundary: served 1 ms before retryAfter, regenerated at retryAfter', () => {
  const e = failed();
  const at = Date.parse(e.retryAfter);
  assert.equal(at - T0, COOLDOWN_BASE_MS);
  const before = decideCacheUse(e, ctx({ now: at - 1 }));
  assert.equal(before.action, 'serve');
  assert.equal(before.why, 'cooldown');
  assert.equal(before.retryAfterSeconds, 1);
  assert.deepEqual(decideCacheUse(e, ctx({ now: at })), { action: 'generate', why: 'cooldown_elapsed' });
});

test('user retry skips the cooldown, but not within 30 s of the last attempt', () => {
  const e = failed();
  const tooSoon = decideCacheUse(e, ctx({ userRetry: true, now: T0 + RETRY_FLOOR_MS - 1 }));
  assert.equal(tooSoon.action, 'serve');
  assert.equal(tooSoon.retryAfterSeconds, 1);
  assert.equal(decideCacheUse(e, ctx({ userRetry: true, now: T0 + RETRY_FLOOR_MS })).action, 'generate');
});

test('fallbacks are served without an AI attempt when no key is configured', () => {
  assert.equal(decideCacheUse(failed(), ctx({ now: T0 + COOLDOWN_CAP_MS * 2, apiKeyPresent: false })).why, 'ai_unconfigured');
  assert.equal(decideCacheUse(STATIC, ctx({ apiKeyPresent: false })).why, 'ai_unconfigured');
});

test('legacy static entry: one controlled retry; a failure keeps the legacy content and marks it', () => {
  assert.deepEqual(decideCacheUse(STATIC, ctx()), { action: 'generate', why: 'legacy_static_retry' });
  const legacy = { ...STATIC, evidenceSummary: 'Legacy standard text' };
  const next = failedEntry({ staticPlan: { ...STATIC, evidenceSummary: 'New standard text' }, previous: legacy, reason: 'api_529', platformKey: 'none', now: T0, rand: 0.5 });
  assert.equal(next.evidenceSummary, 'Legacy standard text', 'usable legacy guidance preserved');
  assert.equal(next.aiStatus, 'failed');
  assert.equal(next.attempts, 1);
  assert.equal(decideCacheUse(next, ctx({ now: T0 + 1000 })).why, 'cooldown', 'no repeated retries');
});

test('attempts grow within a class and restart when the class changes', () => {
  const a1 = failed();
  const a2 = failedEntry({ staticPlan: STATIC, previous: a1, reason: 'api_529', platformKey: 'none', now: T0 + 1, rand: 0.5 });
  assert.equal(a2.attempts, 2);
  assert.equal(Date.parse(a2.retryAfter) - (T0 + 1), 2 * COOLDOWN_BASE_MS);
  const o1 = failedEntry({ staticPlan: STATIC, previous: a2, reason: 'json_parse', platformKey: 'none', now: T0 + 2, rand: 0.5 });
  assert.equal(o1.attempts, 1);
  assert.equal(o1.failureClass, 'output');
});

test('output failures stop automatic retries after the cap; user retry still allowed', () => {
  let e = null;
  for (let i = 0; i < OUTPUT_MAX_ATTEMPTS; i++) e = failedEntry({ staticPlan: STATIC, previous: e, reason: 'validation', platformKey: 'none', now: T0, rand: 0.5 });
  assert.equal(e.attempts, OUTPUT_MAX_ATTEMPTS);
  assert.equal(e.retryAfter, null);
  assert.equal(decideCacheUse(e, ctx({ now: T0 + COOLDOWN_CAP_MS * 10 })).why, 'retries_exhausted');
  assert.equal(decideCacheUse(e, ctx({ now: T0 + RETRY_FLOOR_MS, userRetry: true })).action, 'generate');
});

test('configuration failures are not retained indefinitely', () => {
  const noKey = failedEntry({ staticPlan: STATIC, previous: null, reason: 'no_api_key', platformKey: 'none', now: T0, rand: 0.5 });
  assert.equal(noKey.reasonCode, 'config:no_api_key');
  assert.equal(decideCacheUse(noKey, ctx({ now: T0 + 1 })).why, 'config_recovered', 'key now present → retry at once');
  const denied = failedEntry({ staticPlan: STATIC, previous: null, reason: 'api_401', platformKey: 'none', now: T0, rand: 0.5 });
  assert.equal(decideCacheUse(denied, ctx({ now: T0 + CONFIG_RETRY_MS - 1 })).action, 'serve');
  assert.equal(decideCacheUse(denied, ctx({ now: T0 + CONFIG_RETRY_MS })).why, 'cooldown_elapsed');
  assert.equal(decideCacheUse(denied, ctx({ now: T0 + 1, platformKey: 'user:wix' })).why, 'platform_changed');
});

test('response metadata and public plans carry no internal fields', () => {
  assert.deepEqual(responseMeta(aiEntry(AI, { platformKey: 'none' })), { aiStatus: 'ok', retryable: false });
  assert.deepEqual(responseMeta(failed(), { retryAfterSeconds: 9 }), { aiStatus: 'failed', reasonCode: 'transient:timeout', retryable: true, retryAfterSeconds: 9 });
  assert.deepEqual(responseMeta(STATIC), { aiStatus: 'unavailable', reasonCode: 'legacy:static', retryable: true });
  assert.ok(!('aiFailure' in publicPlan({ ...STATIC, aiFailure: 'timeout' })));
  assert.ok(!('aiFailure' in failedEntry({ staticPlan: { ...STATIC, aiFailure: 'timeout' }, previous: null, reason: 'timeout', platformKey: 'none', now: T0, rand: 0.5 })));
});

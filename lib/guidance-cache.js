/**
 * lib/guidance-cache.js
 *
 * Guided Fix plan cache policy (Step 2 PR 2 — KI-16, D9; ADR-024).
 * Pure functions: no I/O, no clock, no randomness of their own. The route
 * (app/api/guide-plan/route.js) supplies `now` and `rand` and does the I/O through
 * lib/store.js.
 *
 * Cache identity is unchanged: recommendations.guidance_plan[personaKey], valid
 * while entry.planFingerprint === derivePlanFingerprint(rec). This module only adds
 * metadata to entries and decides when a fallback entry may be regenerated.
 *
 * Rules
 *   - Valid personalized guidance (an AI plan for the current fingerprint) is never
 *     replaced by a fallback, and is regenerated only when the platform it was
 *     tailored to has changed.
 *   - After an AI failure the standard (static) plan is cached WITH a failure
 *     marker and served immediately, so usable guidance stays available.
 *   - A marked fallback is regenerated on the first open after its cooldown;
 *     a user Retry skips the cooldown (but not within RETRY_FLOOR_MS of the last
 *     attempt).
 *   - Legacy static entries (no marker; cached before this policy) get one
 *     controlled retry; if it fails the legacy plan content is kept.
 *   - Configuration failures are re-evaluated when configuration changes and,
 *     in any case, after CONFIG_RETRY_MS, so they are never retained indefinitely.
 */

export const COOLDOWN_BASE_MS   = 10 * 60 * 1000;      // provisional (D7 pending)
export const COOLDOWN_CAP_MS    = 6 * 60 * 60 * 1000;  // provisional (D7 pending)
export const CONFIG_RETRY_MS    = 6 * 60 * 60 * 1000;
export const OUTPUT_MAX_ATTEMPTS = 3;
export const RETRY_FLOOR_MS     = 30 * 1000;
export const JITTER             = 0.2;

/** Classify a guidance fallback reason code (lib/guidance.js GUIDANCE_FALLBACK_REASONS). */
export function classifyGuidanceFailure(reason) {
  if (!reason || typeof reason !== 'string') return 'transient';
  if (reason === 'no_api_key') return 'config';
  if (['timeout', 'network_error', 'empty_response'].includes(reason)) return 'transient';
  if (['truncated', 'json_parse', 'validation'].includes(reason)) return 'output';
  const m = /^api_(\d{3})$/.exec(reason);
  if (m) {
    const status = Number(m[1]);
    if (status === 429 || status === 408 || status >= 500) return 'transient';
    return 'config'; // 400/401/403/404 and other 4xx: request or key problem
  }
  return 'transient';
}

/** Personalized guidance: an AI plan, including legacy entries saved before `aiStatus`. */
export function isValidAiEntry(entry) {
  if (!entry || typeof entry !== 'object') return false;
  if (entry.aiStatus === 'ok') return true;
  if (entry.aiStatus) return false;
  if (entry.isStatic === true || entry.planSource === 'static') return false;
  return Array.isArray(entry.steps) && entry.steps.length > 0
    && (entry.planSource === 'ai' || entry.planSource == null);
}

/** A cached standard plan: marked failure entry, or a legacy static entry. */
export function isFallbackEntry(entry) {
  if (!entry || typeof entry !== 'object' || isValidAiEntry(entry)) return false;
  return entry.aiStatus === 'failed' || entry.isStatic === true || entry.planSource === 'static';
}

/**
 * What the plan was tailored to beyond the rec content: the scan-detected platform,
 * else the user-confirmed one (same precedence as the route), else none.
 */
export function platformKeyFor(detected, userConfirmed) {
  if (detected?.name) return `scan:${String(detected.name).toLowerCase()}`;
  if (userConfirmed?.name) return `user:${String(userConfirmed.name).toLowerCase()}`;
  return 'none';
}

/** Delay before the next automatic retry. `rand` in [0,1). Returns null when none. */
export function cooldownMs(failureClass, attempts, rand = 0.5) {
  if (failureClass === 'config') return CONFIG_RETRY_MS;
  if (failureClass === 'output' && attempts >= OUTPUT_MAX_ATTEMPTS) return null;
  const base = Math.min(COOLDOWN_BASE_MS * 2 ** Math.max(0, attempts - 1), COOLDOWN_CAP_MS);
  const jitter = 1 + JITTER * (2 * rand - 1);
  return Math.round(base * jitter);
}

/**
 * Decide what to do with the cached entry for this request.
 * @returns {{ action: 'serve'|'generate', why: string, retryAfterSeconds?: number }}
 */
export function decideCacheUse(entry, { currentFp, platformKey, apiKeyPresent, userRetry = false, now }) {
  if (!entry || entry.planFingerprint !== currentFp) return { action: 'generate', why: 'miss' };

  if (isValidAiEntry(entry)) {
    // Legacy AI entries carry no platformKey: served as before.
    if (entry.platformKey && entry.platformKey !== platformKey) return { action: 'generate', why: 'platform_changed' };
    return { action: 'serve', why: 'ai_hit' };
  }

  if (!isFallbackEntry(entry)) return { action: 'generate', why: 'unrecognised_entry' };
  if (!apiKeyPresent) return { action: 'serve', why: 'ai_unconfigured' };

  const lastAttempt = Date.parse(entry.failedAt || '') || 0;
  if (userRetry) {
    const since = now - lastAttempt;
    if (lastAttempt && since < RETRY_FLOOR_MS) {
      return { action: 'serve', why: 'retry_too_soon', retryAfterSeconds: Math.ceil((RETRY_FLOOR_MS - since) / 1000) };
    }
    return { action: 'generate', why: 'user_retry' };
  }

  // Legacy static (cached before this policy): one controlled retry.
  if (!entry.aiStatus) return { action: 'generate', why: 'legacy_static_retry' };

  if (entry.failureClass === 'config') {
    if (entry.reasonCode === 'config:no_api_key') return { action: 'generate', why: 'config_recovered' };
    if (entry.platformKey && entry.platformKey !== platformKey) return { action: 'generate', why: 'platform_changed' };
  }
  if (entry.retryAfter == null) return { action: 'serve', why: 'retries_exhausted' };
  const retryAt = Date.parse(entry.retryAfter);
  if (!Number.isFinite(retryAt) || now >= retryAt) return { action: 'generate', why: 'cooldown_elapsed' };
  return { action: 'serve', why: 'cooldown', retryAfterSeconds: Math.ceil((retryAt - now) / 1000) };
}

/** Cache entry for a successful AI plan. */
export function aiEntry(plan, { platformKey }) {
  return { ...plan, aiStatus: 'ok', platformKey };
}

/**
 * Cache entry for a failed generation that produced a standard plan.
 * When the previous entry was a fallback for the same fingerprint, its plan
 * content is kept (requirement: preserve usable standard guidance, D9) and only
 * the failure metadata is updated.
 */
export function failedEntry({ staticPlan, previous, reason, platformKey, now, rand }) {
  const failureClass = classifyGuidanceFailure(reason);
  const keepPrevious = isFallbackEntry(previous) && previous.planFingerprint === staticPlan.planFingerprint;
  const attempts = (keepPrevious && previous.aiStatus === 'failed' && previous.failureClass === failureClass ? previous.attempts || 0 : 0) + 1;
  const wait = cooldownMs(failureClass, attempts, rand);
  const { aiFailure: _drop, ...content } = keepPrevious ? previous : staticPlan;
  return {
    ...content,
    aiStatus: 'failed',
    failureClass,
    reasonCode: `${failureClass}:${reason}`,
    failedAt: new Date(now).toISOString(),
    attempts,
    retryAfter: wait == null ? null : new Date(now + wait).toISOString(),
    platformKey,
  };
}

/** Fields the API adds beside `plan` so the client can tell states apart (ADR-021 subset). */
export function responseMeta(entry, decision = {}) {
  if (isValidAiEntry(entry)) return { aiStatus: 'ok', retryable: false };
  const meta = {
    aiStatus: entry?.aiStatus === 'failed' ? 'failed' : 'unavailable',
    reasonCode: entry?.reasonCode || 'legacy:static',
    retryable: true,
  };
  if (decision.retryAfterSeconds) meta.retryAfterSeconds = decision.retryAfterSeconds;
  return meta;
}

/** Strip internal-only fields before a plan leaves the server or is cached. */
export function publicPlan(plan) {
  if (!plan || typeof plan !== 'object') return plan;
  const { aiFailure: _f, ...rest } = plan;
  return rest;
}

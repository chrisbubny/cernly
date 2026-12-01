/**
 * lib/ai-log-safety.js
 *
 * What may leave an AI call path in a log line or a browser response
 * (KI-17, KI-24; docs/step2-ai-reliability-plan.md §2).
 *
 * Allowed: HTTP status, the provider's error `type` identifier, model id, token
 * counts, durations, lengths, stop_reason, content block types, error class names
 * and system error codes. Never: provider error messages or bodies, prompt text,
 * model output (including JSON.parse error messages, which quote the input),
 * API keys.
 */

/** Provider error `type` (e.g. 'overloaded_error'); anything else becomes 'unknown'. */
export function safeErrorType(t) {
  return typeof t === 'string' && /^[a-z0-9_]{1,40}$/.test(t) ? t : 'unknown';
}

/** Error class name and system code only, e.g. "TypeError code=ECONNRESET". */
export function safeErrorSummary(e) {
  const name = typeof e?.name === 'string' && /^[A-Za-z]{1,40}$/.test(e.name) ? e.name : 'Error';
  const code = e?.cause?.code || e?.code;
  return typeof code === 'string' && /^[A-Z0-9_]{1,40}$/.test(code) ? `${name} code=${code}` : name;
}

import { getDetectedPlatform } from '@/lib/platform';
import { NextResponse } from 'next/server';
import { randomUUID } from 'crypto';
import { auth }         from '@clerk/nextjs/server';
import {
  ensureGuidanceColumns,
  getGuidancePlan,
  setGuidancePlanEntry,
  claimGuidanceGeneration,
  releaseGuidanceGeneration,
  getRecommendationsByReport,
} from '@/lib/store';
import { generateGuidancePlan, derivePlanFingerprint, staticGuidancePlan } from '@/lib/guidance';
import {
  decideCacheUse, aiEntry, failedEntry, responseMeta, publicPlan, isValidAiEntry,
  classifyGuidanceFailure, platformKeyFor,
} from '@/lib/guidance-cache';

// In-flight generations in this server instance, keyed by report|user|rec|persona.
const INFLIGHT = new Map();
// Cross-instance lease: generation timeout (18 s) plus margin.
const LEASE_MS = 30 * 1000;
const LEASE_POLL_MS = 1000;
import { authorizeReport } from '@/lib/report-access';
import { safeErrorSummary } from '@/lib/ai-log-safety';

// 'cms-admin' is the canonical value the frontend sends; 'cms' is a legacy alias
const VALID_PERSONAS = new Set(['owner', 'cms-admin', 'cms', 'developer']);

// POST /api/guide-plan
// Body: { recFingerprint, reportId, persona? }
//
// Returns a cached or freshly-generated guidance plan for the given
// recommendation × persona combination.
//
// Cache key: (fingerprint, userId, persona) × content-based planFingerprint.
// If AI generation fails, static evidence-based guidance is returned — the
// response is always meaningful, never empty.
export async function POST(request) {
  let userId = null;
  try { const { userId: uid } = await auth(); userId = uid || null; } catch {}
  if (!userId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  let body = {};
  try { body = await request.json(); } catch {}

  const { recFingerprint, reportId, focusIssue, userPlatform } = body;
  // userPlatform: { name, category } — user-confirmed override forwarded from the UI
  // when scan detection returned null. Validated below after report load.
  // focusIssue is optional: { message, fingerprintId, description?, detail? }
  // When present, guidance generation is grounded in the specific selected finding.
  // Normalise persona — 'cms' is a legacy alias for 'cms-admin'; default to 'owner'
  const rawPersona = body.persona;
  const persona = VALID_PERSONAS.has(rawPersona)
    ? (rawPersona === 'cms' ? 'cms-admin' : rawPersona)
    : 'owner';

  // ── Diagnostic: log incoming request (no sensitive data) ─────────────────────
  console.info('[guide-plan:diag] request | recFingerprint:', recFingerprint,
    '| reportId (slug):', reportId,
    '| persona:', persona,
    '| hasFocusIssue:', !!focusIssue,
    '| focusFingerprintId:', focusIssue?.fingerprintId || 'none');

  if (!recFingerprint || typeof recFingerprint !== 'string') {
    return NextResponse.json({ error: 'recFingerprint is required' }, { status: 400 });
  }
  if (!reportId || typeof reportId !== 'string') {
    return NextResponse.json({ error: 'reportId is required' }, { status: 400 });
  }

  // reportId from the client is the URL slug (UUID string). Resolve it to the
  // integer PK so getRecommendationsByReport — which queries report_id INTEGER —
  // does not throw "invalid input syntax for type integer" and silently return [].
  // This is the same pattern used in /api/ask/route.js.
  const access = await authorizeReport({ slug: reportId }, userId);
  if (!access.report) return NextResponse.json({ error: access.error }, { status: access.status });
  const report = access.report;

  // No initialization, recommendation reads, cache access, or AI before access.
  await ensureGuidanceColumns();

  // Load the recommendation row for this user + report. A DB failure is a 503, not
  // a misleading 404 "not found" (honest failure states, invariant 5).
  let recs;
  try {
    recs = await getRecommendationsByReport(report.id);
  } catch (e) {
    console.error(`[guide-plan] recommendations unavailable | rec: ${recFingerprint} | ${safeErrorSummary(e)}`);
    return NextResponse.json({ error: 'Guidance is temporarily unavailable. Please try again.',
      reasonCode: 'transient:db_unavailable', retryable: true }, { status: 503 });
  }
  recs = recs || [];
  const rec  = recs.find(r => r.fingerprint === recFingerprint);

  // ── Diagnostic: log rec lookup outcome ───────────────────────────────────────
  console.info('[guide-plan:diag] rec lookup | report.id (int):', report.id,
    '| recs loaded:', recs.length,
    '| rec_types:', recs.map(r => r.rec_type || 'group').join(','),
    '| found:', !!rec,
    '| stored_fingerprints:', recs.map(r => r.fingerprint).join(','));

  if (!rec) {
    console.error('[guide-plan] rec not found | fingerprint:', recFingerprint,
      '| reportId:', reportId, '| report.id:', report.id,
      '| recs loaded:', recs.length,
      '| fingerprints:', recs.map(r => r.fingerprint).join(','));
    return NextResponse.json(
      { error: 'Recommendation not found for this user and report' },
      { status: 404 }
    );
  }

  // ── Sanitise focusIssue (must happen before cache check so focusFingerprintId is available)
  // Only pass through safe string fields, never raw user input.
  const safeFocusIssue = focusIssue && typeof focusIssue === 'object' ? {
    message:       typeof focusIssue.message       === 'string' ? focusIssue.message.slice(0, 300)       : undefined,
    fingerprintId: typeof focusIssue.fingerprintId === 'string' ? focusIssue.fingerprintId.slice(0, 100)  : undefined,
    description:   typeof focusIssue.description   === 'string' ? focusIssue.description.slice(0, 500)   : undefined,
    detail:        typeof focusIssue.detail        === 'string' ? focusIssue.detail.slice(0, 500)        : undefined,
  } : null;

  // ── Cache check ─────────────────────────────────────────────────────────────
  // The stored guidance_plan is a map keyed by persona (or persona::focusFingerprintId
  // when a specific finding was selected, so different findings in the same
  // recommendation group get distinct focused plans).
  //   { owner: { ... }, 'developer::lh:unused-css-rules': { ... }, ... }
  const focusFingerprintId = safeFocusIssue?.fingerprintId || null;
  const personaKey = focusFingerprintId ? `${persona}::${focusFingerprintId}` : persona;

  // Pass report.id (integer PK) so the cache is isolated per-report.
  // Same fingerprint on two different sites never shares a cached plan.
  const currentFp   = derivePlanFingerprint(rec);
  const rawUrl   = report.url || '';
  const domain   = extractDomain(rawUrl);
  const siteUrl  = extractSiteUrl(rawUrl);
  const detectedPlatform = getDetectedPlatform(report.seoData);
  // Use detected platform first; fall back to user-confirmed override when scan returned null
  const platform = detectedPlatform || (userPlatform?.name ? userPlatform : null);
  const platformKey = platformKeyFor(detectedPlatform, userPlatform);
  const userRetry = body.retry === true;
  const cacheArgs = [recFingerprint, userId, report.id, personaKey];

  // ── Cache decision (lib/guidance-cache.js; KI-16, D9) ───────────────────────
  // Concurrent requests for the same plan share one generation: in-process via
  // INFLIGHT, across server instances via a short lease in the row (store).
  const flightKey = `${report.id}|${userId}|${recFingerprint}|${personaKey}`;
  // A failed cache read returns { dbError } — never treated as "nothing cached".
  const decide = async () => {
    let cached;
    try {
      cached = await getGuidancePlan(recFingerprint, userId, report.id);
    } catch (e) {
      console.error(`[guide-plan] cache read failed | rec: ${recFingerprint} | ${safeErrorSummary(e)}`);
      return { dbError: true };
    }
    const entry  = cached?.plan?.[personaKey] || null;
    const decision = decideCacheUse(entry, {
      currentFp, platformKey, userRetry, now: Date.now(),
      apiKeyPresent: !!process.env.ANTHROPIC_API_KEY,
    });
    return { entry, decision };
  };

  // Lease operations (lib/store.js). claim → 'claimed' | 'held' | 'no_row' | 'error'.
  // 'error' is a failed DB operation and is NEVER permission to generate.
  // Ownership is enforced in PostgreSQL by this per-request token: release and cache
  // writes only take effect while it still owns the lease, so a request whose lease
  // expired and was taken over cannot clear or overwrite the new holder's lease.
  const leaseToken = randomUUID();
  let leaseState = null;
  const claim = async () => {
    try {
      return await claimGuidanceGeneration(...cacheArgs, new Date(Date.now() + LEASE_MS).toISOString(), leaseToken);
    } catch (e) {
      console.error(`[guide-plan] lease claim failed | rec: ${recFingerprint} | ${safeErrorSummary(e)}`);
      return 'error';
    }
  };
  // Only a lease this request holds is released. A failed release is logged; the
  // lease then expires on its own after LEASE_MS.
  const release = async () => {
    if (leaseState !== 'claimed') return;
    try { await releaseGuidanceGeneration(...cacheArgs, leaseToken); leaseState = 'released'; }
    catch (e) { console.error(`[guide-plan] lease release failed (expires in ${LEASE_MS / 1000}s) | rec: ${recFingerprint} | ${safeErrorSummary(e)}`); }
  };

  let initial = await decide();
  if (initial.dbError) return NextResponse.json(degradedResponse('cache_unavailable'));
  let { entry, decision } = initial;
  console.info('[guide-plan:diag] cache', decision.action.toUpperCase(), '| why:', decision.why,
    '| rec:', recFingerprint, '| personaKey:', personaKey);
  if (decision.action === 'serve') {
    return NextResponse.json({ plan: publicPlan(entry), cached: true, persona, ...responseMeta(entry, decision) });
  }

  const generate = async () => {
    // Cross-instance lease. If another request holds it, wait for its result; never
    // generate on a failed lease operation or after the wait times out.
    leaseState = await claim();
    for (let waited = 0; leaseState === 'held' && waited < LEASE_MS; waited += LEASE_POLL_MS) {
      await new Promise(r => setTimeout(r, LEASE_POLL_MS));
      const d = await decide();
      if (d.dbError) return { degraded: 'cache_unavailable' };
      ({ entry, decision } = d);
      if (decision.action === 'serve') return { served: entry, decision };
      leaseState = await claim();
    }
    if (leaseState === 'error') return { degraded: 'cache_unavailable' };
    if (leaseState === 'held') return { degraded: 'generation_in_progress' };
    // 'claimed', or 'no_row' (no cache row for this user, e.g. a public-report viewer:
    // nothing to lease or cache; concurrent requests are coalesced in-process only).
    try {
      console.info('[guide-plan:diag] generating plan | rec:', recFingerprint,
        '| group_key:', rec.group_key || 'null', '| why:', decision.why, '| lease:', leaseState,
        '| platform:', platform?.name || 'unknown',
        '| platformSource:', detectedPlatform ? 'scan' : userPlatform?.name ? 'user' : 'none');
      const plan = await generateGuidancePlan(rec, domain, persona, platform, safeFocusIssue, siteUrl);
      return { plan, previous: entry };
    } catch (e) {
      await release();
      throw e;
    }
  };

  let outcome;
  if (INFLIGHT.has(flightKey)) {
    outcome = await INFLIGHT.get(flightKey);
    if (outcome.response) return NextResponse.json({ ...outcome.response, cached: outcome.response.cached ?? true });
  } else {
    const p = (async () => {
      const r = await generate();
      if (r.degraded) return { response: degradedResponse(r.degraded) };
      if (r.served) return { response: { plan: publicPlan(r.served), persona, ...responseMeta(r.served, r.decision) } };
      return { response: await persist(r.plan, r.previous) };
    })();
    INFLIGHT.set(flightKey, p);
    try { outcome = await p; } finally { INFLIGHT.delete(flightKey); }
  }
  return NextResponse.json({ ...outcome.response, cached: outcome.response.cached ?? false });

  // ── Fallback responses (no AI call, nothing cached) ──────────────────────────
  // Bare fallback: no static template covers this rec.
  function bareFallback(reason, failureClass, actions) {
    return {
      plan: null,
      fallback: true,
      actions: actions || rec.actions || [],
      supporting_findings: rec.supporting_findings || null,
      evidence: rec.evidence || null,
      what_we_found: rec.what_we_found || rec.explanation || null,
      reason,
      aiStatus: 'unavailable',
      reasonCode: `${failureClass}:${reason}`,
      retryable: true,
      persona,
    };
  }
  // The cache could not be read or leased ('cache_unavailable'), or another request
  // is still generating after the lease wait ('generation_in_progress'): serve the
  // evidence-based static plan, labelled as not personalised, and call no AI.
  function degradedResponse(reason) {
    console.warn(`[guide-plan] serving static guidance without AI | reason: ${reason} | rec: ${recFingerprint}`);
    const staticPlan = staticGuidancePlan(rec, persona, focusFingerprintId);
    if (!staticPlan) return { ...bareFallback(reason, 'transient'), cached: false };
    return {
      plan: { ...publicPlan(staticPlan), aiStatus: 'unavailable', reasonCode: `transient:${reason}` },
      persona, cached: false,
      aiStatus: 'unavailable', reasonCode: `transient:${reason}`, retryable: true,
    };
  }

  // ── Persist (atomic per persona; never replaces personalized guidance) ──────
  async function persist(plan, previous) {
    console.info('[guide-plan:diag] generation outcome | rec:', recFingerprint,
      '| planSource:', plan.planSource || (plan.fallback ? 'bare_fallback' : 'ai'),
      '| fallback:', plan.fallback === true,
      '| reason:', plan.reason || plan.aiFailure || 'none',
      '| stepCount:', plan.steps?.length ?? 'n/a');

    if (plan.fallback) {
      // No standard template for this rec: nothing usable to cache (KI-3). The
      // response carries the rec's own evidence and a fixed reason code.
      await release();
      console.error('[guide-plan] bare fallback (no static template) | reason:',
        plan.reason || 'unknown', '| rec:', recFingerprint, '| report:', reportId);
      return bareFallback(plan.reason || 'unknown', classifyGuidanceFailure(plan.reason), plan.actions);
    }

    const failed = plan.planSource === 'static';
    const newEntry = failed
      ? failedEntry({ staticPlan: publicPlan(plan), previous, reason: plan.aiFailure || 'no_api_key', platformKey, now: Date.now(), rand: Math.random() })
      : aiEntry(publicPlan(plan), { platformKey });

    let written = false;
    try {
      written = await setGuidancePlanEntry(...cacheArgs, newEntry, { planFingerprint: currentFp, protectAi: failed, leaseToken });
    } catch (e) {
      console.error(`[guide-plan] failed to cache plan | rec: ${recFingerprint} | ${safeErrorSummary(e)}`);
    }
    // A refused write (protected AI entry, or the lease was taken over) leaves the
    // lease in place; release it if still ours so waiters do not sit out the expiry.
    const heldLease = leaseState === 'claimed';
    if (!written) await release();
    if (failed && !written && heldLease) {
      // Refused: personalized guidance for this fingerprint was written meanwhile. Serve it.
      const fresh = (await getGuidancePlan(recFingerprint, userId, report.id).catch(() => null))?.plan?.[personaKey];
      if (isValidAiEntry(fresh) && fresh.planFingerprint === currentFp) {
        console.info('[guide-plan:diag] fallback not cached: personalized guidance exists | rec:', recFingerprint);
        return { plan: publicPlan(fresh), cached: true, persona, ...responseMeta(fresh) };
      }
    }
    console.info('[guide-plan:diag] response OK | rec:', recFingerprint, '| persona:', persona,
      '| aiStatus:', newEntry.aiStatus, '| cached:', written);
    return { plan: publicPlan(newEntry), persona, ...responseMeta(newEntry) };
  }
}

function extractDomain(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

/** Returns the canonical origin+path of the scanned URL, safe for display in guidance steps. */
function extractSiteUrl(url) {
  try {
    const u = new URL(url);
    // Return origin only (protocol + hostname, no auth) — path omitted unless non-trivial
    return u.origin;
  } catch {
    return '';
  }
}

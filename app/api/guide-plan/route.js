import { getDetectedPlatform } from '@/lib/platform';
import { NextResponse } from 'next/server';
import { auth }         from '@clerk/nextjs/server';
import {
  ensureGuidanceColumns,
  getGuidancePlan,
  setGuidancePlanEntry,
  claimGuidanceGeneration,
  releaseGuidanceGeneration,
  getRecommendationsByReport,
} from '@/lib/store';
import { generateGuidancePlan, derivePlanFingerprint } from '@/lib/guidance';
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

  // Load the recommendation row for this user + report
  const recs = await getRecommendationsByReport(report.id).catch(() => []);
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
  const decide = async () => {
    const cached = await getGuidancePlan(recFingerprint, userId, report.id);
    // null when this user has no row for the rec (e.g. a public-report viewer):
    // nothing is cached for them, so no lease is needed either.
    rowExists = cached !== null;
    const entry  = cached?.plan?.[personaKey] || null;
    const decision = decideCacheUse(entry, {
      currentFp, platformKey, userRetry, now: Date.now(),
      apiKeyPresent: !!process.env.ANTHROPIC_API_KEY,
    });
    return { entry, decision };
  };

  let rowExists = false;
  let { entry, decision } = await decide();
  console.info('[guide-plan:diag] cache', decision.action.toUpperCase(), '| why:', decision.why,
    '| rec:', recFingerprint, '| personaKey:', personaKey);
  if (decision.action === 'serve') {
    return NextResponse.json({ plan: publicPlan(entry), cached: true, persona, ...responseMeta(entry, decision) });
  }

  const generate = async () => {
    // Cross-instance lease. If another instance holds it, wait for its result.
    const leaseUntil = new Date(Date.now() + LEASE_MS).toISOString();
    let claimed = !rowExists || await claimGuidanceGeneration(...cacheArgs, leaseUntil).catch(() => true);
    for (let waited = 0; !claimed && waited < LEASE_MS; waited += LEASE_POLL_MS) {
      await new Promise(r => setTimeout(r, LEASE_POLL_MS));
      ({ entry, decision } = await decide());
      if (decision.action === 'serve') return { served: entry, decision };
      claimed = await claimGuidanceGeneration(...cacheArgs, new Date(Date.now() + LEASE_MS).toISOString()).catch(() => true);
    }
    try {
      console.info('[guide-plan:diag] generating plan | rec:', recFingerprint,
        '| group_key:', rec.group_key || 'null', '| why:', decision.why,
        '| platform:', platform?.name || 'unknown',
        '| platformSource:', detectedPlatform ? 'scan' : userPlatform?.name ? 'user' : 'none');
      const plan = await generateGuidancePlan(rec, domain, persona, platform, safeFocusIssue, siteUrl);
      return { plan, previous: entry };
    } catch (e) {
      await releaseGuidanceGeneration(...cacheArgs).catch(() => {});
      throw e;
    }
  };

  let outcome;
  if (INFLIGHT.has(flightKey)) {
    outcome = await INFLIGHT.get(flightKey);
    if (outcome.response) return NextResponse.json({ ...outcome.response, cached: true });
  } else {
    const p = (async () => {
      const r = await generate();
      if (r.served) return { response: { plan: publicPlan(r.served), persona, ...responseMeta(r.served, r.decision) } };
      return { response: await persist(r.plan, r.previous) };
    })();
    INFLIGHT.set(flightKey, p);
    try { outcome = await p; } finally { INFLIGHT.delete(flightKey); }
  }
  return NextResponse.json({ ...outcome.response, cached: outcome.response.cached ?? false });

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
      await releaseGuidanceGeneration(...cacheArgs).catch(() => {});
      console.error('[guide-plan] bare fallback (no static template) | reason:',
        plan.reason || 'unknown', '| rec:', recFingerprint, '| report:', reportId);
      return {
        plan: null,
        fallback: true,
        actions: plan.actions || rec.actions || [],
        supporting_findings: rec.supporting_findings || null,
        evidence: rec.evidence || null,
        what_we_found: rec.what_we_found || rec.explanation || null,
        reason: plan.reason || 'unknown',
        aiStatus: 'unavailable',
        reasonCode: `${classifyGuidanceFailure(plan.reason)}:${plan.reason || 'unknown'}`,
        retryable: true,
        persona,
      };
    }

    const failed = plan.planSource === 'static';
    const newEntry = failed
      ? failedEntry({ staticPlan: publicPlan(plan), previous, reason: plan.aiFailure || 'no_api_key', platformKey, now: Date.now(), rand: Math.random() })
      : aiEntry(publicPlan(plan), { platformKey });

    let written = false;
    try {
      written = await setGuidancePlanEntry(...cacheArgs, newEntry, { planFingerprint: currentFp, protectAi: failed });
    } catch (e) {
      console.error('[guide-plan] failed to cache plan | rec:', recFingerprint, '| error:', e.name);
      await releaseGuidanceGeneration(...cacheArgs).catch(() => {});
    }
    if (failed && !written) {
      // Refused: personalized guidance for this fingerprint was written meanwhile. Serve it.
      const fresh = (await getGuidancePlan(recFingerprint, userId, report.id))?.plan?.[personaKey];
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

import { getDetectedPlatform } from '@/lib/platform';
import { NextResponse } from 'next/server';
import { auth }         from '@clerk/nextjs/server';
import {
  ensureGuidanceColumns,
  getGuidancePlan,
  setGuidancePlan,
  getRecommendationsByReport,
} from '@/lib/store';
import { generateGuidancePlan, derivePlanFingerprint } from '@/lib/guidance';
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
  const cached      = await getGuidancePlan(recFingerprint, userId, report.id);
  const currentFp   = derivePlanFingerprint(rec);
  const cachedForPersona = cached?.plan?.[personaKey];

  if (cachedForPersona && cachedForPersona.planFingerprint === currentFp) {
    // Cache hit for this persona/focus combination — content has not changed
    console.info('[guide-plan:diag] cache HIT | rec:', recFingerprint, '| personaKey:', personaKey);
    return NextResponse.json({ plan: cachedForPersona, cached: true, persona });
  }

  console.info('[guide-plan:diag] cache MISS | rec:', recFingerprint, '| personaKey:', personaKey,
    '| currentFp:', currentFp, '| cachedFp:', cachedForPersona?.planFingerprint || 'none',
    '| rec.group_key:', rec.group_key || 'null', '| rec.rec_type:', rec.rec_type || 'group');

  // ── Generate ────────────────────────────────────────────────────────────────
  // rec.page_url / rec.url are not populated by getRecommendationsByReport.
  // The canonical site URL lives on the already-loaded report object.
  const rawUrl   = report.url || '';
  const domain   = extractDomain(rawUrl);
  const siteUrl  = extractSiteUrl(rawUrl);
  const detectedPlatform = getDetectedPlatform(report.seoData);
  // Use detected platform first; fall back to user-confirmed override when scan returned null
  const platform = detectedPlatform || (userPlatform?.name ? userPlatform : null);
  console.info('[guide-plan:diag] generating plan | rec:', recFingerprint,
    '| group_key:', rec.group_key || 'null',
    '| platform:', platform?.name || 'unknown',
    '| platformSource:', detectedPlatform ? 'scan' : userPlatform?.name ? 'user' : 'none');
  const plan     = await generateGuidancePlan(rec, domain, persona, platform, safeFocusIssue, siteUrl);

  // ── Diagnostic: log generation outcome ──────────────────────────────────────
  console.info('[guide-plan:diag] generation outcome | rec:', recFingerprint,
    '| planSource:', plan.planSource || (plan.fallback ? 'bare_fallback' : 'ai'),
    '| isStatic:', plan.isStatic === true,
    '| fallback:', plan.fallback === true,
    '| reason:', plan.reason || 'none',
    '| stepCount:', plan.steps?.length ?? 'n/a');

  // generateGuidancePlan never returns an empty plan — it always falls back to
  // static guidance. The only case where fallback: true remains is an unknown
  // group key with no static template (extremely rare).
  if (plan.fallback) {
    console.error('[guide-plan] bare fallback (no static template) | reason:',
      plan.reason || 'unknown', '| rec:', recFingerprint, '| report:', reportId);
    // Return honest unavailable state with the rec's own evidence so the UI can
    // display real finding context rather than "instructions are being generated".
    // supporting_findings holds the actual issue objects (message, displayValue,
    // affected items) that the FixCard can surface while offering a Retry action.
    return NextResponse.json({
      plan: null,
      fallback: true,
      actions: plan.actions || rec.actions || [],
      supporting_findings: rec.supporting_findings || null,
      evidence: rec.evidence || null,
      what_we_found: rec.what_we_found || rec.explanation || null,
      reason: plan.reason || 'unknown',
      persona,
    });
  }

  // ── Persist ─────────────────────────────────────────────────────────────────
  // Store all persona plans in a single JSONB map row.
  // Read → merge → write to avoid overwriting sibling personas.
  try {
    const existing     = cached?.plan || {};
    // Discard sibling plans if the content fingerprint changed (stale)
    const freshPersonas = {};
    for (const [p, pPlan] of Object.entries(existing)) {
      if (pPlan?.planFingerprint === currentFp) freshPersonas[p] = pPlan;
    }
    const updatedMap = { ...freshPersonas, [personaKey]: plan };
    await setGuidancePlan(recFingerprint, userId, report.id, updatedMap);
  } catch (e) {
    console.error(`[guide-plan] failed to cache plan: ${safeErrorSummary(e)}`);
    // Return the plan even if caching fails
  }

  console.info('[guide-plan:diag] response OK | rec:', recFingerprint, '| persona:', persona,
    '| planSource:', plan.planSource || 'ai', '| cached: false');
  return NextResponse.json({ plan, cached: false, persona });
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

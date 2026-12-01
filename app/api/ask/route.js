import { getDetectedPlatform, formatPlatformContext, normalizeSitePurpose } from '@/lib/platform';
import { canonicalFindingId } from '@/lib/finding-audits';
import { formatEvidenceItems } from '@/lib/scan-evidence';
import { NextResponse } from 'next/server';
import { auth } from '@clerk/nextjs/server';
import { getRecommendationsByReport, reserveAskSlot, releaseAskSlot } from '@/lib/store';
import { buildScoreLines } from '@/lib/scoring';
import { estimateCost } from '@/lib/ai-cost';
import { safeErrorType, safeErrorSummary } from '@/lib/ai-log-safety';
import { createAskReservation } from '@/lib/ask-allowance';
import { authorizeReport } from '@/lib/report-access';

// POST /api/ask
// Body: { question, reportId, messages?, findingFingerprintId?, recFingerprint?, activeStep?, elementContext? }
// Returns: { answer }
export async function POST(request) {
  // ── Correlation ID ────────────────────────────────────────────────────────
  // Every log line in this handler is tagged with reqId so a single failed
  // request can be traced end-to-end in production logs.
  // Search server logs for "[Ask API] [<reqId>]" to follow a request.
  const reqId = Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

  // Authentication required — unauthenticated callers cannot trigger AI calls.
  let userId = null;
  try { const { userId: uid } = await auth(); userId = uid || null; } catch {}
  if (!userId) {
    return NextResponse.json({ error: 'Authentication required' }, { status: 401 });
  }

  let body = {};
  try { body = await request.json(); } catch {}

  const {
    question,
    reportId,
    messages      = [],
    findingFingerprintId,
    recFingerprint,
    activeStep,
    elementContext,
    userPlatform,   // { name, category } — user-confirmed override when scan detected null
  } = body;

  if (typeof question !== 'string' || !question.trim()) {
    return NextResponse.json({ error: 'question required' }, { status: 400 });
  }

  // Resolve access before quota writes, evidence reads, or AI calls. Keep the
  // authorized row so later context assembly cannot bypass this decision.
  let report = null;
  if (reportId) {
    const access = await authorizeReport({ slug: reportId }, userId);
    if (!access.report) return NextResponse.json({ error: access.error }, { status: access.status });
    report = access.report;
  }

  // ── Validate findingFingerprintId BEFORE reserving a quota slot ──────────────
  // A rec fingerprint passed as findingFingerprintId (e.g. 'accessibility-barriers')
  // would otherwise consume a quota slot and return 422 with no AI call made.
  // We validate here, after auth but before quota, so only genuine finding lookups
  // are charged. 400 (not 422) is used for the rec-fingerprint misuse case because
  // the client sent a structurally wrong value, not a valid ID that is absent.
  if (findingFingerprintId && report) {
    const allIssuesEarly = report.issues || [];
    const foundEarly = allIssuesEarly.find(i => i.fingerprintId === findingFingerprintId)
      || allIssuesEarly.find(i => canonicalFindingId(i) === canonicalFindingId(findingFingerprintId));
    if (!foundEarly) {
      console.warn(
        `[Ask API] [${reqId}] findingFingerprintId_not_found ` +
        `findingFingerprintId=${findingFingerprintId} reportId=${reportId} — ` +
        `rejected before quota reservation`
      );
      return NextResponse.json(
        { error: 'The selected finding is unavailable in this report.', _debug: { reqId, stage: 'finding_validation' } },
        { status: 422 }
      );
    }
  }
  // ── End pre-quota finding validation ─────────────────────────────────────────

  // No key: nothing can be answered, so nothing is reserved (D8: honest 500, not a 200 answer).
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    console.error(`[Ask API] [${reqId}] ANTHROPIC_API_KEY not configured — aborting`);
    return NextResponse.json(
      { error: 'ai_unconfigured', message: "Ask Cernly isn't available right now.", retryable: false, _debug: { reqId, stage: 'no_api_key' } },
      { status: 500 },
    );
  }

  // ── Ask usage ceiling (all plans) ────────────────────────────────────────────
  // Atomic reservation before the model call (lib/store.js reserveAskSlot): one
  // INSERT … ON CONFLICT DO UPDATE … WHERE ask_count < limit, never above the limit.
  //
  // KI-18 / D6: when no usable answer is delivered, the reservation is released on
  // the month it was charged (lib/ask-allowance.js: at most one release per request).
  //
  // KI-31: if the quota store is unavailable the request proceeds unmetered (fail
  // open). Deliberate existing behaviour; not changed without owner approval.
  //
  // BYPASS_SCAN_LIMIT=true skips enforcement for dev/test; must never be set
  // in production.
  const bypassAskLimit = process.env.BYPASS_SCAN_LIMIT === 'true';
  let reservation = null;
  if (!bypassAskLimit) {
    try {
      reservation = await reserveAskSlot(userId);
    } catch (e) {
      // DB unavailable — fail open (don't block the user) but log loudly
      console.error(`[Ask API] [${reqId}] reserveAskSlot DB error — proceeding without quota check (KI-31): ${safeErrorSummary(e)}`);
      reservation = null;
    }
    if (reservation && !reservation.allowed) {
      console.warn(
        `[Ask API] [${reqId}] ask_limit_reached userId=${userId} ` +
        `count=${reservation.count} limit=${reservation.limit}`
      );
      return NextResponse.json(
        {
          error: 'ask_limit_reached',
          message: `You've reached the ${reservation.limit} Ask Cernly requests allowed this month.`,
          used: reservation.count,
          limit: reservation.limit,
        },
        { status: 429 }
      );
    }
    if (reservation) {
      console.log(`[Ask API] [${reqId}] ask_slot_reserved count=${reservation.count}/${reservation.limit}`);
    }
  }
  const allowance = createAskReservation({
    userId, reservation, releaseFn: releaseAskSlot,
    log: m => console.log(`[Ask API] [${reqId}] ${m}`),
  });
  // ── End Ask usage ceiling ────────────────────────────────────────────────────

  // Every path below that does not deliver an answer releases the reservation.
  // `failure()` releases first so the response can say whether it counted; the
  // finally block is the safety net for thrown errors (a second release is a no-op).
  const failure = async (status, error, baseMessage, { retryable, debug }) => {
    const released = await allowance.release(debug?.stage || error);
    const message = baseMessage + (released ? " This request didn't count toward your monthly allowance." : '');
    return NextResponse.json(
      { error, message, retryable, allowanceReleased: allowance.charged ? released : null, _debug: debug },
      { status },
    );
  };

  try {
  console.log(
    `[Ask API] [${reqId}] request ` +
    `reportId=${reportId || 'none'} ` +
    `findingFingerprintId=${findingFingerprintId || 'none'} ` +
    `recFingerprint=${recFingerprint || 'none'} ` +
    `questionLen=${question.trim().length}`
  );

  // ── Build report context ──────────────────────────────────────────────────
  let reportContext = '';
  let detectedPlatform = null; // hoisted so system prompt can reference it
  let effectiveRecFingerprint = recFingerprint || null; // may be overridden below
  let contextStage = 'init';

  if (reportId) {
    try {
      // Access was checked before reserving quota; never reload an unchecked row.
      if (report) {
        // CRITICAL: getReport() only returns the reports row (no recommendations).
        // Fetch recommendations separately so focusRecBlock / recsBlock work.
        contextStage = 'getRecommendationsByReport';
        try {
          const recs = await getRecommendationsByReport(report.id);
          report.recommendations = recs || [];
          console.log(`[Ask API] [${reqId}] fetched ${report.recommendations.length} recommendations`);
        } catch (recErr) {
          console.error(`[Ask API] [${reqId}] getRecommendationsByReport failed: ${safeErrorSummary(recErr)}`);
          report.recommendations = [];
        }

        contextStage = 'buildContext';
        const domain = (() => { try { return new URL(report.url).hostname; } catch { return report.url; } })();
        const scoreLines = buildScoreLines(report.scores || {}, report.auditStatuses || {});
        const allIssues  = report.issues || [];

        // Surface the specific finding the chip was clicked on.
        // findingFingerprintId was already validated pre-quota; focusIssue will be
        // non-null whenever findingFingerprintId is set (validation would have returned
        // 422 otherwise). No second guard needed here.
        const focusIssue = findingFingerprintId
          ? allIssues.find(i => i.fingerprintId === findingFingerprintId) || allIssues.find(i => canonicalFindingId(i) === canonicalFindingId(findingFingerprintId))
          : null;

        // Auto-resolve recFingerprint from findingFingerprintId when the client
        // didn't (or couldn't) send one — e.g. matchedRec was null client-side.
        if (!effectiveRecFingerprint && findingFingerprintId) {
          const autoRec = (report.recommendations || []).find(r =>
            Array.isArray(r.finding_fingerprints) &&
            r.finding_fingerprints.includes(findingFingerprintId)
          );
          if (autoRec?.fingerprint) {
            effectiveRecFingerprint = autoRec.fingerprint;
            console.log(`[Ask API] [${reqId}] auto-resolved recFingerprint=${effectiveRecFingerprint} from findingFingerprintId`);
          }
        }

        console.log(
          `[Ask API] [${reqId}] context built ` +
          `issues=${allIssues.length} ` +
          `recs=${report.recommendations.length} ` +
          `effectiveRecFingerprint=${effectiveRecFingerprint || 'none'} ` +
          `assessmentStatus=${report.assessmentStatus || 'none'}`
        );

        const issueLines = allIssues
          .filter(i => i.severity === 'critical' || i.severity === 'warning')
          .slice(0, 10)
          .map(i => {
            const id = i.fingerprintId ? ` [id:${i.fingerprintId}]` : '';
            const dv = i.displayValue ? ` (${i.displayValue})` : '';
            return `[${i.severity.toUpperCase()}]${id} ${i.area}: ${i.message}${dv}${i.description ? ' — ' + i.description.slice(0, 80) : ''}`;
          })
          .join('\n');

        const focusBlock = focusIssue
          ? `\nFOCUS FINDING [${focusIssue.fingerprintId}]:
Area: ${focusIssue.area}
Message: ${focusIssue.message}
${focusIssue.description ? 'Description: ' + focusIssue.description : ''}
${focusIssue.fix ? 'Recommended fix: ' + focusIssue.fix : ''}
${focusIssue.displayValue ? 'Measured: ' + focusIssue.displayValue : ''}
${formatEvidenceItems(focusIssue.items)}
${focusIssue.evidenceLimitations || ''}
`
          : '';

        // Assessment context
        let assessmentBlock = '';
        if (report.assessmentStatus === 'completed' && report.assessment) {
          const a = report.assessment;
          const strengths = (a.strengths || []).slice(0, 3).map(s => `  - ${s.finding}${s.impact ? ` (${s.impact})` : ''}`).join('\n');
          const concerns  = (a.concerns  || []).slice(0, 3).map(c => `  - ${c.finding}${c.impact ? ` (${c.impact})` : ''}`).join('\n');
          const nextSteps = (a.next_steps || []).slice(0, 3).join('; ');
          const auditRan  = (a.coverage?.audits_ran    || []).join(', ') || 'unknown';
          const auditFail = (a.coverage?.audits_failed || []).join(', ');
          assessmentBlock = `
WEBSITE ASSESSMENT:
Headline: ${a.headline}
Summary: ${a.summary}
${a.top_opportunity ? `Top Opportunity: ${a.top_opportunity.title} — ${a.top_opportunity.rationale}` : 'Top Opportunity: none identified'}
What's working:
${strengths || '  (none noted)'}
What's holding it back:
${concerns || '  (none noted)'}
Recommended next steps: ${nextSteps || 'none'}
Confidence: ${a.confidence?.level || 'unknown'} — ${a.confidence?.explanation || ''}
Audit coverage: ran [${auditRan}]${auditFail ? `, failed [${auditFail}]` : ''}
${a.coverage?.limitations && !a.coverage.limitations.match(/^no significant/i) ? `Limitations: ${a.coverage.limitations}` : ''}`;
        }

        // Top recommendations
        let recsBlock = '';
        const topRecs = (report.recommendations || []).slice(0, 6);
        if (topRecs.length > 0) {
          const recLines = topRecs.map((r, i) => {
            const why = r.why_it_matters || r.what_we_found || r.explanation || '';
            return `  ${i + 1}. [${r.priority || 'medium'}/${r.category || 'general'}] ${r.title}${why ? ': ' + why.slice(0, 120) : ''}`;
          }).join('\n');
          recsBlock = `\nKEY RECOMMENDATIONS (${topRecs.length} of ${(report.recommendations || []).length} total):\n${recLines}`;
        }

        // Focused recommendation block — full evidence for the clicked chip
        let focusRecBlock = '';
        if (effectiveRecFingerprint) {
          const focusRec = (report.recommendations || []).find(r => r.fingerprint === effectiveRecFingerprint);
          if (focusRec) {
            const findingLines = (focusRec.supporting_findings || []).slice(0, 8).map(f => {
              const dv   = f.displayValue ? ` (${f.displayValue})` : '';
              const desc = f.description ? ' — ' + f.description.slice(0, 80) : '';
              const itemNote = formatEvidenceItems(f.items, { limit: 5, maxChars: 1800 });
              return `  - [${(f.severity || 'issue').toUpperCase()}] ${f.message}${dv}${desc}${itemNote ? '\n' + itemNote : ''}${f.evidenceLimitations ? '\n' + f.evidenceLimitations : ''}`;
            }).join('\n');

            const evidenceParts = focusRec.evidence
              ? Object.entries(focusRec.evidence).filter(([k]) => k !== 'items').map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : v}`).join(', ')
              : null;

            const actionLines = (focusRec.actions || []).slice(0, 3)
              .map(a => `  → ${a.title}: ${a.detail}`)
              .join('\n');

            focusRecBlock = `
RECOMMENDATION IN FOCUS: ${focusRec.title} [${focusRec.priority || 'medium'} priority]
${focusRec.what_we_found || focusRec.explanation ? `What we found: ${focusRec.what_we_found || focusRec.explanation}` : ''}
${focusRec.why_it_matters ? `Why it matters: ${focusRec.why_it_matters}` : ''}
${evidenceParts ? `Measured: ${evidenceParts}` : ''}
${focusRec.verification_approach ? `How to verify: ${focusRec.verification_approach}` : ''}
Supporting findings:
${findingLines || '  (see issues above)'}
${actionLines ? `Recommended actions:\n${actionLines}` : ''}
`;
          } else {
            return NextResponse.json({ error: 'The selected recommendation evidence is unavailable. Please try again.' }, { status: 503 });
          }
        }

        // Active guided fix step context
        let stepBlock = '';
        if (recFingerprint && activeStep) {
          const activeRec = (report.recommendations || []).find(r => r.fingerprint === recFingerprint);
          stepBlock = `
ACTIVE GUIDED FIX:
Recommendation: ${activeRec?.title || recFingerprint}
Current step: "${activeStep.title}"
Step guidance: ${activeStep.owner?.action || activeStep.developer?.action || ''}
${activeStep.developer?.tooling ? `Tooling: ${activeStep.developer.tooling}` : ''}
${activeStep.developer?.notes ? `Notes: ${activeStep.developer.notes}` : ''}
`;
        }

        // Element-specific context
        let elementBlock = '';
        if (elementContext && typeof elementContext === 'object') {
          const el = elementContext;
          const elLines = [
            el.label    ? `  Filename/label: ${el.label}` : '',
            el.url      ? `  URL: ${el.url}` : '',
            el.selector ? `  Selector: ${el.selector}` : '',
            el.snippet  ? `  HTML: ${el.snippet.slice(0, 300)}` : '',
            el.wastedMs != null ? `  Wasted: ${el.wastedMs}ms` : '',
          ].filter(Boolean).join('\n');
          if (elLines) {
            elementBlock = `\nFOCUS ELEMENT (the user is asking about this specific item):\n${elLines}\n${formatEvidenceItems([el])}\n`;
          }
        }

        // Include detected platform/CMS type when available; fall back to user override
        detectedPlatform = getDetectedPlatform(report.seoData);
        const purpose = normalizeSitePurpose(report.siteType);
        const siteTypeLine = purpose ? `Site purpose category (AI estimate): ${purpose}` : '';

        reportContext = `
SITE CONTEXT:
Domain: ${domain}
${siteTypeLine ? siteTypeLine + '\n' : ''}Scores: ${scoreLines}
Key issues:
${issueLines || 'None found'}
${focusBlock}${elementBlock}${focusRecBlock}${stepBlock}${assessmentBlock}${recsBlock}${!assessmentBlock && report.aiSummary ? `\nAI Summary: ${report.aiSummary}` : ''}
`;
      }
    } catch (contextErr) {
      // Surface DB and context-build failures — previously these were swallowed silently.
      console.error(`[Ask API] [${reqId}] Context build failed at stage=${contextStage}: ${safeErrorSummary(contextErr)}`);
      return NextResponse.json({ error: 'Report context is unavailable. Please try again.' }, { status: 503 });
    }
  }

  const hasFocusContext = !!(effectiveRecFingerprint || findingFingerprintId || elementContext);
  let systemPrompt = `You are Cernly AI, a helpful web performance and SEO assistant embedded in a website audit report. You have access to this site's structured assessment, recommendations, and audit data.

Be concise, practical, and friendly. Use plain English. When explaining a fix, give specific actionable steps — not generic advice. Keep answers under 250 words unless the question needs more detail. Refer to the site's actual findings and priorities rather than giving generic advice.

SCAN DATA AVAILABLE: The user is already viewing results from a Lighthouse-backed performance scan. Use the scan data provided in this context — scores, findings, and evidence — to answer performance and SEO questions. Do not redirect users to run PageSpeed Insights, Lighthouse, or other external diagnostic tools to get information this scan already contains. When a user asks how to verify a fix, tell them to run a rescan in Cernly rather than directing them to an external tool. Exception: if a question requires investigation detail that the scan genuinely cannot provide (for example, specific server configuration, network routing, or JavaScript runtime behavior), you may recommend Chrome DevTools or another tool — but explain what specific information is missing from the scan and why the additional investigation is needed.

IMPORTANT: Never describe, infer, or speculate about the site's purpose, content, the owner's profession, expertise, services, writing style, or business details unless those details appear explicitly in the scan data provided. The scan captures technical metrics only — page structure, load times, code patterns — not the site's written content or what the site is about. If a question requires knowing what the site does and that information is absent from the scan data, say so and answer based only on what was measured.

${formatPlatformContext(detectedPlatform, !detectedPlatform && userPlatform?.name ? userPlatform : null)} Distinguish confirmed scan findings from steps that require manual investigation.${hasFocusContext ? `

When RECOMMENDATION IN FOCUS, FOCUS FINDING, or FOCUS ELEMENT is present in the context, answer specifically about that finding or recommendation. Stay grounded in its supporting evidence and do not drift to other recommendations.` : ` When the assessment identifies a top opportunity, treat it as the established priority unless the user asks about something else specifically.`}${reportContext ? `\n${reportContext}` : ''}`;

  // Guard against very large system prompts — Haiku handles them but long prompts
  // can cause empty responses near the context limit.
  const SYSTEM_PROMPT_CHAR_LIMIT = 12000;
  const originalPromptLength = systemPrompt.length;
  if (originalPromptLength > SYSTEM_PROMPT_CHAR_LIMIT) {
    systemPrompt = systemPrompt.slice(0, SYSTEM_PROMPT_CHAR_LIMIT) + '\n[context trimmed for length]';
    console.warn(`[Ask API] [${reqId}] System prompt trimmed from ${originalPromptLength} → ${systemPrompt.length} chars`);
  } else {
    console.log(`[Ask API] [${reqId}] System prompt ${originalPromptLength} chars (within limit)`);
  }

  // Convert prior messages to Anthropic format
  // Turns the client marked as failed (D8) are display-only, never model context.
  const priorMessages = (Array.isArray(messages) ? messages : [])
    .filter(m => m && !m.failed && typeof m.content === 'string')
    .slice(-6).map(m => ({
    role: m.role === 'assistant' ? 'assistant' : 'user',
    content: m.content,
  }));

  // ── Model preference order ─────────────────────────────────────────────────
  // Try the newest Haiku first; fall back to confirmed-valid older model IDs.
  // Each model is tried in turn unless the error is non-retriable (auth/key error).
  //
  // Retryable across models: 400 (model not found), 404, 429 (rate limit),
  //   503 (Service Unavailable), 529 (Anthropic overloaded)
  // Non-retriable (same API key will fail on any model): 401 (invalid key),
  //   403 (permissions), other unexpected 4xx
  const MODEL_PREFERENCE = [
    'claude-haiku-5-5',  // Primary — confirmed accessible (GET /v1/models + messages test 2026-10-26)
    'claude-sonnet-5-5', // Fallback — confirmed accessible (GET /v1/models + messages test 2026-10-26)
    // claude-3-5-sonnet-20241022 removed: not listed on this account, always 404
  ];

  // Statuses that are transient — worth trying the next model in the list.
  // 400/404 mean model unavailable for this key; 429/503/529 are server-side load issues.
  const RETRIABLE_STATUSES = new Set([400, 404, 429, 503, 529]);

  async function tryModel(model) {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model,
        max_tokens: 1500,
        system: systemPrompt,
        messages: [
          ...priorMessages,
          { role: 'user', content: question },
        ],
      }),
      signal: AbortSignal.timeout(25000),
    });
    return res;
  }

  try {
    // Last failure as a fixed code (never provider text or model output; KI-17/KI-24).
    let lastFailure = null;   // 'empty_content' | 'status_<n>' | 'timeout' | 'network_error'
    let lastErrorType = null; // provider error.type identifier, when one was returned
    let lastStatus = null;

    for (const model of MODEL_PREFERENCE) {
      try {
        console.log(`[Ask API] [${reqId}] trying model=${model}`);
        const res = await tryModel(model);
        lastStatus = res.status;

        if (res.ok) {
          const data = await res.json();
          // Newer 5-series models may emit a thinking block before the text block.
          // Find the first block with type="text" rather than blindly taking [0].
          const text = (data.content || []).find(b => b.type === 'text')?.text?.trim();
          if (text) {
            // ── Token instrumentation ─────────────────────────────────────────
            // Cost estimate uses the rate for the actual model that responded.
            // Rates are approximate and for monitoring only — not billing records.
            const inTok  = data.usage?.input_tokens  ?? null;
            const outTok = data.usage?.output_tokens ?? null;
            const costInfo = estimateCost(model, inTok, outTok);
            if (costInfo?.rateSource === 'unknown') {
              console.warn(`[Ask API] [${reqId}] unknown model in rate table: ${costInfo.model} — tokens logged, cost omitted`);
            }
            const estCostUsd = costInfo?.est_cost_usd_estimate ?? null;
            console.log(
              `[Ask API] [${reqId}] ai_success model=${model} ` +
              `answerLen=${text.length} ` +
              `input_tokens=${inTok ?? 'unknown'} ` +
              `output_tokens=${outTok ?? 'unknown'}` +
              (estCostUsd != null ? ` est_cost_usd_estimate=${estCostUsd}` : '') +
              (allowance.charged ? ' quota_slot=consumed' : ' quota_slot=unmetered')
            );
            // The answer is delivered: the reserved slot is used.
            allowance.consume();
            return NextResponse.json({ answer: text });
          }
          // 200 OK but empty content — log metadata only (never the response body).
          const stopReason = data.stop_reason || 'unknown';
          console.error(
            `[Ask API] [${reqId}] empty content from model=${model} ` +
            `stop_reason=${stopReason} ` +
            `block_types=${(data.content || []).map(b => b?.type).join(',') || 'none'} ` +
            `output_tokens=${data.usage?.output_tokens ?? 'unknown'}`
          );
          lastFailure = 'empty_content';
          continue; // try next model
        }

        // Non-200 — only the provider's error type identifier is kept (KI-24).
        const errBody = await res.json().catch(() => ({}));
        const errType = safeErrorType(errBody?.error?.type || errBody?.type);

        console.error(
          `[Ask API] [${reqId}] model=${model} status=${res.status} ` +
          `errorType=${errType}`
        );
        lastFailure = `status_${res.status}`;
        lastErrorType = errType;

        if (RETRIABLE_STATUSES.has(res.status)) {
          // Model unavailable, rate-limited, or server-side overload — try next
          continue;
        }

        // 401 (invalid key), 403 (permissions), or unexpected 4xx — the same key
        // will fail on every model, so stop the loop immediately.
        console.error(
          `[Ask API] [${reqId}] non-retriable error status=${res.status} on model=${model} — aborting loop`
        );
        // The service rejected our request (key/permissions/request): not temporary.
        return await failure(500, 'ai_request_rejected', "Ask Cernly couldn't answer this request.", {
          retryable: false,
          debug: { reqId, stage: 'anthropic_error', status: res.status, errorType: errType },
        });

      } catch (modelErr) {
        lastFailure = modelErr.name === 'TimeoutError' ? 'timeout' : 'network_error';
        if (modelErr.name === 'TimeoutError') {
          console.error(`[Ask API] [${reqId}] timeout on model=${model} after 25s`);
          // Timeout is model-specific; try remaining models before giving up
          continue;
        }
        console.error(`[Ask API] [${reqId}] fetch error on model=${model}: ${safeErrorSummary(modelErr)}`);
        // Network-level error — try next model
      }
    }

    // All models exhausted
    console.error(
      `[Ask API] [${reqId}] all models failed ` +
      `lastFailure=${lastFailure} ` +
      `lastStatus=${lastStatus}`
    );
    // Temporary AI service failure (D8): 503, never a 200 presented as an answer.
    return await failure(503, 'ai_unavailable', 'Ask Cernly is temporarily unavailable. Please try again in a moment.', {
      retryable: true,
      debug: { reqId, stage: 'all_models_failed', lastFailure, lastStatus, ...(lastErrorType ? { errorType: lastErrorType } : {}) },
    });

  } catch (e) {
    // Class name and system code only (CLAUDE.md §9): an exception message here can quote
    // model output (JSON.parse), DB values or request content, so it never reaches the log.
    console.error(`[Ask API] [${reqId}] unexpected outer error: ${safeErrorSummary(e)}`);
    return await failure(500, 'ask_failed', 'Something went wrong while answering. Please try again.', {
      retryable: true,
      debug: { reqId, stage: 'unexpected_error' },
    });
  }
  } finally {
    // Safety net: anything that left without delivering an answer (including a
    // thrown error while building the prompt) releases the slot. No-op otherwise.
    if (allowance.state === 'held') await allowance.release('no_answer_delivered');
  }
}

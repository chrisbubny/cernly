import { formatPlatformContext, normalizeObservedPlatform } from '@/lib/platform';
import { formatEvidenceItems } from '@/lib/scan-evidence';
import { canonicalFindingId } from '@/lib/finding-audits';
/**
 * lib/guidance.js
 *
 * Generates structured, role-stratified guidance plans for recommendation groups.
 * PoC scope: image-optimization only. The infrastructure is group-agnostic;
 * prompt tuning is the only per-group work needed to extend.
 *
 * Design principles (from approved PoC requirements):
 * - Evidence-grounded: measured values (specific KiB savings, image URLs) flow
 *   through to the prompt verbatim. No invented metrics.
 * - Confidence reflects measurement reliability, not finding severity.
 * - Plan is cached per recommendation row (not per user/session).
 * - Fallback is honest: returns actions[] from enrichment when generation fails.
 * - Content-based planFingerprint: derived from evidence + actions, not updated_at.
 */

import crypto from 'crypto';
import { getStaticGuidance } from './static-guidance.js';
import { estimateCost } from '@/lib/ai-cost';
import { safeErrorType, safeErrorSummary } from '@/lib/ai-log-safety';
import { RECOMMENDATION_GROUPS } from '@/lib/recommendations.js';

// Build a reverse map: finding fingerprint prefix → group key.
// Used by buildStaticPlan to resolve finding-level recs to their parent group.
const FINDING_TO_GROUP = (() => {
  const map = new Map();
  for (const [groupKey, group] of Object.entries(RECOMMENDATION_GROUPS)) {
    for (const prefix of (group.findingPrefixes || [])) {
      map.set(prefix, groupKey);
    }
  }
  return map;
})();

const ANTHROPIC_API_URL = 'https://api.anthropic.com/v1/messages';
const GUIDANCE_MODEL     = 'claude-haiku-5-5';
const GUIDANCE_MAX_TOKENS = 4096;
const GUIDANCE_TIMEOUT_MS = 18000;

// ---------------------------------------------------------------------------
// Fingerprinting
// ---------------------------------------------------------------------------

/**
 * Content-based plan fingerprint.
 * Derived from the recommendation's fingerprint, evidence, and action titles.
 * Changes when scan data changes — stable across re-enrichments with identical data.
 */
export function derivePlanFingerprint(rec) {
  const input = [
    'phase2-evidence-platform-v1', // Invalidate plans generated with unsupported platform assumptions.
    rec.fingerprint || '',
    JSON.stringify(rec.evidence || {}),
    (rec.actions || []).map(a => a.title || '').join('|'),
  ].join('::');
  return crypto.createHash('sha256').update(input).digest('hex').slice(0, 8);
}

/**
 * Stable step ID: 8-char hash of (groupKey + step title, lowercased + trimmed).
 * Survives re-enrichments as long as the step title stays the same.
 */
export function deriveStepId(groupKey, stepTitle) {
  const input = `${groupKey}::${stepTitle.trim().toLowerCase()}`;
  return 'step-' + crypto.createHash('sha256').update(input).digest('hex').slice(0, 8);
}

// ---------------------------------------------------------------------------
// Evidence formatting — group-agnostic
// ---------------------------------------------------------------------------

/**
 * Human-readable labels for known evidence fields.
 * Any field NOT in this map is formatted as a title-cased key.
 */
const EVIDENCE_LABELS = {
  // image-optimization
  imageCount:       'Images with optimization potential',
  totalSavingsKib:  'Total potential savings (KiB)',
  lcpImageUrl:      'LCP image URL',
  lcpSavingsKib:    'LCP image savings (KiB)',
  imageUrls:        'Affected image URLs',
  modernFormats:    'Modern format opportunities',
  confidence:       'Measurement confidence',
  // performance metrics
  lcp:              'Largest Contentful Paint (LCP)',
  fcp:              'First Contentful Paint (FCP)',
  tbt:              'Total Blocking Time (TBT)',
  cls:              'Cumulative Layout Shift (CLS)',
  ttfb:             'Time to First Byte (TTFB)',
  si:               'Speed Index',
  // SEO
  titleLength:      'Title tag length (chars)',
  descLength:       'Meta description length (chars)',
  h1Count:          'H1 tag count',
  hasCanonical:     'Canonical tag present',
  schemaCount:      'Structured data schemas',
  hasViewport:      'Viewport meta present',
  // security
  isHttps:          'HTTPS enabled',
  hasHsts:          'HSTS header',
  hasCsp:           'Content-Security-Policy header',
  hasXfo:           'X-Frame-Options header',
  httpRedirects:    'HTTP→HTTPS redirects',
  // accessibility
  imgsNoAlt:        'Images missing alt text',
  emptyButtons:     'Buttons with no label',
  genericLinks:     'Generic link text ("click here")',
  hasLang:          'Language attribute set',
  hasSkipNav:       'Skip navigation link present',
};

/**
 * Format rec.evidence into a plain-language prompt block.
 * Works for any recommendation group — formats whatever fields are present.
 * No invented placeholders.
 */
function formatEvidenceBlock(evidence) {
  if (!evidence || Object.keys(evidence).length === 0) {
    return '  No measured evidence available.';
  }

  const lines = [];

  for (const [key, value] of Object.entries(evidence)) {
    if (value == null) continue;

    const label = EVIDENCE_LABELS[key] || key.replace(/([A-Z])/g, ' $1').replace(/^./, s => s.toUpperCase());

    // Arrays (imageUrls, modernFormats, items, etc.)
    if (Array.isArray(value)) {
      if (value.length === 0) continue;
      if (value.some(v => v && typeof v === 'object')) {
        lines.push(`  ${label}:\n${formatEvidenceItems(value)}`);
        continue;
      }
      lines.push(`  ${label}:`);
      value.slice(0, 5).forEach(v => {
        if (v !== null && typeof v === 'object') {
          // Lighthouse item objects: { url, wastedBytes, totalBytes, label, ... }
          const url   = v.url   || v.source || null;
          const bytes = v.wastedBytes ?? v.totalBytes ?? null;
          const lbl   = v.label || v.text || null;
          const parts = [];
          if (url)   parts.push(url.length > 80 ? url.slice(0, 77) + '...' : url);
          if (bytes != null) parts.push(`${Math.round(bytes / 1024)} KiB`);
          if (lbl)   parts.push(`(${lbl})`);
          lines.push(`    - ${parts.length ? parts.join(' ') : JSON.stringify(v)}`);
        } else {
          lines.push(`    - ${v}`);
        }
      });
      if (value.length > 5) lines.push(`    (and ${value.length - 5} more)`);
      continue;
    }

    // Confidence string
    if (key === 'confidence') {
      lines.push(`  ${label}: ${value} — ${confidenceNote(value)}`);
      continue;
    }

    // Booleans
    if (typeof value === 'boolean') {
      lines.push(`  ${label}: ${value ? 'Yes' : 'No'}`);
      continue;
    }

    // Numbers with units
    if (key.endsWith('Kib') || key.endsWith('KiB')) {
      lines.push(`  ${label}: ${value} KiB`);
      continue;
    }
    if (key === 'lcp' || key === 'fcp' || key === 'ttfb' || key === 'tbt' || key === 'si') {
      lines.push(`  ${label}: ${value}${typeof value === 'number' ? ' ms' : ''}`);
      continue;
    }

    lines.push(`  ${label}: ${value}`);
  }

  return lines.length > 0 ? lines.join('\n') : '  No measured evidence available.';
}

function confidenceNote(confidence) {
  if (confidence === 'high')   return 'byte-exact savings measured per image from completed audit';
  if (confidence === 'medium') return 'savings estimated; audit completed but per-image data partial';
  return 'audit incomplete or evidence inferred from secondary signals only';
}

function formatActionsBlock(actions) {
  if (!actions || actions.length === 0) return '  No actions identified.';
  return actions.map((a, i) => `  ${i + 1}. ${a.title}${(a.detail || a.description) ? ': ' + (a.detail || a.description) : ''}`).join('\n');
}

// ---------------------------------------------------------------------------
// Generation prompt
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Persona descriptions (used in the AI prompt)
// ---------------------------------------------------------------------------

const PERSONA_DESCRIPTIONS = {
  owner:      'a non-technical website owner who will delegate implementation to a developer or hosting provider',
  'cms-admin': 'a CMS administrator who manages the site through a CMS dashboard but does not write code',
  cms:        'a CMS administrator who manages the site through a CMS dashboard but does not write code',
  developer:  'a developer who will implement the fix directly in code or server configuration',
};

const PERSONA_EMPHASIS = {
  owner:      'Focus on delegation language: tell them what to ask their developer or hosting provider to do. Include specific questions they can paste. Omit code snippets.',
  'cms-admin': 'Focus on CMS-level settings, plugins, and dashboard actions. Mention code only when no CMS-level option exists. For hosting-level concerns (security headers, HTTPS, server TTFB), mention whether a CMS plugin option exists first — if one does, describe it before mentioning the hosting provider path. If no CMS plugin can address the issue, direct to their hosting provider.',
  cms:        'Focus on CMS-level settings, plugins, and dashboard actions. Mention code only when no CMS-level option exists.',
  developer:  'Provide technical implementation steps: exact code, commands, server config directives, and tooling. Be precise and assume familiarity with the platform.',
};

// Platform-specific additions used only with observed generator evidence.
// Never keyed by AI-generated site-purpose categories.
const PLATFORM_ADMIN_HINTS = {
  wordpress: `WordPress admin guidance:
Use dashboard-native settings where they exist. Header controls vary by plugin, host and CDN: confirm the actual installed plugin's documented capabilities rather than assuming it can set a particular header. If no supported dashboard control exists, direct the user to the responsible host/CDN. Enable HSTS only after confirming HTTPS and the intended subdomain policy. Never blindly remove/defer shared scripts such as jQuery; check theme/plugin dependencies first.`,
  shopify: `Shopify admin guidance:
Focus on the measured page's theme/content settings. If the page is hosted by Shopify, server configuration is normally managed by the platform; confirm hosting before treating a server setting as unavailable to the owner. Do not assume a particular app or theme is installed.`,
  wix: `Wix admin guidance:
Focus on documented dashboard controls. For Wix-hosted pages, server configuration is managed by the platform; confirm hosting before directing server-level concerns to Wix support. Do not assume an app is installed.`,

};

/**
 * @param {object} rec
 * @param {string} domain
 * @param {string} persona
 * @param {object|null} platform - observed generator evidence, never a site-purpose category
 * @param {object|null} focusIssue — the specific issue the user selected (optional).
 *   When present, the prompt is grounded in that specific finding rather than the
 *   parent recommendation group. Shape: { message, fingerprintId, description?, detail? }
 */
function buildPrompt(rec, domain, persona, platform, focusIssue = null) {
  const evidenceBlock = formatEvidenceBlock(rec.evidence);
  const actionsBlock  = formatActionsBlock(rec.actions);
  const focusId = canonicalFindingId(focusIssue);
  const measuredFindings = (rec.supporting_findings || []).filter(f => !focusId || canonicalFindingId(f) === focusId);
  const resourcesBlock = measuredFindings.slice(0, 6).map(f => [
    f.message || f.fingerprintId, formatEvidenceItems(f.items), f.evidenceLimitations,
  ].filter(Boolean).join('\n')).join('\n');

  const personaId   = persona || 'owner';
  const personaDesc = PERSONA_DESCRIPTIONS[personaId] || PERSONA_DESCRIPTIONS.owner;
  const personaEmph = PERSONA_EMPHASIS[personaId]     || PERSONA_EMPHASIS.owner;

  // Inject platform-specific hints when siteType is known and a hint exists.
  // platform may be a full observed object (from scan) or a bare { name, category }
  // user override. normalizeObservedPlatform returns null for the user override shape,
  // which is then passed as the second arg to formatPlatformContext.
  const observedPlatform = normalizeObservedPlatform(platform);
  const userPlatformOverride = !observedPlatform && platform?.name ? platform : null;
  const platformKey = (observedPlatform?.name || userPlatformOverride?.name || '').toLowerCase();
  const platformHint = PLATFORM_ADMIN_HINTS[platformKey] || '';

  // When the user selected a specific finding, surface it prominently so the AI
  // generates steps targeted at that exact issue rather than the whole rec group.
  const focusBlock = focusIssue ? `
SELECTED FINDING (the specific issue the user wants to fix):
  "${focusIssue.message}"${focusIssue.description ? '\n  ' + focusIssue.description : ''}${focusIssue.detail ? '\n  ' + focusIssue.detail : ''}

The guidance steps MUST address this specific finding. Do not substitute a related but different issue from the same recommendation group.
` : '';

  return `You are generating a step-by-step improvement guide for a specific audience. The website performance scanner found the following about ${domain || 'their site'}.

AUDIENCE: The primary reader is ${personaDesc}.
${personaEmph}
${formatPlatformContext(observedPlatform, userPlatformOverride)}
${platformHint ? '\n' + platformHint + '\n' : ''}${focusBlock}
SCAN EVIDENCE (measured values — use these exactly; do not adjust or invent):
${evidenceBlock}

CAPTURED FINDING EVIDENCE (timing fields ending in Ms are measured milliseconds, not predicted savings):
${resourcesBlock || 'No resource evidence captured for this finding.'}

FINDING SUMMARY:
${rec.what_we_found || 'Performance issues were detected on this site.'}

WHY IT MATTERS:
${rec.why_it_matters || 'These issues affect page speed, user experience, or site visibility.'}

TECHNICAL ACTIONS IDENTIFIED BY SCANNER:
${actionsBlock}

TASK: Produce a JSON guidance plan with 3–5 steps tailored specifically for ${personaDesc}. The plan must:
1. Quote specific measured values from the scan evidence (e.g. "your hero image is ${rec.evidence?.lcpSavingsKib != null ? rec.evidence.lcpSavingsKib + ' KiB' : 'the largest item'}"). If a value was not measured, say "not measured in this scan" rather than inventing a number.
2. Provide two instruction paths per step: "owner" (for a non-technical site owner who may delegate) and "developer" (technical implementation).
3. Keep step titles short (≤8 words, imperative).
4. The "owner" path must tell the user what to do without assuming they can write code. Include specific tool names (e.g. Squoosh at squoosh.app) where appropriate.
5. The "developer" path must reference the specific URLs or values from the scan evidence where available.
6. Do not mention tools or frameworks unless the detected platform context above identifies them or the scan evidence mentions them. When an OBSERVED PLATFORM is specified, you may (and should) reference that platform's native tools and ecosystem.
7. IMPORTANT — implementation only: Every step must describe an action the user takes to implement the fix. Do NOT include a step for running a scan, checking scores, measuring results, or verifying that the change worked — those belong in the separate Verify stage and must not appear here.

Return ONLY valid JSON in this exact shape (no markdown, no explanation):
{
  "evidenceSummary": "<one to two sentences summarizing what was found, using specific measured values>",
  "steps": [
    {
      "title": "<imperative title ≤8 words>",
      "owner": {
        "action": "<what the site owner should do>",
        "delegation": "<how to hand this off to a developer if needed>",
        "why": "<one sentence: why this step matters>"
      },
      "developer": {
        "action": "<technical implementation step>",
        "tooling": "<specific tools or commands>",
        "notes": "<any caveats or scan-specific observations>"
      }
    }
  ]
}`;
}

// ---------------------------------------------------------------------------
// Server-side plan validation
// ---------------------------------------------------------------------------

/**
 * Fixed vocabulary of guidance fallback reasons. Anything returned to a browser or
 * cached carries only these codes (KI-17/KI-24; failure classes build on them in
 * Step 2 PR 2).
 */
export const GUIDANCE_FALLBACK_REASONS = Object.freeze([
  'no_api_key', 'timeout', 'network_error', 'empty_response', 'truncated', 'json_parse', 'validation',
]); // plus `api_<status>`

/**
 * Validates the shape of a generated plan before caching.
 * Rejects plans that are missing required structure or reference values
 * that are not present in the actual evidence.
 */
export function validatePlan(plan, rec) {
  const errors = [];

  if (!plan || typeof plan !== 'object') {
    return { valid: false, errors: ['plan is not an object'] };
  }
  if (typeof plan.evidenceSummary !== 'string' || plan.evidenceSummary.trim().length < 10) {
    errors.push('evidenceSummary missing or too short');
  }
  if (!Array.isArray(plan.steps) || plan.steps.length < 1) {
    errors.push('steps must be a non-empty array');
  } else {
    plan.steps.forEach((step, i) => {
      if (!step.title || typeof step.title !== 'string') {
        errors.push(`step[${i}].title missing`);
      }
      if (!step.owner || typeof step.owner.action !== 'string') {
        errors.push(`step[${i}].owner.action missing`);
      }
      if (!step.developer || typeof step.developer.action !== 'string') {
        errors.push(`step[${i}].developer.action missing`);
      }
    });
  }

  // Check for invented byte-size savings not present in evidence.
  // Only applies when no byte-related measurements exist in the evidence at all.
  // Finding-level recs store raw integers (wastedBytes, totalBytes) rather than
  // KiB-formatted strings, so we check for those too — the AI will naturally
  // convert them to human-readable KiB, which is valid, not fabricated.
  const evidenceObj = rec.evidence || {};
  const evidenceStr = JSON.stringify(evidenceObj);
  const evidenceHasBytesFormatted = /\d+\s*(KiB|KB|MB|kB)/.test(evidenceStr);
  const evidenceHasRawBytes = /["](wastedBytes|totalBytes|transferSize|resourceSize)["]:\s*\d+/.test(evidenceStr)
    || (Array.isArray(evidenceObj.items) && evidenceObj.items.some(
        item => typeof item === 'object' && item !== null && (item.wastedBytes != null || item.totalBytes != null)
      ));
  const evidenceHasBytes = evidenceHasBytesFormatted || evidenceHasRawBytes;
  if (!evidenceHasBytes && plan.evidenceSummary) {
    const fabricatedPattern = /\d+\s*(KiB|KB|MB|kB)/;
    if (fabricatedPattern.test(plan.evidenceSummary)) {
      errors.push('evidenceSummary contains byte measurements not present in scan evidence');
    }
  }

  return { valid: errors.length === 0, errors };
}

/**
 * detectVerificationSteps(plan)
 *
 * Lightweight heuristic scan for steps that describe verification or measurement
 * rather than implementation. These belong in the Verify stage, not the Fix stage.
 * Returns an array of { stepIndex, title } for any flagged steps, or [] when clean.
 *
 * Not a hard rejection — used for logging and future UI warnings. The prompt
 * instruction (rule 7) is the primary prevention; this is a secondary signal.
 */
export function detectVerificationSteps(plan) {
  if (!plan?.steps?.length) return [];

  // Keywords that suggest a step is about measuring/verifying rather than implementing
  const VERIFY_PATTERNS = [
    /\brun (a |another |the )?(scan|test|audit|check|lighthouse|pagespeed|psi)\b/i,
    /\bcheck (your |the )?(score|results?|metrics?|improvements?)\b/i,
    /\bverif(y|ication)\b/i,
    /\bconfirm (the |your |that )?change/i,
    /\bcompare (results?|scores?|before|after)\b/i,
    /\btest (the |your )?(fix|change|update|result)\b/i,
    /\bmeasure (the |your )?(impact|improvement|result|change)\b/i,
    /\bmonitor\b.*\b(score|metric|result)\b/i,
  ];

  return plan.steps
    .map((step, i) => {
      const haystack = [step.title, step.owner?.action, step.developer?.action].filter(Boolean).join(' ');
      const matched = VERIFY_PATTERNS.some(p => p.test(haystack));
      return matched ? { stepIndex: i, title: step.title } : null;
    })
    .filter(Boolean);
}

// ---------------------------------------------------------------------------
// Standalone verification detection (stricter than detectVerificationSteps)
// ---------------------------------------------------------------------------

/**
 * Stricter patterns used only for the CORRECTION trigger.
 * detectVerificationSteps (above) uses broader patterns for logging.
 * These identify steps that are PURELY about running automated tools / checking scores —
 * not implementation steps that incidentally mention validation or inspection.
 */
const STANDALONE_VERIFY_PATTERNS = [
  // Explicit automated tool runs
  /\brun (a |another |the )?(lighthouse|pagespeed|psi) (scan|test|audit|check)\b/i,
  /\b(run|do) (a |another )?(scan|rescan)\b/i,
  /\b(rescan|re-scan)\b/i,
  // Score / metric checking via automated tool (not checking a specific config value)
  /\bcheck (your |the )?(pagespeed|lighthouse|psi|performance|overall)? ?(score|rating)\b/i,
  // Before/after automated comparison
  /\bcompare (results?|scores?|before|after)\b/i,
  // Measuring impact in a tool (not measuring a specific dimension/value)
  /\bmeasure (the )?(impact|improvement)\b/i,
  // Monitor overall automated score / metric over time
  /\bmonitor\b.*\b(score|metric)\b/i,
  // Verification via automated tool (e.g. "verify the results with PageSpeed")
  /\bverif(y|ication)\b.*\b(pagespeed|lighthouse|psi|a ?scan)\b/i,
  // Vague "verify the fix is working" — no specific implementation target
  /\bverif(y|ication)\b.*\b(fix|change|improvement)\b.*\b(is |was |has |worked|working)\b/i,
  /\bverif(y|ication)\b.*\b(working|worked|effective|improved)\b/i,
];

function isStandaloneVerification(step) {
  const personas = [step.owner, step.developer, step['cms-admin']].filter(Boolean);
  const actionText = personas.map(p => p.action || '').join(' ');
  const haystack = [step.title || '', actionText].join(' ');
  return STANDALONE_VERIFY_PATTERNS.some(p => p.test(haystack));
}

/**
 * attemptStepCorrection(plan, standaloneEscapes, groupKey, persona, apiKey)
 *
 * ONE bounded AI call to rewrite standalone-verification steps as implementation
 * instructions. Returns a corrected plan on success, null on any failure.
 * Uses a 10 s timeout and ≤ 500 output tokens — cheap, non-blocking on failure.
 */
async function attemptStepCorrection(plan, standaloneEscapes, groupKey, persona, apiKey) {
  const stepList = standaloneEscapes
    .map(({ stepIndex, title }) => `  - Step ${stepIndex + 1}: "${title}"`)
    .join('\n');

  const correctionPrompt = `A website improvement plan for "${groupKey}" contains ${standaloneEscapes.length} step(s) that describe running an automated scan or checking an overall score, rather than taking a direct implementation action:\n\n${stepList}\n\nRewrite each flagged step as a concrete implementation action the user can take directly — something they DO to their site, not something they check with an automated tool.\n\nRespond ONLY with a JSON array (no markdown, no prose):\n[{ "stepIndex": <0-based index>, "title": "<new title>", "${persona}": { "action": "<concrete implementation action>" } }, ...]`;

  try {
    const res = await fetch(ANTHROPIC_API_URL, {
      method: 'POST',
      headers: {
        'Content-Type':      'application/json',
        'x-api-key':         apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model:      GUIDANCE_MODEL,
        max_tokens: 500,
        messages:   [{ role: 'user', content: correctionPrompt }],
      }),
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return null;
    const data = await res.json();
    const rawText = (data.content || []).find(b => b.type === 'text')?.text?.trim();
    if (!rawText) return null;
    const cleaned = rawText.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
    const corrections = JSON.parse(cleaned);
    if (!Array.isArray(corrections) || !corrections.length) return null;

    // Apply corrections — rebuild step IDs for changed titles
    const correctedSteps = plan.steps.map((step, idx) => {
      const fix = corrections.find(c => c.stepIndex === idx);
      if (!fix) return step;
      const newTitle = typeof fix.title === 'string' && fix.title.trim() ? fix.title.trim() : step.title;
      const personaUpdate = fix[persona] && typeof fix[persona].action === 'string' ? fix[persona] : null;
      return {
        ...step,
        title:  newTitle,
        ...(personaUpdate ? { [persona]: { ...step[persona], action: personaUpdate.action } } : {}),
        id: deriveStepId(groupKey, newTitle),
      };
    });

    return { ...plan, steps: correctedSteps, _correctionApplied: true };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Main generation function
// ---------------------------------------------------------------------------

/**
 * buildStaticPlan(rec, persona, focusFingerprintId?)
 *
 * Builds a fully-populated plan from static guidance — always available,
 * no AI needed. Returns the same schema as a generated plan, with isStatic: true.
 * When focusFingerprintId is provided, tries finding-specific plans first.
 */
function buildStaticPlan(rec, persona, focusFingerprintId = null) {
  const groupKey = rec.group_key || rec.fingerprint || 'unknown';
  let staticGuidance = getStaticGuidance(rec, persona, focusFingerprintId);

  // For finding-level recs, getStaticGuidance may return null because no STATIC_PLANS entry exists
  // for the specific fingerprint. Try resolving to the parent group key via RECOMMENDATION_GROUPS.
  //
  // Two cases need this fallback:
  //   1. rec.group_key is null — a true finding rec (no parent group at save time)
  //   2. rec.group_key === rec.fingerprint — a self-referencing value stored in DB when a finding rec
  //      was saved before its fingerprint was added to any RECOMMENDATION_GROUP; getStaticGuidance
  //      treats the group_key as a plan key and finds no match because the fingerprint is not a group.
  if (!staticGuidance && rec.fingerprint && (!rec.group_key || rec.group_key === rec.fingerprint)) {
    const parentGroupKey = FINDING_TO_GROUP.get(rec.fingerprint);
    if (parentGroupKey) {
      // Build a synthetic rec with the parent group key so getStaticGuidance can find its template
      const recWithGroupKey = { ...rec, group_key: parentGroupKey };
      staticGuidance = getStaticGuidance(recWithGroupKey, persona, focusFingerprintId);
      if (staticGuidance) {
        console.info(`[guidance] resolved finding rec ${rec.fingerprint} → static group plan '${parentGroupKey}'`);
      }
    }
  }

  if (!staticGuidance) return null;

  const stepsWithIds = staticGuidance.steps.map(step => ({
    ...step,
    id: deriveStepId(groupKey, step.title),
  }));

  return {
    planFingerprint: derivePlanFingerprint(rec),
    generatedAt:     new Date().toISOString(),
    recUpdatedAt:    rec.updated_at || null,
    evidenceSummary: staticGuidance.evidenceSummary,
    steps:           stepsWithIds,
    isStatic:        true,
    planSource:      'static',
    persona,
  };
}

/**
 * Evidence-based static plan for a recommendation, without any AI call — the same
 * plan generateGuidancePlan falls back to. Used by /api/guide-plan when the cache
 * cannot be read or leased, so guidance stays usable during DB problems without
 * starting an uncontrolled AI generation. Null when no static template covers the rec.
 */
export function staticGuidancePlan(rec, persona, focusFingerprintId = null) {
  const VALID = new Set(['owner', 'cms-admin', 'cms', 'developer']);
  const personaId = VALID.has(persona) ? (persona === 'cms' ? 'cms-admin' : persona) : 'owner';
  return buildStaticPlan(rec, personaId, focusFingerprintId);
}

/**
 * generateGuidancePlan(rec, domain, persona)
 *
 * Layer 1: Attempts to generate a persona-specific AI guidance plan.
 * Layer 2: Falls back to evidence-grounded static guidance (always available).
 *
 * Never returns an empty plan. Always returns something actionable.
 *
 * @param {object} rec     - Recommendation row (mapped)
 * @param {string} domain  - Hostname of the site
 * @param {string} persona - 'owner' | 'cms' | 'developer'
 * @returns {object} Plan object (may have isStatic: true if AI was unavailable)
 */
/**
 * @param {object} rec
 * @param {string} domain
 * @param {string} persona
 * @param {object|null} platform - observed generator evidence, never a site-purpose category
 * @param {object|null} focusIssue — optional specific issue from the report (message, fingerprintId, etc.)
 * @param {string} siteUrl — canonical URL of the scanned site (origin-level, safe for display)
 */
export async function generateGuidancePlan(rec, domain, persona, platform, focusIssue = null, siteUrl = '') {
  // Normalise 'cms' alias → 'cms-admin'; default unknown personas to 'owner'
  const VALID = new Set(['owner', 'cms-admin', 'cms', 'developer']);
  const personaId = VALID.has(persona)
    ? (persona === 'cms' ? 'cms-admin' : persona)
    : 'owner';

  const groupKey  = rec.group_key || rec.fingerprint || 'unknown';
  const planFp    = derivePlanFingerprint(rec);
  const prompt    = buildPrompt(rec, domain, personaId, platform || null, focusIssue || null);

  const focusFingerprintId = focusIssue?.fingerprintId || null;

  // ── Static fallback builder (used whenever AI is unavailable) ──────────────
  const fallbackToStatic = (reason) => {
    console.warn(`[guidance] using static fallback | reason: ${reason} | rec: ${groupKey} | persona: ${personaId} | focusFp: ${focusFingerprintId || 'none'}`);
    const staticPlan = buildStaticPlan(rec, personaId, focusFingerprintId);
    // aiFailure (a fixed reason code) lets the route mark the cached entry so the
    // fallback is retried after a cooldown (lib/guidance-cache.js). Internal only:
    // stripped by publicPlan before caching or responding.
    if (staticPlan) return { ...staticPlan, aiFailure: reason };
    // If no static plan exists for this group key, return bare fallback with actions
    console.error('[guidance] no static plan for group key:', groupKey);
    return { fallback: true, reason, actions: rec.actions || [] };
  };

  // ── API key check ──────────────────────────────────────────────────────────
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    console.warn('[guidance] ANTHROPIC_API_KEY not set — using static guidance');
    return fallbackToStatic('no_api_key');
  }

  // ── Anthropic API call ─────────────────────────────────────────────────────
  let rawText;
  let apiUsage = null;  // hoisted so the success log can reference it
  let apiData  = null;  // hoisted so stop_reason guard below the try block can read it
  try {
    const res = await fetch(ANTHROPIC_API_URL, {
      method: 'POST',
      headers: {
        'Content-Type':    'application/json',
        'x-api-key':       apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model:      GUIDANCE_MODEL,
        max_tokens: GUIDANCE_MAX_TOKENS,
        messages:   [{ role: 'user', content: prompt }],
      }),
      signal: AbortSignal.timeout(GUIDANCE_TIMEOUT_MS),
    });

    if (!res.ok) {
      // Provider error bodies are not logged or returned (KI-24); the type is enough.
      const errBody = await res.json().catch(() => ({}));
      const errType = safeErrorType(errBody?.error?.type || errBody?.type);
      console.error(`[guidance] API error | status: ${res.status} | errorType: ${errType}`);
      return fallbackToStatic(`api_${res.status}`);
    }

    apiData = await res.json();
    apiUsage = apiData.usage ?? null;
    apiUsage = apiUsage ? { ...apiUsage, model: apiData.model || GUIDANCE_MODEL } : { model: apiData.model || GUIDANCE_MODEL };
    // 5-series models (haiku-5-5, sonnet-5-5) emit a {"type":"thinking"} block at
    // content[0] before (or instead of) the text block. Use .find() so the text
    // block is located correctly regardless of position.
    rawText = (apiData.content || []).find(b => b.type === 'text')?.text?.trim();
    if (!rawText) {
      const detail = `stop_reason=${apiData.stop_reason} content_len=${apiData.content?.length} content0_type=${apiData.content?.[0]?.type} usage=${JSON.stringify(apiData.usage)}`;
      console.error('[guidance] empty response from API:', detail);
      return fallbackToStatic('empty_response');
    }
  } catch (e) {
    const isTimeout = e.name === 'TimeoutError' || e.message?.includes('timed out');
    const reason = isTimeout ? 'timeout' : 'network_error';
    console.error(`[guidance] fetch error | reason: ${reason} | error: ${safeErrorSummary(e)}`);
    return fallbackToStatic(reason);
  }

  // ── Truncation guard ────────────────────────────────────────────────────────
  // If the model ran out of token budget, rawText is valid text but cut mid-JSON.
  // Attempting JSON.parse on it always fails; the error is misleading (it looks like
  // a model quality issue, not a budget issue). Detect this before parsing and fall
  // back to static so the truncated fragment is never cached.
  if (apiData?.stop_reason === 'max_tokens') {
    const outTok = apiData.usage?.output_tokens ?? 'unknown';
    console.error('[guidance] response truncated by token budget | stop_reason: max_tokens | output_tokens:', outTok, '| raw_chars:', rawText.length);
    return fallbackToStatic('truncated');
  }

  // ── Parse JSON ─────────────────────────────────────────────────────────────
  let parsed;
  try {
    const cleaned = rawText.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
    parsed = JSON.parse(cleaned);
  } catch (e) {
    // The parse error text quotes the model output, so neither it nor the output is
    // logged or returned (KI-24).
    console.error(`[guidance] JSON parse failed | raw_chars: ${rawText.length} | stop_reason: ${apiData?.stop_reason || 'unknown'}`);
    return fallbackToStatic('json_parse');
  }

  // ── Validate ───────────────────────────────────────────────────────────────
  const { valid, errors } = validatePlan(parsed, rec);
  if (!valid) {
    // Validator messages are fixed rule strings (no plan text); logged, not returned.
    console.error('[guidance] plan validation failed:', errors);
    return fallbackToStatic('validation');
  }

  // ── Assign stable step IDs ─────────────────────────────────────────────────
  const stepsWithIds = parsed.steps.map(step => ({
    ...step,
    id: deriveStepId(groupKey, step.title),
  }));

  const plan = {
    planFingerprint:  planFp,
    generatedAt:      new Date().toISOString(),
    recUpdatedAt:     rec.updated_at || null,
    evidenceSummary:  parsed.evidenceSummary,
    steps:            stepsWithIds,
    isStatic:         false,
    planSource:       'ai',
    persona:          personaId,
  };

  // Structured log — confirms real AI generation (not static fallback)
  // Visible in server logs: grep for '[guidance] ai_success'
  const actualModel = apiUsage?.model || null;
  if (!actualModel) console.warn('[guidance] data.model absent in response');
  const inTok  = apiUsage?.input_tokens  ?? null;
  const outTok = apiUsage?.output_tokens ?? null;
  const costInfo = estimateCost(actualModel, inTok, outTok);
  if (costInfo?.rateSource === 'unknown') {
    console.warn(`[guidance] unknown model in rate table: ${costInfo.model} — tokens logged, cost omitted`);
  }
  console.info(
    '[guidance] ai_success | rec:', groupKey,
    '| persona:', personaId, '| steps:', stepsWithIds.length,
    '| model:', actualModel ?? 'unknown',
    '| input_tokens:', inTok ?? 'unknown',
    '| output_tokens:', outTok ?? 'unknown',
    costInfo?.est_cost_usd_estimate != null ? `| est_cost_usd_estimate: ${costInfo.est_cost_usd_estimate}` : ''
  );

  // Secondary check: flag any steps that describe verification rather than implementation.
  // The prompt rule (item 7) should prevent these; this logs escapes for future tuning.
  const verifyEscapes = detectVerificationSteps(plan);
  if (verifyEscapes.length > 0) {
    console.warn(
      '[guidance] verify_step_escape | rec:', groupKey,
      '| steps:', verifyEscapes.map(s => `[${s.stepIndex}] "${s.title}"`).join(', ')
    );

    // Filter to standalone verification steps (stricter classification — not incidental
    // validation language in an implementation step). Trigger ONE bounded correction call.
    const standaloneEscapes = verifyEscapes.filter(({ stepIndex }) =>
      isStandaloneVerification(plan.steps[stepIndex])
    );
    if (standaloneEscapes.length > 0) {
      console.warn(
        '[guidance] attempting_correction | standalone_escapes:', standaloneEscapes.length,
        '| rec:', groupKey
      );
      const corrected = await attemptStepCorrection(plan, standaloneEscapes, groupKey, personaId, apiKey);
      if (corrected) {
        console.info('[guidance] correction_applied | rec:', groupKey);
        return corrected;
      }
      // Correction failed — return original plan with escape count recorded
      console.warn('[guidance] correction_failed | returning original plan | rec:', groupKey,
        '| standalone_escapes:', standaloneEscapes.length);
      return { ...plan, _verificationStepEscapes: standaloneEscapes.length };
    }
  }

  return plan;
}

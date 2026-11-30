/**
 * PDF Cover Page (Page 1) — Executive Assessment
 *
 * Contains:
 *   - Cernly brand header with document title, prominent URL, and date
 *   - Four canonical score tiles with score interpretations
 *   - Executive Summary (headline + summary text)
 *   - Top Opportunity callout
 *   - Key Strengths and Areas of Concern (from assessment.strengths[] / .concerns[])
 *   - Graceful fallback to aiSummary string when no structured assessment
 *   - All sections are null-safe; missing data is omitted cleanly
 */
import React from 'react';
import { Page, View, Text, Svg, Path } from '@react-pdf/renderer';
import {
  S,
  COLORS,
  scoreColor,
  scoreInterpretation,
  catAccent,
} from './styles.js';
import { filterAssessmentForDisplay, getUnavailableCategories } from '../../../../../../lib/assessment-filter.js';
import { coverageLimitations, ALL_CATEGORIES_UNAVAILABLE, CATEGORY_KEYS, CATEGORY_LABELS } from '../../../../../../lib/coverage-copy';

/** Four canonical score categories — matches CLAUDE.md specification */
const SCORE_ENTRIES = [
  { key: 'performance',   label: 'Performance'   },
  { key: 'seo',           label: 'SEO'            },
  { key: 'security',      label: 'Security'       },
  { key: 'accessibility', label: 'Accessibility'  },
];

function ScoreTile({ label, value }) {
  const color  = scoreColor(value);
  const interp = scoreInterpretation(value);
  return (
    <View style={S.scoreTile}>
      <Text style={[S.scoreNum, { color }]}>
        {value != null ? String(value) : '—'}
      </Text>
      <Text style={S.scoreCatLabel}>{label.toUpperCase()}</Text>
      <Text style={[S.scoreInterpText, { color }]}>{interp}</Text>
    </View>
  );
}

/** Renders up to `limit` items from an array with a colored bullet. */
function BulletList({ items, bulletStyle, textStyle, limit = 3 }) {
  const visible = (items || []).slice(0, limit);
  if (visible.length === 0) return null;
  return (
    <>
      {visible.map((item, i) => {
        const text = typeof item === 'string'
          ? item
          : (item?.finding || item?.area && item?.finding
              ? `${item.area}: ${item.finding}`
              : item?.finding || item?.text || String(item));
        return (
          <View key={i} style={S.strengthItem}>
            {/* Vector check: the embedded Inter subset has no U+2713 glyph */}
            <Svg style={bulletStyle} width={8} height={8} viewBox="0 0 12 12">
              <Path d="M2 6.5 L5 9.5 L10 2.5" stroke={COLORS.scoreGood} strokeWidth={1.8} fill="none" strokeLinecap="round" strokeLinejoin="round" />
            </Svg>
            <Text style={S.strengthItemText}>{text}</Text>
          </View>
        );
      })}
    </>
  );
}

function ConcernList({ items, limit = 3 }) {
  const visible = (items || []).slice(0, limit);
  if (visible.length === 0) return null;
  return (
    <>
      {visible.map((item, i) => {
        const text = typeof item === 'string'
          ? item
          : (item?.finding
              ? (item.area ? `${item.area}: ${item.finding}` : item.finding)
              : item?.text || String(item));
        return (
          <View key={i} style={S.strengthItem}>
            <Text style={S.concernBullet}>!</Text>
            <Text style={S.strengthItemText}>{text}</Text>
          </View>
        );
      })}
    </>
  );
}

export default function CoverPage({ report, pageSize }) {
  const {
    url,
    scores = {},
    aiSummary,
    assessment: rawAssessment,
    auditStatuses    = {},
    recommendations  = [],
    createdAt,
  } = report;

  const domain = (() => {
    try { return new URL(url).hostname; } catch { return url; }
  })();

  const dateStr = createdAt
    ? new Date(createdAt).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' })
    : null;

  // Filter assessment content to remove claims from failed/unavailable analyzers
  // before surfacing them on the cover page. Never modifies the stored report.
  const assessment = filterAssessmentForDisplay(
    rawAssessment, scores, auditStatuses, recommendations,
  );

  // Computed independently of the assessment so the warning also appears
  // when no structured assessment exists.
  const unavailableCategories = getUnavailableCategories(scores, auditStatuses);
  const partialAnalysis       = unavailableCategories.length > 0;
  // No category produced data: nothing was assessed, so no narrative is shown (D2).
  const noCoverage            = unavailableCategories.length === CATEGORY_KEYS.length;
  const unavailableKeys       = CATEGORY_KEYS.filter(k => unavailableCategories.includes(CATEGORY_LABELS[k]));

  // Structured assessment fields (null-safe)
  const shown               = noCoverage ? null : assessment;
  const headline            = shown?.headline ?? null;
  const summary             = shown?.summary  ?? null;
  const topOpp              = shown?.top_opportunity ?? null;
  const strengths           = shown?.strengths ?? [];
  const concerns            = shown?.concerns  ?? [];

  // Fallback to flat aiSummary when no structured assessment. On a partial
  // scan the flat summary has no coverage record to verify it against, so it
  // is withheld along with any unverifiable assessment narrative.
  const summaryText = summary ?? (partialAnalysis ? null : (aiSummary ?? null));
  const narrativeWithheld = partialAnalysis && !headline && !summaryText &&
    !!(rawAssessment?.headline || rawAssessment?.summary || aiSummary);

  const hasStrengthsConcerns = strengths.length > 0 || concerns.length > 0;

  return (
    <Page size={pageSize} style={S.page}>

      {/* ── Brand header ── */}
      <View style={S.coverHeader}>
        <View style={S.coverHeaderLeft}>
          <View style={S.brandRow}>
            <View style={S.brandDot} />
            <Text style={S.brandName}>Cernly</Text>
          </View>
          <Text style={S.reportTitle}>Website Assessment{'\n'}Report</Text>
        </View>
      </View>

      {/* ── Assessed URL ── */}
      <View style={S.reportUrlBlock}>
        <Text style={S.reportUrl}>{url}</Text>
      </View>
      {dateStr ? (
        <Text style={[S.reportDate, { marginBottom: 18 }]}>Single-page scan · Assessment generated {dateStr}</Text>
      ) : (
        <Text style={[S.reportDate, { marginBottom: 18 }]}>Single-page scan</Text>
      )}

      {/* ── Score tiles ── */}
      <View style={S.scoresRow}>
        {SCORE_ENTRIES.map(({ key, label }) => (
          <ScoreTile key={key} label={label} value={scores[key] ?? null} />
        ))}
      </View>

      {/* ── Partial analysis warning ── */}
      {partialAnalysis ? (
        <View style={S.partialAnalysisNote}>
          <Text style={S.partialAnalysisLabel}>{noCoverage ? 'Not Assessed' : 'Partial Analysis'}</Text>
          <Text style={S.partialAnalysisText}>
            {noCoverage ? `${ALL_CATEGORIES_UNAVAILABLE} Run a new scan to obtain complete results.` : `${coverageLimitations(unavailableKeys)} ${narrativeWithheld
              ? 'The automated summary is not shown because it could not be verified against the analyzers that completed.'
              : 'The executive summary reflects only analyzers that produced data.'} Run a new scan to obtain complete results.`}
          </Text>
        </View>
      ) : null}

      {/* ── Executive summary ── */}
      {(headline || summaryText) ? (
        <View style={S.summarySection}>
          <Text style={S.coverSectionLabel}>Executive Summary</Text>
          {headline ? (
            <Text style={S.summaryHeadline}>{headline}</Text>
          ) : null}
          {summaryText ? (
            <Text style={S.summaryText}>{summaryText}</Text>
          ) : null}
        </View>
      ) : null}

      {/* ── Top opportunity ── */}
      {topOpp?.title ? (
        <View style={S.opportunityBox}>
          <Text style={S.opportunityLabel}>Top Opportunity</Text>
          <Text style={S.opportunityTitle}>{topOpp.title}</Text>
          {topOpp.rationale ? (
            <Text style={S.opportunityRationale}>{topOpp.rationale}</Text>
          ) : null}
        </View>
      ) : null}

      {/* ── Key Strengths & Areas of Concern ── */}
      {hasStrengthsConcerns ? (
        <View style={S.strengthsConcernsRow}>
          {strengths.length > 0 ? (
            <View style={S.strengthsCol}>
              <Text style={S.strengthLabel}>Key Strengths</Text>
              <BulletList items={strengths} bulletStyle={S.strengthBullet} limit={4} />
            </View>
          ) : null}
          {concerns.length > 0 ? (
            <View style={S.concernsCol}>
              <Text style={S.concernLabel}>Areas of Concern</Text>
              <ConcernList items={concerns} limit={4} />
            </View>
          ) : null}
        </View>
      ) : null}

      {/* ── Page footer ── */}
      <View style={S.footer} fixed>
        <Text style={S.footerText}>Website Assessment Report — {domain}</Text>
        <Text
          style={S.footerText}
          render={({ pageNumber, totalPages }) => `Page ${pageNumber} of ${totalPages}`}
        />
      </View>
    </Page>
  );
}

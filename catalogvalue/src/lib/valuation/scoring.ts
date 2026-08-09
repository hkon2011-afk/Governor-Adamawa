/**
 * Catalogue quality, confidence and per-track value scoring.
 *
 * Every sub-score is either a number in 0-100 or `null`. Null sub-scores are
 * dropped from the weighted average and listed under `unavailable`, so the UI
 * can print "Insufficient data" for that dimension instead of quietly treating
 * a missing input as a zero (which would understate the catalogue) or as a
 * neutral 50 (which would fabricate a signal).
 */

import type { EngineThresholds } from "./config";
import type {
  ConcentrationMetrics,
  Provenance,
  QualityWeights,
  ScoreBreakdownItem,
  ScoreResult,
  TrackFlag,
} from "./types";

export interface QualityInput {
  /** Annualised gross revenue in USD, for the scale sub-score. */
  annualGrossRevenue: number | null;
  concentration: ConcentrationMetrics;
  momentumScore: number | null;
  /** Stream-weighted mean coefficient of variation across the catalogue. */
  meanVolatility: number | null;
  /** Share of catalogue streams coming from tracks flagged EVERGREEN. */
  evergreenStreamShare: number | null;
  /** Share of tracks clearing the meaningful-streams threshold. */
  depth: number | null;
  /** Release-cadence regularity 0-1, or null when release dates are unusable. */
  releaseConsistency: number | null;
  /** 0-1 quality of the underlying data (real observations vs modelled). */
  dataQuality: number;
  weights: QualityWeights;
}

export function computeQualityScore(input: QualityInput): ScoreResult {
  const items: (ScoreBreakdownItem & { raw: number | null })[] = [
    {
      key: "scale",
      label: "Revenue scale",
      raw: scaleScore(input.annualGrossRevenue),
      score: null,
      weight: input.weights.scale,
      detail:
        input.annualGrossRevenue === null
          ? "No revenue figure could be derived."
          : `Annualised gross revenue of ${formatUsd(input.annualGrossRevenue)}, scored on a logarithmic curve saturating near $5M/yr.`,
    },
    {
      key: "diversification",
      label: "Diversification",
      raw: input.concentration.diversificationScore,
      score: null,
      weight: input.weights.diversification,
      detail:
        input.concentration.diversificationScore === null
          ? "No usable per-track stream distribution."
          : `Effective catalogue breadth of ${input.concentration.effectiveTrackCount?.toFixed(1)} tracks; top track is ${pct(input.concentration.top1Percent)} of streams.`,
    },
    {
      key: "momentum",
      label: "Momentum",
      raw: input.momentumScore,
      score: null,
      weight: input.weights.momentum,
      detail:
        input.momentumScore === null
          ? "No historical daily-stream series available to measure a trend."
          : `Weighted trend across tracks with usable history.`,
    },
    {
      key: "stability",
      label: "Stability",
      raw: stabilityScore(input.meanVolatility),
      score: null,
      weight: input.weights.stability,
      detail:
        input.meanVolatility === null
          ? "No daily series available to measure volatility."
          : `Stream-weighted coefficient of variation of ${input.meanVolatility.toFixed(2)}; lower is better.`,
    },
    {
      key: "evergreen",
      label: "Evergreen share",
      raw: input.evergreenStreamShare === null ? null : Math.round(input.evergreenStreamShare * 100),
      score: null,
      weight: input.weights.evergreen,
      detail:
        input.evergreenStreamShare === null
          ? "Insufficient release-date or stream data to identify evergreen tracks."
          : `${pct(input.evergreenStreamShare)} of streams come from tracks over ${""}three years old that are still performing.`,
    },
    {
      key: "depth",
      label: "Catalogue depth",
      raw: input.depth === null ? null : Math.round(input.depth * 100),
      score: null,
      weight: input.weights.depth,
      detail:
        input.depth === null
          ? "No per-track stream data."
          : `${pct(input.depth)} of tracks clear the meaningful-revenue threshold.`,
    },
    {
      key: "releaseConsistency",
      label: "Release consistency",
      raw: input.releaseConsistency === null ? null : Math.round(input.releaseConsistency * 100),
      score: null,
      weight: input.weights.releaseConsistency,
      detail:
        input.releaseConsistency === null
          ? "Release dates unavailable or too sparse to assess cadence."
          : "Regularity of releases across the catalogue's active years.",
    },
    {
      key: "dataQuality",
      label: "Data quality",
      raw: Math.round(input.dataQuality * 100),
      score: null,
      weight: input.weights.dataQuality,
      detail: `Share of the valuation driven by observed data rather than modelled estimates.`,
    },
  ];

  return weightedScore(items);
}

function weightedScore(items: (ScoreBreakdownItem & { raw: number | null })[]): ScoreResult {
  const breakdown: ScoreBreakdownItem[] = [];
  const unavailable: string[] = [];
  let weighted = 0;
  let totalWeight = 0;

  for (const item of items) {
    const score = item.raw === null ? null : clamp(item.raw, 0, 100);
    breakdown.push({ key: item.key, label: item.label, score, weight: item.weight, detail: item.detail });
    if (score === null) {
      unavailable.push(item.label);
      continue;
    }
    weighted += score * item.weight;
    totalWeight += item.weight;
  }

  const score = totalWeight > 0 ? Math.round(weighted / totalWeight) : null;
  return { score, breakdown, unavailable };
}

/** Logarithmic revenue scale: $1k/yr ≈ 12, $100k/yr ≈ 57, $5M/yr ≈ 100. */
export function scaleScore(annualRevenue: number | null): number | null {
  if (annualRevenue === null) return null;
  if (annualRevenue <= 0) return 0;
  const lo = Math.log10(200); // floor of the scale
  const hi = Math.log10(5_000_000);
  const v = (Math.log10(annualRevenue) - lo) / (hi - lo);
  return Math.round(clamp(v, 0, 1) * 100);
}

/** Volatility → stability. CV of 0 scores 100, CV of 1.0 scores ~0. */
export function stabilityScore(volatility: number | null): number | null {
  if (volatility === null) return null;
  return Math.round(clamp(100 * (1 - Math.min(1, volatility)), 0, 100));
}

/**
 * Release consistency: how evenly releases are distributed across the years the
 * artist has been active. Requires at least three dated releases spanning more
 * than a year, otherwise there is nothing meaningful to measure.
 */
export function releaseConsistency(releaseYears: number[]): number | null {
  const years = releaseYears.filter((y) => Number.isFinite(y));
  if (years.length < 3) return null;
  const min = Math.min(...years);
  const max = Math.max(...years);
  const span = max - min + 1;
  if (span < 2) return null;
  const activeYears = new Set(years).size;
  const coverage = activeYears / span;

  // Penalise long gaps: the largest gap relative to the span.
  const sorted = [...new Set(years)].sort((a, b) => a - b);
  let maxGap = 0;
  for (let i = 1; i < sorted.length; i++) maxGap = Math.max(maxGap, sorted[i] - sorted[i - 1]);
  const gapPenalty = clamp(maxGap / span, 0, 1);

  return clamp(0.75 * coverage + 0.25 * (1 - gapPenalty), 0, 1);
}

// ---------------------------------------------------------------------------
// Confidence
// ---------------------------------------------------------------------------

export interface ConfidenceInput {
  /** Share of catalogue streams whose figure is ACTUAL rather than ESTIMATED. */
  actualDataShare: number;
  /** Longest daily-history window available, in days. */
  historyDays: number | null;
  /** Share of tracks that produced a usable stream figure. */
  coverage: number;
  /** Stream-weighted volatility, or null. */
  meanVolatility: number | null;
  /** Share of catalogue streams sitting in tracks flagged VIRAL_SPIKE. */
  spikeShare: number;
  catalogSize: number;
  /** Share of tracks with a usable release date. */
  releaseDateCoverage: number;
  thresholds: EngineThresholds;
  /** True when any input is synthetic development data. */
  containsMockData: boolean;
}

export function computeConfidence(input: ConfidenceInput): ScoreResult {
  const items: (ScoreBreakdownItem & { raw: number | null })[] = [
    {
      key: "source",
      label: "Stream data source",
      raw: Math.round(input.actualDataShare * 100),
      score: null,
      weight: 0.34,
      detail:
        input.actualDataShare >= 0.99
          ? "Stream figures come from observed data."
          : input.actualDataShare <= 0.01
            ? "Stream figures are modelled from Spotify's popularity index — the Spotify Web API does not publish stream counts."
            : `${pct(input.actualDataShare)} of catalogue streams come from observed data; the rest are modelled.`,
    },
    {
      key: "history",
      label: "Historical depth",
      raw: historyScore(input.historyDays),
      score: null,
      weight: 0.2,
      detail:
        input.historyDays === null
          ? "No daily history available, so trends cannot be verified."
          : `${input.historyDays} days of daily observations available.`,
    },
    {
      key: "coverage",
      label: "Catalogue coverage",
      raw: Math.round(input.coverage * 100),
      score: null,
      weight: 0.16,
      detail: `${pct(input.coverage)} of tracks produced a usable stream figure.`,
    },
    {
      key: "stability",
      label: "Signal stability",
      raw: stabilityScore(input.meanVolatility),
      score: null,
      weight: 0.12,
      detail:
        input.meanVolatility === null
          ? "Volatility could not be measured."
          : `Coefficient of variation ${input.meanVolatility.toFixed(2)}.`,
    },
    {
      key: "spike",
      label: "Spike exposure",
      raw: Math.round(clamp(100 * (1 - input.spikeShare * 1.5), 0, 100)),
      score: null,
      weight: 0.08,
      detail:
        input.spikeShare > 0
          ? `${pct(input.spikeShare)} of streams sit in tracks showing spike-like behaviour, which is harder to project.`
          : "No transient spikes detected in the current data.",
    },
    {
      key: "size",
      label: "Catalogue size",
      raw: Math.round(clamp((Math.log10(1 + input.catalogSize) / Math.log10(51)) * 100, 0, 100)),
      score: null,
      weight: 0.05,
      detail: `${input.catalogSize} track${input.catalogSize === 1 ? "" : "s"} in scope.`,
    },
    {
      key: "metadata",
      label: "Release-date coverage",
      raw: Math.round(input.releaseDateCoverage * 100),
      score: null,
      weight: 0.05,
      detail: `${pct(input.releaseDateCoverage)} of tracks have a usable release date for age-based decay.`,
    },
  ];

  const result = weightedScore(items);
  if (result.score === null) return result;

  // Hard ceiling based on how the stream figures were obtained. A beautifully
  // consistent model built on estimated inputs is still built on estimates.
  const cap =
    input.actualDataShare >= 0.5
      ? input.thresholds.actualDataConfidenceCap
      : input.thresholds.estimatedDataConfidenceCap;

  let capped = Math.min(result.score, Math.round(cap * 100));

  // Development/mock data can never present as a confident valuation.
  if (input.containsMockData) capped = Math.min(capped, 30);

  return { ...result, score: capped };
}

function historyScore(days: number | null): number | null {
  if (days === null || days <= 0) return null;
  // 0 days → 0, 30 days → ~48, 90 days → ~75, 365 days → 100.
  return Math.round(clamp((Math.log10(1 + days) / Math.log10(366)) * 100, 0, 100));
}

// ---------------------------------------------------------------------------
// Per-track value score
// ---------------------------------------------------------------------------

export interface TrackValueScoreInput {
  /** This track's present value, base scenario. */
  value: number | null;
  /** Largest track value in the catalogue, for relative scaling. */
  maxValue: number | null;
  momentumScore: number | null;
  ageYears: number | null;
  flags: TrackFlag[];
  provenance: Provenance;
}

export function computeTrackValueScore(input: TrackValueScoreInput): number | null {
  if (input.value === null || input.maxValue === null || input.maxValue <= 0) return null;

  // Relative contribution, log-scaled so the top track does not flatten the
  // rest of the catalogue to zero.
  const ratio = clamp(input.value / input.maxValue, 0, 1);
  const contribution = Math.log10(1 + 9 * ratio) * 100; // 0..100

  let score = contribution * 0.6;
  score += (input.momentumScore ?? 50) * 0.25;

  // Durability: evergreen tracks are worth more per dollar of current revenue
  // than spikes are.
  let durability = 50;
  if (input.flags.includes("EVERGREEN")) durability = 90;
  else if (input.flags.includes("VIRAL_SPIKE")) durability = 20;
  else if (input.flags.includes("NEW_RELEASE")) durability = 45;
  else if (input.flags.includes("DORMANT")) durability = 25;
  else if (input.ageYears !== null && input.ageYears > 2) durability = 70;
  score += durability * 0.15;

  return Math.round(clamp(score, 0, 100));
}

// ---------------------------------------------------------------------------

export function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

function pct(v: number | null): string {
  if (v === null) return "—";
  return `${(v * 100).toFixed(0)}%`;
}

function formatUsd(v: number): string {
  return `$${Math.round(v).toLocaleString("en-US")}`;
}

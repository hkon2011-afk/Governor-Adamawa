/**
 * Streaming momentum, volatility and track-level flag detection.
 *
 * Everything here degrades gracefully: when there is no daily history the
 * functions return null and the caller reports "Insufficient data" rather than
 * substituting a guess.
 */

import type { CatalogTrack, DailyStreamPoint, MomentumLabel, TrackFlag } from "./types";
import type { EngineThresholds } from "./config";

export interface SeriesStats {
  sevenDayAverage: number | null;
  thirtyDayAverage: number | null;
  ninetyDayAverage: number | null;
  /** Latest observed daily value. */
  latest: number | null;
  /** (7d avg / 30d avg) - 1. Null when either window is unavailable. */
  shortTermTrend: number | null;
  /** (30d avg / 90d avg) - 1. */
  mediumTermTrend: number | null;
  /** Ordinary-least-squares slope over the last 30 points, normalised by mean. */
  normalisedSlope: number | null;
  /** Coefficient of variation over the last 30 points. */
  volatility: number | null;
  /** Number of daily observations available. */
  days: number;
}

export const EMPTY_SERIES_STATS: SeriesStats = {
  sevenDayAverage: null,
  thirtyDayAverage: null,
  ninetyDayAverage: null,
  latest: null,
  shortTermTrend: null,
  mediumTermTrend: null,
  normalisedSlope: null,
  volatility: null,
  days: 0,
};

function tail(points: DailyStreamPoint[], n: number): number[] {
  return points.slice(Math.max(0, points.length - n)).map((p) => p.streams);
}

function mean(values: number[]): number | null {
  if (values.length === 0) return null;
  return values.reduce((a, b) => a + b, 0) / values.length;
}

export function computeSeriesStats(points: DailyStreamPoint[] | null | undefined): SeriesStats {
  if (!points || points.length === 0) return { ...EMPTY_SERIES_STATS };
  // Defensive: sources may return unsorted data.
  const sorted = [...points].sort((a, b) => a.date.localeCompare(b.date));

  const d7 = sorted.length >= 7 ? mean(tail(sorted, 7)) : null;
  const d30 = sorted.length >= 21 ? mean(tail(sorted, 30)) : null;
  const d90 = sorted.length >= 60 ? mean(tail(sorted, 90)) : null;
  const latest = sorted[sorted.length - 1]?.streams ?? null;

  const shortTermTrend = d7 !== null && d30 !== null && d30 > 0 ? d7 / d30 - 1 : null;
  const mediumTermTrend = d30 !== null && d90 !== null && d90 > 0 ? d30 / d90 - 1 : null;

  const window = tail(sorted, 30);
  const windowMean = mean(window);
  let normalisedSlope: number | null = null;
  let volatility: number | null = null;

  if (window.length >= 7 && windowMean !== null && windowMean > 0) {
    // OLS slope of streams against day index.
    const n = window.length;
    const xMean = (n - 1) / 2;
    let num = 0;
    let den = 0;
    for (let i = 0; i < n; i++) {
      num += (i - xMean) * (window[i] - windowMean);
      den += (i - xMean) ** 2;
    }
    const slope = den === 0 ? 0 : num / den;
    // Slope per day expressed as a fraction of the mean, annualised to a
    // 30-day change so the number is interpretable.
    normalisedSlope = (slope * 30) / windowMean;

    const variance = window.reduce((acc, v) => acc + (v - windowMean) ** 2, 0) / n;
    volatility = Math.sqrt(variance) / windowMean;
  }

  return {
    sevenDayAverage: d7,
    thirtyDayAverage: d30,
    ninetyDayAverage: d90,
    latest,
    shortTermTrend,
    mediumTermTrend,
    normalisedSlope,
    volatility,
    days: sorted.length,
  };
}

/**
 * Map trend statistics onto a 0-100 momentum score.
 * 50 = flat. Returns null when there is not enough history to say anything.
 */
export function momentumScoreFromStats(stats: SeriesStats, thresholds: EngineThresholds): number | null {
  if (stats.days < thresholds.minHistoryDaysForTrend) return null;

  const parts: { value: number; weight: number }[] = [];
  if (stats.shortTermTrend !== null) parts.push({ value: trendToScore(stats.shortTermTrend, 0.35), weight: 0.4 });
  if (stats.mediumTermTrend !== null) parts.push({ value: trendToScore(stats.mediumTermTrend, 0.5), weight: 0.35 });
  if (stats.normalisedSlope !== null) parts.push({ value: trendToScore(stats.normalisedSlope, 0.5), weight: 0.25 });

  if (parts.length === 0) return null;
  const totalWeight = parts.reduce((a, p) => a + p.weight, 0);
  const score = parts.reduce((a, p) => a + p.value * p.weight, 0) / totalWeight;
  return Math.round(Math.min(100, Math.max(0, score)));
}

/**
 * Squash an unbounded proportional change into 0-100 around a neutral 50 using
 * a logistic curve, so a +35% move lands near 73 and a -35% move near 27.
 */
function trendToScore(change: number, scale: number): number {
  const z = change / scale;
  return 100 / (1 + Math.exp(-1.6 * z));
}

export function momentumLabel(score: number | null): MomentumLabel {
  if (score === null) return "Insufficient data";
  if (score >= 80) return "Accelerating";
  if (score >= 60) return "Growing";
  if (score >= 42) return "Stable";
  if (score >= 25) return "Declining";
  return "Falling sharply";
}

/** Years between a release date and now. Null when the date is unusable. */
export function trackAgeYears(releaseDate: string | null, now: Date = new Date()): number | null {
  if (!releaseDate) return null;
  const parsed = Date.parse(releaseDate.length === 4 ? `${releaseDate}-07-01` : releaseDate);
  if (Number.isNaN(parsed)) return null;
  const years = (now.getTime() - parsed) / (365.25 * 24 * 3600 * 1000);
  return years < 0 ? 0 : years;
}

export interface FlagInputs {
  ageYears: number | null;
  dailyStreams: number | null;
  stats: SeriesStats;
  popularity: number | null;
  hasRealStreamData: boolean;
}

export function detectFlags(input: FlagInputs, thresholds: EngineThresholds): TrackFlag[] {
  const flags: TrackFlag[] = [];
  const { ageYears, dailyStreams, stats } = input;

  if (!input.hasRealStreamData || stats.days < thresholds.minHistoryDaysForTrend) {
    flags.push("LOW_DATA");
  }

  if (ageYears !== null && ageYears <= thresholds.newReleaseAgeYears) {
    flags.push("NEW_RELEASE");
  }

  if (dailyStreams !== null && dailyStreams <= thresholds.dormantDailyStreams) {
    flags.push("DORMANT");
  }

  if (stats.volatility !== null && stats.volatility >= thresholds.highVolatilityCv) {
    flags.push("HIGH_VOLATILITY");
  }

  // Viral spike: a young track whose last week is far above its 90-day base,
  // or any track with an extreme short-term jump plus high volatility.
  if (stats.sevenDayAverage !== null && stats.ninetyDayAverage !== null && stats.ninetyDayAverage > 0) {
    const ratio = stats.sevenDayAverage / stats.ninetyDayAverage;
    const young = ageYears === null || ageYears < 1.5;
    const volatile = stats.volatility !== null && stats.volatility >= thresholds.highVolatilityCv;
    if (ratio >= thresholds.viralSpikeRatio && (young || volatile)) {
      flags.push("VIRAL_SPIKE");
    }
  }

  // Evergreen: old, still meaningfully streaming, and not in freefall.
  if (
    ageYears !== null &&
    ageYears >= thresholds.evergreenAgeYears &&
    dailyStreams !== null &&
    dailyStreams >= thresholds.meaningfulDailyStreams &&
    (stats.mediumTermTrend === null || stats.mediumTermTrend > -0.25)
  ) {
    flags.push("EVERGREEN");
  }

  if (
    !flags.includes("VIRAL_SPIKE") &&
    stats.shortTermTrend !== null &&
    stats.shortTermTrend > 0.25 &&
    stats.mediumTermTrend !== null &&
    stats.mediumTermTrend > 0.1
  ) {
    flags.push("ACCELERATING");
  }

  const seasonal = detectSeasonality(stats);
  if (seasonal) flags.push("SEASONAL");

  return flags;
}

/**
 * Seasonality needs a multi-year daily series to detect properly. We only have
 * a rolling window here, so we flag the narrow case we *can* justify: a track
 * whose 30-day average is a large multiple of its 90-day average while the
 * 7-day is already rolling over — the shape of a seasonal peak passing.
 * Anything beyond that is reported as insufficient data, not guessed.
 */
function detectSeasonality(stats: SeriesStats): boolean {
  if (stats.thirtyDayAverage === null || stats.ninetyDayAverage === null || stats.sevenDayAverage === null) {
    return false;
  }
  if (stats.ninetyDayAverage <= 0) return false;
  const peakRatio = stats.thirtyDayAverage / stats.ninetyDayAverage;
  const rollingOver = stats.sevenDayAverage < stats.thirtyDayAverage * 0.7;
  return peakRatio > 1.8 && rollingOver;
}

/** Artist-level momentum aggregated from the tracks that have history. */
export function artistMomentum(tracks: CatalogTrack[], thresholds: EngineThresholds): { score: number | null; historyDays: number | null } {
  const weighted: { score: number; weight: number }[] = [];
  let maxDays = 0;

  for (const track of tracks) {
    const stats = computeSeriesStats(track.history?.points);
    maxDays = Math.max(maxDays, stats.days);
    const score = momentumScoreFromStats(stats, thresholds);
    const weight = track.dailyStreams.value ?? 0;
    if (score !== null && weight > 0) weighted.push({ score, weight });
  }

  if (weighted.length === 0) return { score: null, historyDays: maxDays > 0 ? maxDays : null };
  const total = weighted.reduce((a, w) => a + w.weight, 0);
  const score = weighted.reduce((a, w) => a + w.score * w.weight, 0) / total;
  return { score: Math.round(score), historyDays: maxDays > 0 ? maxDays : null };
}

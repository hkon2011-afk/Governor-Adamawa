/**
 * The CatalogValue valuation engine.
 *
 * Pure functions only — no I/O, no framework imports. Give it a catalogue
 * snapshot plus assumptions and it returns a fully-explained valuation. That
 * separation is what lets the engine be unit-tested exhaustively and lets the
 * data layer be swapped without touching a line of the maths.
 *
 * Pipeline
 *   1. Per-track measurement   — age, series statistics, momentum, flags
 *   2. Catalogue aggregation   — streams, concentration, volatility, coverage
 *   3. Scoring                 — momentum, quality, confidence
 *   4. Per-scenario projection — decay curve → streams → revenue waterfall
 *   5. Three methodologies     — DCF, revenue multiple, streaming velocity
 *   6. Hybrid blend            — low / base / high, plus ownership views
 *   7. Explanation             — drivers, risks, methodology audit trail
 */

import { DAYS_PER_YEAR, applyAdvance, grossToRevenue, netToGrossRatio } from "./revenue";
import { buildDecayProfile, clamp, projectionMultipliers, type DecayProfile } from "./decay";
import {
  artistMomentum,
  computeSeriesStats,
  detectFlags,
  momentumLabel,
  momentumScoreFromStats,
  trackAgeYears,
  type SeriesStats,
} from "./momentum";
import { computeConcentration } from "./concentration";
import { discountedCashFlow, hybridValue, multipleForQuality, terminalValue, velocityValue } from "./methods";
import {
  computeConfidence,
  computeQualityScore,
  computeTrackValueScore,
  releaseConsistency,
} from "./scoring";
import type { EngineConfig } from "./config";
import { DEFAULT_ENGINE_CONFIG } from "./config";
import type {
  CatalogSnapshot,
  CatalogTrack,
  MethodologyStep,
  MultiPlatformResult,
  ScenarioName,
  ScenarioResult,
  TrackFlag,
  TrackValuation,
  ValuationAssumptions,
  ValuationDriver,
  ValuationResult,
  YearProjection,
} from "./types";

const SCENARIO_ORDER: ScenarioName[] = ["conservative", "base", "optimistic"];

interface TrackMeasurement {
  track: CatalogTrack;
  ageYears: number | null;
  stats: SeriesStats;
  momentumScore: number | null;
  flags: TrackFlag[];
  dailyStreams: number | null;
  hasRealStreamData: boolean;
}

export interface RunValuationOptions {
  snapshot: CatalogSnapshot;
  assumptions: ValuationAssumptions;
  config?: EngineConfig;
  /** Injected for deterministic tests. */
  now?: Date;
  id?: string;
}

export function runValuation(options: RunValuationOptions): ValuationResult {
  const config = options.config ?? DEFAULT_ENGINE_CONFIG;
  const { snapshot, assumptions } = options;
  const now = options.now ?? new Date();
  const thresholds = config.thresholds;
  const horizon = assumptions.horizonYears;
  const warnings: string[] = [];

  // -------------------------------------------------------------------------
  // 1. Per-track measurement
  // -------------------------------------------------------------------------
  const measurements: TrackMeasurement[] = snapshot.tracks.map((track) => {
    const stats = computeSeriesStats(track.history?.points);
    const ageYears = trackAgeYears(track.releaseDate, now);
    const hasRealStreamData = track.dailyStreams.provenance === "ACTUAL";
    const momentumScore = momentumScoreFromStats(stats, thresholds);
    const dailyStreams =
      track.dailyStreams.value !== null && Number.isFinite(track.dailyStreams.value)
        ? Math.max(0, track.dailyStreams.value)
        : null;
    const flags = detectFlags(
      { ageYears, dailyStreams, stats, popularity: track.popularity.value, hasRealStreamData },
      thresholds,
    );
    return { track, ageYears, stats, momentumScore, flags, dailyStreams, hasRealStreamData };
  });

  const valued = measurements.filter((m) => m.dailyStreams !== null);
  const excludedTrackCount = measurements.length - valued.length;
  if (excludedTrackCount > 0) {
    warnings.push(
      `${excludedTrackCount} of ${measurements.length} tracks produced no usable stream figure and are excluded from the valuation.`,
    );
  }

  // -------------------------------------------------------------------------
  // 2. Catalogue aggregation
  // -------------------------------------------------------------------------
  const totalDailyStreams = valued.reduce((a, m) => a + (m.dailyStreams ?? 0), 0);
  const coverage = measurements.length === 0 ? 0 : valued.length / measurements.length;

  const streamWeight = (m: TrackMeasurement) => (totalDailyStreams > 0 ? (m.dailyStreams ?? 0) / totalDailyStreams : 0);

  const actualDataShare =
    totalDailyStreams > 0
      ? valued.filter((m) => m.hasRealStreamData).reduce((a, m) => a + streamWeight(m), 0)
      : valued.length > 0
        ? valued.filter((m) => m.hasRealStreamData).length / valued.length
        : 0;

  const volatilityContributors = valued.filter((m) => m.stats.volatility !== null);
  const meanVolatility =
    volatilityContributors.length === 0
      ? null
      : weightedMean(
          volatilityContributors.map((m) => ({ value: m.stats.volatility as number, weight: Math.max(streamWeight(m), 1e-9) })),
        );

  const evergreenStreamShare =
    totalDailyStreams > 0
      ? valued.filter((m) => m.flags.includes("EVERGREEN")).reduce((a, m) => a + streamWeight(m), 0)
      : null;

  const spikeShare =
    totalDailyStreams > 0
      ? valued.filter((m) => m.flags.includes("VIRAL_SPIKE")).reduce((a, m) => a + streamWeight(m), 0)
      : 0;

  const concentration = computeConcentration({ streams: measurements.map((m) => m.dailyStreams) }, thresholds);

  const releaseYears = measurements
    .map((m) => (m.track.releaseDate ? Number(m.track.releaseDate.slice(0, 4)) : NaN))
    .filter((y) => Number.isFinite(y));
  const releaseDateCoverage = measurements.length === 0 ? 0 : releaseYears.length / measurements.length;
  const consistency = releaseConsistency(releaseYears);

  const artistMom = artistMomentum(snapshot.tracks, thresholds);

  // -------------------------------------------------------------------------
  // 3. Scoring (quality needs a revenue figure, so compute base revenue first)
  // -------------------------------------------------------------------------
  const baseScenario = assumptions.scenarios.base;
  const annualStreamsRunRate = totalDailyStreams * DAYS_PER_YEAR;
  const annualGrossRunRate = annualStreamsRunRate * baseScenario.revenuePerStream;

  const historyDays = artistMom.historyDays;
  const dataQuality = clamp(
    actualDataShare * 0.7 + (historyDays === null ? 0 : Math.min(1, historyDays / 180)) * 0.3,
    0,
    1,
  );

  const quality = computeQualityScore({
    annualGrossRevenue: valued.length > 0 ? annualGrossRunRate : null,
    concentration,
    momentumScore: artistMom.score,
    meanVolatility,
    evergreenStreamShare,
    depth: measurements.length > 0 ? (concentration.meaningfulTrackPercent ?? null) : null,
    releaseConsistency: consistency,
    dataQuality,
    weights: assumptions.qualityWeights,
  });

  const confidence = computeConfidence({
    actualDataShare,
    historyDays,
    coverage,
    meanVolatility,
    spikeShare,
    catalogSize: measurements.length,
    releaseDateCoverage,
    thresholds,
    containsMockData: snapshot.containsMockData,
  });

  // -------------------------------------------------------------------------
  // 4-6. Scenarios
  // -------------------------------------------------------------------------
  const scenarios = {} as Record<ScenarioName, ScenarioResult>;
  /** Per-scenario, per-track present value of net cash flows. */
  const trackPvByScenario: Record<ScenarioName, number[]> = {
    conservative: [],
    base: [],
    optimistic: [],
  };
  /** Base-scenario per-track detail retained for the song table. */
  let baseTrackDetail: TrackScenarioDetail[] = [];

  for (const name of SCENARIO_ORDER) {
    const scenario = assumptions.scenarios[name];
    const details = measurements.map((m) =>
      projectTrack(m, scenario, assumptions, horizon, artistMom.score),
    );

    const catalogueProjection: YearProjection[] = [];
    for (let y = 0; y < horizon; y++) {
      const streams = details.reduce((a, d) => a + (d.projection[y]?.streams ?? 0), 0);
      const gross = details.reduce((a, d) => a + (d.projection[y]?.grossRevenue ?? 0), 0);
      const net = details.reduce((a, d) => a + (d.projection[y]?.netRevenue ?? 0), 0);
      const factor = 1 / Math.pow(1 + scenario.discountRate, y + 0.5);
      catalogueProjection.push({
        year: y + 1,
        label: String(now.getFullYear() + y + 1),
        streams,
        grossRevenue: gross,
        netRevenue: net,
        discountFactor: factor,
        presentValue: net * factor,
      });
    }

    const netCashFlows = catalogueProjection.map((p) => p.netRevenue);
    const { pv } = discountedCashFlow(netCashFlows, scenario.discountRate);
    const tv = terminalValue(
      netCashFlows[netCashFlows.length - 1] ?? 0,
      scenario.discountRate,
      assumptions.terminalDeclineRate,
      horizon,
      assumptions.includeTerminalValue,
    );
    const dcfValue = pv + tv;

    const { multiple } = multipleForQuality(quality.score, assumptions.multipleBands, scenario.multipleAdjustment);
    const annualStreams = details.reduce((a, d) => a + d.annualStreams, 0);
    const annualGross = annualStreams * scenario.revenuePerStream;
    const annualNet = grossToRevenue(annualGross, assumptions.ownership).net;
    const multipleValue = annualNet * multiple;
    const velValue = velocityValue(catalogueProjection, multiple, artistMom.score);

    const { value: hybrid, methods } = hybridValue({
      dcfValue,
      multipleValue,
      velocityValue: velValue,
      weights: assumptions.hybridWeights,
    });

    methods[0].inputs = {
      "Discount rate": `${(scenario.discountRate * 100).toFixed(1)}%`,
      Horizon: `${horizon} years`,
      "PV of explicit years": round(pv),
      "Residual value": assumptions.includeTerminalValue ? round(tv) : "excluded",
    };
    methods[1].inputs = {
      "Annualised net revenue": round(annualNet),
      "Applied multiple": `${multiple.toFixed(2)}×`,
      "Quality score": quality.score === null ? "n/a" : `${quality.score}/100`,
    };
    methods[2].inputs = {
      "Year 1 net revenue": round(catalogueProjection[0]?.netRevenue ?? 0),
      "Base multiple": `${multiple.toFixed(2)}×`,
      "Momentum tilt": artistMom.score === null ? "none (no history)" : `${(((artistMom.score - 50) / 50) * 25).toFixed(1)}%`,
    };

    const tenYearGross = catalogueProjection.reduce((a, p) => a + p.grossRevenue, 0);
    const tenYearNet = catalogueProjection.reduce((a, p) => a + p.netRevenue, 0);

    scenarios[name] = {
      scenario: name,
      assumptions: scenario,
      annualStreams,
      annualGrossRevenue: annualGross,
      annualNetRevenue: annualNet,
      tenYearGrossRevenue: tenYearGross,
      tenYearNetRevenue: tenYearNet,
      discountedValue: dcfValue,
      terminalValue: tv,
      multipleValue,
      velocityValue: velValue,
      appliedMultiple: multiple,
      hybridValue: hybrid,
      methods,
      projection: catalogueProjection,
    };

    trackPvByScenario[name] = details.map((d) => d.presentValue);
    if (name === "base") baseTrackDetail = details;
  }

  // The hybrid blends three methods, so the sum of per-track DCFs will not equal
  // the catalogue hybrid. Track values are therefore allocated pro-rata by each
  // track's share of catalogue present value — this keeps the song table adding
  // up to the headline instead of quietly disagreeing with it.
  const allocate = (name: ScenarioName): number[] => {
    const pvs = trackPvByScenario[name];
    const total = pvs.reduce((a, b) => a + b, 0);
    const target = scenarios[name].hybridValue;
    if (total <= 0) return pvs.map(() => 0);
    return pvs.map((pv) => (pv / total) * target);
  };
  const allocatedLow = allocate("conservative");
  const allocatedBase = allocate("base");
  const allocatedHigh = allocate("optimistic");

  // -------------------------------------------------------------------------
  // Track valuations for the UI
  // -------------------------------------------------------------------------
  const maxTrackValue = allocatedBase.length > 0 ? Math.max(...allocatedBase) : null;

  const tracks: TrackValuation[] = measurements.map((m, i) => {
    const detail = baseTrackDetail[i];
    const daily = m.dailyStreams;
    const value = daily === null ? null : allocatedBase[i];
    const flags = m.flags;

    return {
      trackId: m.track.spotifyId,
      name: m.track.name,
      releaseDate: m.track.releaseDate,
      ageYears: m.ageYears,
      popularity: m.track.popularity.value,
      streamsProvenance: m.track.dailyStreams.provenance,
      dailyStreams: daily,
      sevenDayAverage: m.stats.sevenDayAverage,
      thirtyDayAverage: m.stats.thirtyDayAverage,
      ninetyDayAverage: m.stats.ninetyDayAverage,
      monthlyStreams: daily === null ? null : (daily * DAYS_PER_YEAR) / 12,
      annualStreams: daily === null ? null : detail.annualStreams,
      fiveYearStreams: daily === null ? null : sumField(detail.projection.slice(0, 5), "streams"),
      tenYearStreams: daily === null ? null : sumField(detail.projection, "streams"),
      annualGrossRevenue: daily === null ? null : detail.projection[0]?.grossRevenue ?? 0,
      annualNetRevenue: daily === null ? null : detail.projection[0]?.netRevenue ?? 0,
      tenYearGrossRevenue: daily === null ? null : sumField(detail.projection, "grossRevenue"),
      tenYearNetRevenue: daily === null ? null : sumField(detail.projection, "netRevenue"),
      valueBase: value,
      valueLow: daily === null ? null : allocatedLow[i],
      valueHigh: daily === null ? null : allocatedHigh[i],
      momentumScore: m.momentumScore,
      momentumLabel: momentumLabel(m.momentumScore),
      valueScore: computeTrackValueScore({
        value,
        maxValue: maxTrackValue,
        momentumScore: m.momentumScore,
        ageYears: m.ageYears,
        flags,
        provenance: m.track.dailyStreams.provenance,
      }),
      confidence: trackConfidence(m, confidence.score ?? 0),
      streamShare: daily === null || totalDailyStreams <= 0 ? null : daily / totalDailyStreams,
      flags,
      decayProfile: {
        exponent: detail.profile.exponent,
        timescale: detail.profile.timescale,
        floor: detail.profile.floor,
        growthOverlay: detail.profile.growthOverlay,
      },
      projection: detail.projection,
      recentSeries: (m.track.history?.points ?? []).slice(-30).map((p) => p.streams),
    };
  });

  // Catalogue-level observed daily series for the trend chart.
  const seriesByDate = new Map<string, number>();
  let dailySeriesTrackCount = 0;
  for (const m of measurements) {
    const points = m.track.history?.points;
    if (!points || points.length === 0) continue;
    dailySeriesTrackCount++;
    for (const p of points) seriesByDate.set(p.date, (seriesByDate.get(p.date) ?? 0) + p.streams);
  }
  const dailySeries = [...seriesByDate.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, streams]) => ({ date, streams }));

  // -------------------------------------------------------------------------
  // Ownership views
  // -------------------------------------------------------------------------
  const netRatio = netToGrossRatio(assumptions.ownership);
  const toGross = (netValue: number) => (netRatio > 0 ? netValue / netRatio : 0);

  const netValues = {
    low: scenarios.conservative.hybridValue,
    base: scenarios.base.hybridValue,
    high: scenarios.optimistic.hybridValue,
  };
  const grossValues = {
    low: toGross(netValues.low),
    base: toGross(netValues.base),
    high: toGross(netValues.high),
  };
  const masterValues = scaleRange(grossValues, assumptions.ownership.masterRevenueShare);
  const publishingValues = scaleRange(grossValues, assumptions.ownership.publishingRevenueShare);
  const ownerValues = {
    low: applyAdvance(netValues.low, assumptions.ownership.unrecoupedAdvance),
    base: applyAdvance(netValues.base, assumptions.ownership.unrecoupedAdvance),
    high: applyAdvance(netValues.high, assumptions.ownership.unrecoupedAdvance),
  };

  // -------------------------------------------------------------------------
  // Multi-platform
  // -------------------------------------------------------------------------
  const multiPlatform = buildMultiPlatform(assumptions, scenarios.base, ownerValues, netRatio);

  // -------------------------------------------------------------------------
  // Drivers, risks, methodology
  // -------------------------------------------------------------------------
  const { drivers, risks } = buildDriversAndRisks({
    measurements,
    valued,
    totalDailyStreams,
    concentration,
    momentumScore: artistMom.score,
    historyDays,
    actualDataShare,
    evergreenStreamShare,
    spikeShare,
    meanVolatility,
    quality: quality.score,
    scenarios,
    coverage,
    consistency,
    containsMockData: snapshot.containsMockData,
    thresholds,
  });

  const methodology = buildMethodology({
    totalDailyStreams,
    assumptions,
    scenarios,
    quality: quality.score,
    netRatio,
    horizon,
    ownerValues,
  });

  if (snapshot.containsMockData) {
    warnings.push(
      "This valuation includes synthetic development data. It is for testing the application only and must not be used as a real valuation.",
    );
  }
  if (actualDataShare < 0.5) {
    warnings.push(
      "Stream figures are modelled from Spotify's popularity index rather than observed stream counts. Connect a licensed streaming-data provider or upload a Spotify for Artists export to raise confidence.",
    );
  }
  if (concentration.top1Percent !== null && concentration.top1Percent > 0.6) {
    warnings.push(
      `${(concentration.top1Percent * 100).toFixed(0)}% of catalogue streams come from a single track, which materially increases risk.`,
    );
  }

  return {
    id: options.id ?? cryptoRandomId(),
    createdAt: now.toISOString(),
    artist: snapshot.artist,
    catalogSize: measurements.length,
    excludedTrackCount,
    headline: {
      low: ownerValues.low,
      base: ownerValues.base,
      high: ownerValues.high,
      confidence: confidence.score ?? 0,
      currency: "USD",
    },
    grossCatalogValue: grossValues,
    masterRightsValue: masterValues,
    publishingRightsValue: publishingValues,
    ownerEconomicInterest: ownerValues,
    revenue: {
      dailyGross: valued.length === 0 ? null : (scenarios.base.annualGrossRevenue / DAYS_PER_YEAR),
      monthlyGross: valued.length === 0 ? null : scenarios.base.annualGrossRevenue / 12,
      annualGross: valued.length === 0 ? null : scenarios.base.annualGrossRevenue,
      annualNet: valued.length === 0 ? null : scenarios.base.annualNetRevenue,
      tenYearGross: valued.length === 0 ? null : scenarios.base.tenYearGrossRevenue,
      tenYearNet: valued.length === 0 ? null : scenarios.base.tenYearNetRevenue,
    },
    streams: {
      daily: valued.length === 0 ? null : totalDailyStreams,
      dailyProvenance: actualDataShare >= 0.5 ? "ACTUAL" : valued.length === 0 ? "UNAVAILABLE" : "ESTIMATED",
      monthly: valued.length === 0 ? null : (totalDailyStreams * DAYS_PER_YEAR) / 12,
      annual: valued.length === 0 ? null : scenarios.base.annualStreams,
      tenYear: valued.length === 0 ? null : sumField(scenarios.base.projection, "streams"),
      coverage,
    },
    scenarios,
    tracks,
    concentration,
    momentum: {
      ...buildMomentumScoreResult(artistMom.score, historyDays, valued.length),
      label: momentumLabel(artistMom.score),
      historyDays,
    },
    quality,
    confidence,
    drivers,
    risks,
    assumptions,
    sources: snapshot.sources,
    multiPlatform,
    methodology,
    warnings,
    containsMockData: snapshot.containsMockData,
    ageDistribution: buildAgeDistribution(measurements, totalDailyStreams),
    dailySeries,
    dailySeriesTrackCount,
  };
}

// ---------------------------------------------------------------------------
// Track projection
// ---------------------------------------------------------------------------

interface TrackScenarioDetail {
  annualStreams: number;
  projection: YearProjection[];
  presentValue: number;
  profile: DecayProfile;
}

function projectTrack(
  m: TrackMeasurement,
  scenario: ValuationAssumptions["scenarios"][ScenarioName],
  assumptions: ValuationAssumptions,
  horizon: number,
  artistMomentumScore: number | null,
): TrackScenarioDetail {
  const empty: TrackScenarioDetail = {
    annualStreams: 0,
    projection: emptyProjection(horizon),
    presentValue: 0,
    profile: { exponent: 0, timescale: 1, floor: 0, growthOverlay: 0, baselineAdjustment: 1, overlayHalfLifeYears: 1.5 },
  };
  if (m.dailyStreams === null) return empty;

  const profile = buildDecayProfile(
    {
      ageYears: m.ageYears,
      momentumScore: m.momentumScore,
      volatility: m.stats.volatility,
      flags: m.flags,
      artistMomentum: artistMomentumScore,
    },
    scenario,
  );

  // Prefer the 30-day average as the run-rate baseline when we have one: it is
  // far more robust than a single day's figure. Fall back to 7-day, then to the
  // point estimate.
  const baselineDaily =
    m.stats.thirtyDayAverage ?? m.stats.sevenDayAverage ?? m.dailyStreams;
  const adjustedDaily = baselineDaily * profile.baselineAdjustment;
  const annualRunRate = adjustedDaily * DAYS_PER_YEAR;

  const multipliers = projectionMultipliers(profile, m.ageYears, horizon);
  const projection: YearProjection[] = multipliers.map((mult, i) => {
    const streams = annualRunRate * mult;
    const gross = streams * scenario.revenuePerStream;
    const net = grossToRevenue(gross, assumptions.ownership).net;
    const factor = 1 / Math.pow(1 + scenario.discountRate, i + 0.5);
    return {
      year: i + 1,
      label: `Y${i + 1}`,
      streams,
      grossRevenue: gross,
      netRevenue: net,
      discountFactor: factor,
      presentValue: net * factor,
    };
  });

  const pv = projection.reduce((a, p) => a + p.presentValue, 0);
  const tv = terminalValue(
    projection[projection.length - 1]?.netRevenue ?? 0,
    scenario.discountRate,
    assumptions.terminalDeclineRate,
    horizon,
    assumptions.includeTerminalValue,
  );

  return { annualStreams: annualRunRate, projection, presentValue: pv + tv, profile };
}

function emptyProjection(horizon: number): YearProjection[] {
  return Array.from({ length: horizon }, (_, i) => ({
    year: i + 1,
    label: `Y${i + 1}`,
    streams: 0,
    grossRevenue: 0,
    netRevenue: 0,
    discountFactor: 1,
    presentValue: 0,
  }));
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function sumField(projection: YearProjection[], field: keyof YearProjection): number {
  return projection.reduce((a, p) => a + (p[field] as number), 0);
}

function weightedMean(items: { value: number; weight: number }[]): number | null {
  const total = items.reduce((a, i) => a + i.weight, 0);
  if (total <= 0) return null;
  return items.reduce((a, i) => a + i.value * i.weight, 0) / total;
}

function scaleRange(range: { low: number; base: number; high: number }, factor: number) {
  return { low: range.low * factor, base: range.base * factor, high: range.high * factor };
}

function round(v: number): number {
  return Math.round(v * 100) / 100;
}

function trackConfidence(m: TrackMeasurement, catalogueConfidence: number): number {
  let c = catalogueConfidence;
  if (!m.hasRealStreamData) c = Math.min(c, 42);
  if (m.stats.days === 0) c -= 8;
  if (m.flags.includes("VIRAL_SPIKE")) c -= 18;
  if (m.flags.includes("HIGH_VOLATILITY")) c -= 8;
  if (m.flags.includes("NEW_RELEASE")) c -= 10;
  if (m.ageYears === null) c -= 6;
  if (m.flags.includes("EVERGREEN")) c += 6;
  return Math.round(clamp(c, 1, 95));
}

function buildMomentumScoreResult(score: number | null, historyDays: number | null, valuedCount: number) {
  return {
    score,
    breakdown: [
      {
        key: "trend",
        label: "Stream trend",
        score,
        weight: 1,
        detail:
          score === null
            ? "No historical daily-stream series is available, so momentum cannot be measured. The Spotify Web API does not publish stream counts or their history — connect a licensed streaming-data provider or upload a Spotify for Artists export."
            : `Stream-weighted 7-day, 30-day and 90-day trends across ${valuedCount} tracks, using ${historyDays} days of history.`,
      },
    ],
    unavailable: score === null ? ["Stream trend"] : [],
  };
}

function buildAgeDistribution(measurements: TrackMeasurement[], totalDaily: number) {
  const buckets: { bucket: string; min: number; max: number }[] = [
    { bucket: "< 1 yr", min: 0, max: 1 },
    { bucket: "1-2 yrs", min: 1, max: 2 },
    { bucket: "2-3 yrs", min: 2, max: 3 },
    { bucket: "3-5 yrs", min: 3, max: 5 },
    { bucket: "5-10 yrs", min: 5, max: 10 },
    { bucket: "10+ yrs", min: 10, max: Infinity },
  ];

  const out = buckets.map((b) => {
    const inBucket = measurements.filter((m) => m.ageYears !== null && m.ageYears >= b.min && m.ageYears < b.max);
    const streams = inBucket.reduce((a, m) => a + (m.dailyStreams ?? 0), 0);
    return {
      bucket: b.bucket,
      trackCount: inBucket.length,
      streamShare: totalDaily > 0 ? streams / totalDaily : null,
    };
  });

  const undated = measurements.filter((m) => m.ageYears === null);
  if (undated.length > 0) {
    out.push({
      bucket: "Unknown",
      trackCount: undated.length,
      streamShare: totalDaily > 0 ? undated.reduce((a, m) => a + (m.dailyStreams ?? 0), 0) / totalDaily : null,
    });
  }
  return out;
}

function buildMultiPlatform(
  assumptions: ValuationAssumptions,
  base: ScenarioResult,
  ownerValues: { low: number; base: number; high: number },
  netRatio: number,
): MultiPlatformResult | null {
  const dsp = assumptions.otherDsp;
  const entries = Object.values(dsp).filter((v): v is number => v !== null && v > 0);
  if (entries.length === 0) return null;

  const otherMonthlyGross = entries.reduce((a, b) => a + b, 0);
  const spotifyMonthlyGross = base.annualGrossRevenue / 12;
  const totalMonthlyGross = spotifyMonthlyGross + otherMonthlyGross;
  const ratio = spotifyMonthlyGross > 0 ? totalMonthlyGross / spotifyMonthlyGross : 1;

  return {
    inputs: dsp,
    spotifyMonthlyGross: spotifyMonthlyGross > 0 ? spotifyMonthlyGross : null,
    otherMonthlyGross,
    totalMonthlyGross,
    totalAnnualGross: totalMonthlyGross * 12,
    spotifyShareOfTotal: totalMonthlyGross > 0 ? spotifyMonthlyGross / totalMonthlyGross : null,
    value: {
      low: ownerValues.low * ratio,
      base: ownerValues.base * ratio,
      high: ownerValues.high * ratio,
    },
    note:
      "Other-platform revenue is scaled onto the Spotify projection because no independent decay data exists for those platforms. It assumes the non-Spotify revenue follows the same trajectory as the Spotify catalogue, which is an approximation. The ownership waterfall applied to Spotify revenue " +
      `(retaining ${(netRatio * 100).toFixed(0)}% of gross) is assumed to apply to the other platforms too.`,
  };
}

interface DriverInput {
  measurements: TrackMeasurement[];
  valued: TrackMeasurement[];
  totalDailyStreams: number;
  concentration: ReturnType<typeof computeConcentration>;
  momentumScore: number | null;
  historyDays: number | null;
  actualDataShare: number;
  evergreenStreamShare: number | null;
  spikeShare: number;
  meanVolatility: number | null;
  quality: number | null;
  scenarios: Record<ScenarioName, ScenarioResult>;
  coverage: number;
  consistency: number | null;
  containsMockData: boolean;
  thresholds: EngineConfig["thresholds"];
}

function buildDriversAndRisks(input: DriverInput): { drivers: ValuationDriver[]; risks: ValuationDriver[] } {
  const drivers: ValuationDriver[] = [];
  const risks: ValuationDriver[] = [];
  const fmtInt = (v: number) => Math.round(v).toLocaleString("en-US");
  const fmtPct = (v: number) => `${(v * 100).toFixed(0)}%`;

  const annualStreams = input.scenarios.base.annualStreams;
  if (annualStreams > 0) {
    drivers.push({
      label: `${formatCompact(annualStreams)} projected annual streams`,
      detail: `The catalogue is currently running at ${fmtInt(input.totalDailyStreams)} streams per day across ${input.valued.length} tracks.`,
      impact: "positive",
      magnitude: annualStreams > 10_000_000 ? 3 : annualStreams > 1_000_000 ? 2 : 1,
    });
  }

  if (input.momentumScore !== null && input.momentumScore >= 60) {
    drivers.push({
      label: `Momentum score of ${input.momentumScore}/100`,
      detail: "Recent 7-day and 30-day trends are running ahead of the longer-term baseline.",
      impact: "positive",
      magnitude: input.momentumScore >= 80 ? 3 : 2,
    });
  } else if (input.momentumScore !== null && input.momentumScore < 40) {
    risks.push({
      label: `Momentum score of ${input.momentumScore}/100`,
      detail: "Recent streaming is running behind the longer-term baseline, so future revenue is projected to decline faster.",
      impact: "negative",
      magnitude: input.momentumScore < 25 ? 3 : 2,
    });
  }

  const c = input.concentration;
  if (c.diversificationScore !== null && c.diversificationScore >= 60) {
    drivers.push({
      label: `Diversification score of ${c.diversificationScore}/100`,
      detail: `Streams are spread across an effective ${c.effectiveTrackCount?.toFixed(1)} tracks; the top track is ${fmtPct(c.top1Percent ?? 0)} of the total.`,
      impact: "positive",
      magnitude: 2,
    });
  }
  if (c.top1Percent !== null && c.top1Percent > 0.5) {
    risks.push({
      label: `${fmtPct(c.top1Percent)} of streams come from one track`,
      detail: "Heavy single-track dependence means the whole valuation moves with one song's performance.",
      impact: "negative",
      magnitude: c.top1Percent > 0.75 ? 3 : 2,
    });
  }

  if (input.evergreenStreamShare !== null && input.evergreenStreamShare > 0.3) {
    drivers.push({
      label: `${fmtPct(input.evergreenStreamShare)} of streams from evergreen tracks`,
      detail: "Catalogue that has held demand for years is projected on a slower decay curve and carries a higher multiple.",
      impact: "positive",
      magnitude: input.evergreenStreamShare > 0.6 ? 3 : 2,
    });
  }

  if (input.meanVolatility !== null && input.meanVolatility < 0.25) {
    drivers.push({
      label: "Low streaming volatility",
      detail: `Coefficient of variation of ${input.meanVolatility.toFixed(2)} across the daily series — a stable, predictable income stream.`,
      impact: "positive",
      magnitude: 1,
    });
  } else if (input.meanVolatility !== null && input.meanVolatility >= input.thresholds.highVolatilityCv) {
    risks.push({
      label: "High streaming volatility",
      detail: `Coefficient of variation of ${input.meanVolatility.toFixed(2)} makes the forward run rate harder to rely on.`,
      impact: "negative",
      magnitude: 2,
    });
  }

  const meaningful = c.meaningfulTrackCount ?? 0;
  if (meaningful >= 4) {
    drivers.push({
      label: `${meaningful} tracks generating meaningful recurring revenue`,
      detail: `${meaningful} of ${input.measurements.length} tracks clear the ${input.thresholds.meaningfulDailyStreams} streams/day threshold.`,
      impact: "positive",
      magnitude: meaningful >= 10 ? 3 : 2,
    });
  } else if (input.measurements.length > 0) {
    risks.push({
      label: `Only ${meaningful} track${meaningful === 1 ? "" : "s"} generating meaningful revenue`,
      detail: "A shallow revenue base leaves little to fall back on if the lead tracks decline.",
      impact: "negative",
      magnitude: 2,
    });
  }

  if (input.consistency !== null && input.consistency > 0.6) {
    drivers.push({
      label: "Consistent release history",
      detail: "Regular releases across the catalogue's active years support continued listener acquisition.",
      impact: "positive",
      magnitude: 1,
    });
  }

  if (input.spikeShare > 0.15) {
    risks.push({
      label: `${fmtPct(input.spikeShare)} of streams show spike-like behaviour`,
      detail: "Short-lived virality is normalised towards a sustainable baseline rather than projected forward, and it reduces confidence.",
      impact: "negative",
      magnitude: input.spikeShare > 0.4 ? 3 : 2,
    });
  }

  if (input.actualDataShare < 0.5) {
    risks.push({
      label: "Stream counts are modelled, not observed",
      detail:
        "The Spotify Web API does not publish stream counts. These figures are derived from the popularity index and carry wide error bars, which caps the confidence score.",
      impact: "negative",
      magnitude: 3,
    });
  }

  if (input.historyDays === null) {
    risks.push({
      label: "No historical streaming data",
      detail: "Without a daily time series, trend, volatility and momentum cannot be verified and are reported as insufficient data.",
      impact: "negative",
      magnitude: 3,
    });
  } else if (input.historyDays < 90) {
    risks.push({
      label: `Only ${input.historyDays} days of history`,
      detail: "Short histories make it hard to distinguish a durable trend from noise.",
      impact: "negative",
      magnitude: 2,
    });
  }

  if (input.coverage < 0.9 && input.measurements.length > 0) {
    risks.push({
      label: `${fmtPct(1 - input.coverage)} of the catalogue has no usable stream figure`,
      detail: "Those tracks are excluded entirely, so the valuation may understate the catalogue.",
      impact: "negative",
      magnitude: 2,
    });
  }

  const oldDeclining = input.valued.filter(
    (m) => (m.ageYears ?? 0) > 8 && (m.stats.mediumTermTrend ?? 0) < -0.2,
  );
  if (oldDeclining.length > 0 && oldDeclining.length / Math.max(1, input.valued.length) > 0.3) {
    risks.push({
      label: "Ageing catalogue with declining demand",
      detail: `${oldDeclining.length} tracks are over eight years old and still trending down.`,
      impact: "negative",
      magnitude: 2,
    });
  }

  const seasonal = input.valued.filter((m) => m.flags.includes("SEASONAL"));
  if (seasonal.length > 0) {
    risks.push({
      label: `${seasonal.length} track${seasonal.length === 1 ? "" : "s"} show seasonal patterns`,
      detail: "Seasonal revenue concentrates into part of the year and the current run rate may not represent the annual average.",
      impact: "negative",
      magnitude: 1,
    });
  }

  if (input.containsMockData) {
    risks.push({
      label: "Synthetic development data in use",
      detail: "This valuation was produced from mock data for testing purposes and carries no real-world meaning.",
      impact: "negative",
      magnitude: 3,
    });
  }

  return { drivers, risks };
}

interface MethodologyInput {
  totalDailyStreams: number;
  assumptions: ValuationAssumptions;
  scenarios: Record<ScenarioName, ScenarioResult>;
  quality: number | null;
  netRatio: number;
  horizon: number;
  ownerValues: { low: number; base: number; high: number };
}

function buildMethodology(input: MethodologyInput): MethodologyStep[] {
  const base = input.scenarios.base;
  const usd = (v: number) => `$${Math.round(v).toLocaleString("en-US")}`;
  const num = (v: number) => Math.round(v).toLocaleString("en-US");
  const o = input.assumptions.ownership;

  return [
    {
      step: 1,
      title: "Daily streams → daily gross revenue",
      formula: "baselineDailyStreams × revenuePerStream = dailyGrossRevenue",
      inputs: [
        { label: "Latest observed daily streams", value: num(input.totalDailyStreams) },
        { label: "Baseline used for projection", value: num(base.annualStreams / DAYS_PER_YEAR) },
        { label: "Revenue per stream (base)", value: `$${base.assumptions.revenuePerStream.toFixed(5)}` },
      ],
      output: { label: "Daily gross revenue", value: usd(base.annualGrossRevenue / DAYS_PER_YEAR) },
      note:
        "Where a daily series exists, the projection baseline is that track's 30-day average rather than its latest single day, because one day's figure is far too noisy to annualise — which is why the two stream figures above can differ. Tracks flagged as a viral spike are additionally normalised towards a sustainable rate. Revenue per stream is a configurable assumption, not a Spotify rate card: Spotify pays a pro-rata share of a revenue pool, and realised rates vary by territory, subscription mix and contract.",
    },
    {
      step: 2,
      title: "Gross revenue → owner's net revenue",
      formula:
        "gross × masterShare × (1 − distribution) × masterOwnership + gross × publishingShare × (1 − adminFee) × publishingOwnership − management",
      inputs: [
        { label: "Master / publishing split", value: `${pctStr(o.masterRevenueShare)} / ${pctStr(o.publishingRevenueShare)}` },
        { label: "Master ownership", value: pctStr(o.masterOwnership) },
        { label: "Publishing ownership", value: pctStr(o.publishingOwnership) },
        { label: "Distribution commission", value: pctStr(o.distributionCommission) },
        { label: "Publishing admin fee", value: pctStr(o.publishingAdminFee) },
        { label: "Management commission", value: pctStr(o.managementCommission) },
      ],
      output: { label: "Share of gross retained", value: pctStr(input.netRatio) },
    },
    {
      step: 3,
      title: "Annualise and project across the horizon",
      formula: "annualRunRate × R(age + y) / R(age) × growthOverlay(y) = streams in year y",
      inputs: [
        { label: "Annualised streams (run rate)", value: num(base.annualStreams) },
        { label: "Retention curve", value: "R(a) = floor + (1 − floor) · (1 + a/τ)^(−β)" },
        { label: "β / τ / floor (base)", value: `${base.assumptions.decayExponent} / ${base.assumptions.decayTimescale} / ${base.assumptions.evergreenFloor}` },
        { label: "Horizon", value: `${input.horizon} years` },
      ],
      output: { label: `${input.horizon}-year net revenue (undiscounted)`, value: usd(base.tenYearNetRevenue) },
      note: "The curve is applied per track using that track's own age, momentum and flags — a growing catalogue is not projected with the same decay as a declining one.",
    },
    {
      step: 4,
      title: "Method A — discount future cash flows",
      formula: "PV = Σ netRevenue(y) / (1 + r)^(y − 0.5)",
      inputs: [
        { label: "Discount rate (base)", value: pctStr(base.assumptions.discountRate) },
        { label: "Residual value beyond horizon", value: input.assumptions.includeTerminalValue ? usd(base.terminalValue) : "Excluded" },
      ],
      output: { label: "DCF value", value: usd(base.discountedValue) },
    },
    {
      step: 5,
      title: "Method B — revenue multiple",
      formula: "annualisedNetRevenue × qualityMultiple",
      inputs: [
        { label: "Annualised net revenue", value: usd(base.annualNetRevenue) },
        { label: "Catalogue quality score", value: input.quality === null ? "Insufficient data" : `${input.quality}/100` },
        { label: "Applied multiple", value: `${base.appliedMultiple.toFixed(2)}×` },
      ],
      output: { label: "Multiple value", value: usd(base.multipleValue) },
      note: "Multiples are illustrative modelling assumptions for catalogues of a given quality, not observed transaction comparables.",
    },
    {
      step: 6,
      title: "Method C — streaming velocity",
      formula: "year1NetRevenue × qualityMultiple × (1 + momentumTilt)",
      inputs: [
        { label: "Year 1 net revenue", value: usd(base.projection[0]?.netRevenue ?? 0) },
        { label: "Applied multiple", value: `${base.appliedMultiple.toFixed(2)}×` },
      ],
      output: { label: "Velocity value", value: usd(base.velocityValue) },
    },
    {
      step: 7,
      title: "Hybrid blend",
      formula: "value = wDCF·DCF + wMultiple·Multiple + wVelocity·Velocity",
      inputs: [
        { label: "Weights", value: `${pctStr(normalisedWeight(input.assumptions.hybridWeights, "dcf"))} DCF / ${pctStr(normalisedWeight(input.assumptions.hybridWeights, "multiple"))} multiple / ${pctStr(normalisedWeight(input.assumptions.hybridWeights, "velocity"))} velocity` },
        { label: "DCF", value: usd(base.discountedValue) },
        { label: "Multiple", value: usd(base.multipleValue) },
        { label: "Velocity", value: usd(base.velocityValue) },
      ],
      output: { label: "Base-case value", value: usd(base.hybridValue) },
    },
    {
      step: 8,
      title: "Range from the three scenarios",
      formula: "low = conservative hybrid, base = base hybrid, high = optimistic hybrid",
      inputs: [
        { label: "Conservative", value: usd(input.scenarios.conservative.hybridValue) },
        { label: "Base", value: usd(input.scenarios.base.hybridValue) },
        { label: "Optimistic", value: usd(input.scenarios.optimistic.hybridValue) },
        { label: "Less unrecouped advance", value: usd(input.assumptions.ownership.unrecoupedAdvance) },
      ],
      output: {
        label: "Estimated economic interest",
        value: `${usd(input.ownerValues.low)} – ${usd(input.ownerValues.high)}`,
      },
    },
  ];
}

function normalisedWeight(w: { dcf: number; multiple: number; velocity: number }, key: keyof typeof w): number {
  const total = w.dcf + w.multiple + w.velocity;
  return total > 0 ? w[key] / total : 1 / 3;
}

function pctStr(v: number): string {
  return `${(v * 100).toFixed(1)}%`;
}

export function formatCompact(value: number): string {
  const abs = Math.abs(value);
  if (abs >= 1e9) return `${(value / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `${(value / 1e6).toFixed(2)}M`;
  if (abs >= 1e3) return `${(value / 1e3).toFixed(1)}K`;
  return String(Math.round(value));
}

function cryptoRandomId(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") return globalThis.crypto.randomUUID();
  return `val_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

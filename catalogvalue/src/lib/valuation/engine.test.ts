import { describe, expect, it } from "vitest";
import { runValuation } from "./engine";
import { DEFAULT_ENGINE_CONFIG, defaultAssumptions } from "./config";
import { grossToRevenue, netToGrossRatio, streamsToRevenue } from "./revenue";
import { buildDecayProfile, projectionMultipliers, retention } from "./decay";
import { computeConcentration, diversificationFromHhi } from "./concentration";
import { computeSeriesStats, detectFlags, momentumScoreFromStats, trackAgeYears } from "./momentum";
import { discountedCashFlow, multipleForQuality, terminalValue } from "./methods";
import { releaseConsistency, scaleScore, stabilityScore } from "./scoring";
import { metric, unavailable, type CatalogSnapshot, type CatalogTrack, type DailyStreamPoint } from "./types";

const NOW = new Date("2026-06-15T00:00:00.000Z");

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function series(days: number, start: number, dailyDrift: number, noise = 0): DailyStreamPoint[] {
  const points: DailyStreamPoint[] = [];
  for (let d = days - 1; d >= 0; d--) {
    const date = new Date(NOW.getTime() - d * 86_400_000).toISOString().slice(0, 10);
    const wobble = noise === 0 ? 1 : 1 + noise * Math.sin(d * 1.7);
    points.push({ date, streams: Math.max(0, Math.round(start * Math.exp(dailyDrift * (days - d)) * wobble)) });
  }
  return points;
}

function track(overrides: Partial<CatalogTrack> & { spotifyId: string }): CatalogTrack {
  return {
    name: `Track ${overrides.spotifyId}`,
    albumId: "album",
    albumName: "Album",
    albumType: "album",
    releaseDate: "2022-01-01",
    releaseDatePrecision: "day",
    durationMs: 200_000,
    popularity: metric(50, "ACTUAL", "test", NOW.toISOString(), 1),
    isrc: null,
    explicit: false,
    availableMarketCount: metric(180, "ACTUAL", "test", NOW.toISOString(), 1),
    dailyStreams: unavailable("no data"),
    totalStreams: unavailable("no data"),
    history: null,
    ...overrides,
  };
}

function withStreams(t: CatalogTrack, daily: number, points?: DailyStreamPoint[]): CatalogTrack {
  return {
    ...t,
    dailyStreams: metric(daily, "ACTUAL", "test-provider", NOW.toISOString(), 0.9),
    history: points ? { points, source: "test-provider", provenance: "ACTUAL", reliability: 0.9 } : null,
  };
}

function snapshot(tracks: CatalogTrack[], containsMockData = false): CatalogSnapshot {
  return {
    artist: {
      spotifyId: "0TnOYISbd1XYRBk9myaseg",
      name: "Test Artist",
      followers: metric(120_000, "ACTUAL", "test", NOW.toISOString(), 1),
      popularity: metric(58, "ACTUAL", "test", NOW.toISOString(), 1),
      monthlyListeners: unavailable("not provided by the Spotify Web API"),
      genres: [],
      imageUrl: null,
      externalUrl: "https://open.spotify.com/artist/0TnOYISbd1XYRBk9myaseg",
      fetchedAt: NOW.toISOString(),
    },
    tracks,
    sources: [
      {
        id: "test",
        label: "Test source",
        kind: "catalog",
        provenance: "ACTUAL",
        fetchedAt: NOW.toISOString(),
        supplies: [],
        missing: [],
        isMock: containsMockData,
      },
    ],
    containsMockData,
    fetchedAt: NOW.toISOString(),
  };
}

const run = (tracks: CatalogTrack[], mutate?: (a: ReturnType<typeof defaultAssumptions>) => void, mock = false) => {
  const assumptions = defaultAssumptions();
  mutate?.(assumptions);
  return runValuation({ snapshot: snapshot(tracks, mock), assumptions, config: DEFAULT_ENGINE_CONFIG, now: NOW });
};

// ---------------------------------------------------------------------------
// Revenue waterfall
// ---------------------------------------------------------------------------

describe("revenue waterfall", () => {
  it("multiplies streams by the per-stream rate to produce gross", () => {
    const r = streamsToRevenue(1_000_000, 0.003, defaultAssumptions().ownership);
    expect(r.gross).toBeCloseTo(3000, 6);
  });

  it("splits gross between master and publishing without losing or creating money", () => {
    const o = defaultAssumptions().ownership;
    const r = grossToRevenue(1000, o);
    expect(r.masterGross + r.publishingGross).toBeCloseTo(1000, 6);
  });

  it("applies commissions and ownership in the documented order", () => {
    const o = { ...defaultAssumptions().ownership, masterOwnership: 0.5, distributionCommission: 0.2, publishingOwnership: 0, publishingAdminFee: 0.1, managementCommission: 0 };
    const r = grossToRevenue(1000, o);
    // master: 1000 * 0.79 * (1 - 0.2) * 0.5 = 316 ; publishing: 0
    expect(r.masterNet).toBeCloseTo(316, 6);
    expect(r.publishingNet).toBeCloseTo(0, 6);
    expect(r.net).toBeCloseTo(316, 6);
  });

  it("applies management commission on top of the other deductions", () => {
    const base = { ...defaultAssumptions().ownership, managementCommission: 0 };
    const withMgmt = { ...base, managementCommission: 0.2 };
    const a = grossToRevenue(1000, base);
    const b = grossToRevenue(1000, withMgmt);
    expect(b.net).toBeCloseTo(a.net * 0.8, 6);
  });

  it("never returns a negative net", () => {
    const o = { ...defaultAssumptions().ownership, distributionCommission: 0.95, publishingAdminFee: 0.95, managementCommission: 0.5 };
    expect(grossToRevenue(100, o).net).toBeGreaterThanOrEqual(0);
  });

  it("netToGrossRatio matches the full waterfall", () => {
    const o = defaultAssumptions().ownership;
    expect(netToGrossRatio(o)).toBeCloseTo(grossToRevenue(1, o).net, 10);
    expect(grossToRevenue(5000, o).net).toBeCloseTo(5000 * netToGrossRatio(o), 6);
  });
});

// ---------------------------------------------------------------------------
// Decay curve
// ---------------------------------------------------------------------------

describe("decay curve", () => {
  const profile = { exponent: 0.9, timescale: 1.1, floor: 0.06 };

  it("starts at 1 for a brand-new track", () => {
    expect(retention(0, profile)).toBeCloseTo(1, 10);
  });

  it("is monotonically decreasing in age", () => {
    let prev = Infinity;
    for (let a = 0; a <= 30; a += 0.5) {
      const r = retention(a, profile);
      expect(r).toBeLessThan(prev);
      prev = r;
    }
  });

  it("never falls below the evergreen floor", () => {
    expect(retention(500, profile)).toBeGreaterThanOrEqual(profile.floor);
  });

  it("decays more slowly for an older track than a new one, relative to today", () => {
    const scenario = defaultAssumptions().scenarios.base;
    const p = buildDecayProfile({ ageYears: null, momentumScore: null, volatility: null, flags: [], artistMomentum: null }, scenario);

    const newTrack = projectionMultipliers(p, 0.2, 10);
    const oldTrack = projectionMultipliers(p, 8, 10);
    // Five years out, the eight-year-old track retains a far larger share of
    // its current rate than the brand-new one does.
    expect(oldTrack[4]).toBeGreaterThan(newTrack[4]);
  });

  it("does not extrapolate a viral spike — it normalises the baseline down", () => {
    const scenario = defaultAssumptions().scenarios.base;
    const spike = buildDecayProfile(
      { ageYears: 0.3, momentumScore: 95, volatility: 0.8, flags: ["VIRAL_SPIKE", "NEW_RELEASE"], artistMomentum: 90 },
      scenario,
    );
    expect(spike.baselineAdjustment).toBeLessThan(1);
    expect(spike.growthOverlay).toBe(0);
  });

  it("gives evergreen tracks a higher floor and gentler exponent", () => {
    const scenario = defaultAssumptions().scenarios.base;
    const plain = buildDecayProfile({ ageYears: 5, momentumScore: 50, volatility: 0.1, flags: [], artistMomentum: null }, scenario);
    const ever = buildDecayProfile({ ageYears: 5, momentumScore: 50, volatility: 0.1, flags: ["EVERGREEN"], artistMomentum: null }, scenario);
    expect(ever.floor).toBeGreaterThan(plain.floor);
    expect(ever.exponent).toBeLessThan(plain.exponent);
  });

  it("bounds the growth overlay by the scenario cap", () => {
    const scenario = defaultAssumptions().scenarios.base;
    const p = buildDecayProfile({ ageYears: 2, momentumScore: 100, volatility: 0.1, flags: [], artistMomentum: 100 }, scenario);
    expect(p.growthOverlay).toBeLessThanOrEqual(scenario.maxGrowthOverlay + 1e-9);
  });

  it("produces horizonYears multipliers, all non-negative", () => {
    const scenario = defaultAssumptions().scenarios.base;
    const p = buildDecayProfile({ ageYears: 1, momentumScore: 30, volatility: 0.2, flags: [], artistMomentum: null }, scenario);
    const m = projectionMultipliers(p, 1, 10);
    expect(m).toHaveLength(10);
    expect(m.every((v) => v >= 0)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Concentration
// ---------------------------------------------------------------------------

describe("concentration", () => {
  const thresholds = DEFAULT_ENGINE_CONFIG.thresholds;

  it("reports insufficient data when nothing is measurable", () => {
    const c = computeConcentration({ streams: [null, null] }, thresholds);
    expect(c.diversificationScore).toBeNull();
    expect(c.riskLabel).toBe("Insufficient data");
  });

  it("scores a single-track catalogue as maximally concentrated", () => {
    const c = computeConcentration({ streams: [10_000] }, thresholds);
    expect(c.top1Percent).toBe(1);
    expect(c.hhi).toBeCloseTo(1, 6);
    expect(c.diversificationScore).toBe(0);
  });

  it("scores an even 20-track catalogue far higher than a one-hit catalogue", () => {
    const even = computeConcentration({ streams: Array.from({ length: 20 }, () => 5_000) }, thresholds);
    const oneHit = computeConcentration({ streams: [95_000, ...Array.from({ length: 19 }, () => 260)] }, thresholds);
    expect(even.diversificationScore!).toBeGreaterThan(oneHit.diversificationScore! + 30);
    expect(oneHit.top1Percent!).toBeGreaterThan(0.9);
  });

  it("computes effective track count as 1/HHI", () => {
    const c = computeConcentration({ streams: [100, 100, 100, 100] }, thresholds);
    expect(c.effectiveTrackCount).toBeCloseTo(4, 6);
  });

  it("counts only tracks above the meaningful threshold", () => {
    const c = computeConcentration({ streams: [5000, 500, 50, 5] }, thresholds);
    expect(c.meaningfulTrackCount).toBe(2); // 5000 and 500 clear 100/day
  });

  it("diversificationFromHhi is bounded to 0-100", () => {
    for (const n of [1, 2, 5, 50]) {
      for (const hhi of [1 / n, 0.5, 0.99, 1]) {
        const s = diversificationFromHhi(hhi, n);
        expect(s).toBeGreaterThanOrEqual(0);
        expect(s).toBeLessThanOrEqual(100);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Momentum
// ---------------------------------------------------------------------------

describe("momentum", () => {
  const thresholds = DEFAULT_ENGINE_CONFIG.thresholds;

  it("returns nulls with no history rather than a fabricated trend", () => {
    const stats = computeSeriesStats(null);
    expect(stats.days).toBe(0);
    expect(stats.shortTermTrend).toBeNull();
    expect(momentumScoreFromStats(stats, thresholds)).toBeNull();
  });

  it("refuses to score a series shorter than the minimum window", () => {
    const stats = computeSeriesStats(series(5, 1000, 0));
    expect(momentumScoreFromStats(stats, thresholds)).toBeNull();
  });

  it("scores a rising series above 50 and a falling series below", () => {
    const rising = momentumScoreFromStats(computeSeriesStats(series(120, 1000, 0.006)), thresholds);
    const falling = momentumScoreFromStats(computeSeriesStats(series(120, 1000, -0.006)), thresholds);
    expect(rising).toBeGreaterThan(55);
    expect(falling).toBeLessThan(45);
  });

  it("scores a flat series near neutral", () => {
    const flat = momentumScoreFromStats(computeSeriesStats(series(120, 1000, 0)), thresholds);
    expect(flat).toBeGreaterThan(44);
    expect(flat).toBeLessThan(56);
  });

  it("sorts unsorted input before computing windows", () => {
    const ordered = series(90, 1000, 0.004);
    const shuffled = [...ordered].reverse();
    expect(computeSeriesStats(shuffled).sevenDayAverage).toBeCloseTo(computeSeriesStats(ordered).sevenDayAverage!, 6);
  });

  it("computes track age from a release date, and null from a missing one", () => {
    expect(trackAgeYears("2024-06-15", NOW)).toBeCloseTo(2, 1);
    expect(trackAgeYears(null, NOW)).toBeNull();
    expect(trackAgeYears("not-a-date", NOW)).toBeNull();
  });

  it("treats a year-only release date as mid-year rather than failing", () => {
    expect(trackAgeYears("2020", NOW)).toBeGreaterThan(5.5);
  });

  it("clamps a future release date to zero rather than a negative age", () => {
    expect(trackAgeYears("2030-01-01", NOW)).toBe(0);
  });

  it("flags a young track spiking above its 90-day base as a viral spike", () => {
    const points = [...series(90, 500, 0), ...series(7, 4000, 0)];
    const stats = computeSeriesStats(points);
    const flags = detectFlags({ ageYears: 0.4, dailyStreams: 4000, stats, popularity: 60, hasRealStreamData: true }, thresholds);
    expect(flags).toContain("VIRAL_SPIKE");
  });

  it("flags an old, still-performing track as evergreen", () => {
    const stats = computeSeriesStats(series(120, 3000, 0));
    const flags = detectFlags({ ageYears: 6, dailyStreams: 3000, stats, popularity: 55, hasRealStreamData: true }, thresholds);
    expect(flags).toContain("EVERGREEN");
    expect(flags).not.toContain("VIRAL_SPIKE");
  });

  it("flags missing data", () => {
    const flags = detectFlags(
      { ageYears: 3, dailyStreams: 100, stats: computeSeriesStats(null), popularity: 40, hasRealStreamData: false },
      thresholds,
    );
    expect(flags).toContain("LOW_DATA");
  });
});

// ---------------------------------------------------------------------------
// Methods
// ---------------------------------------------------------------------------

describe("valuation methods", () => {
  it("discounts future cash flows below their nominal sum", () => {
    const flows = [1000, 1000, 1000];
    const { pv } = discountedCashFlow(flows, 0.12);
    expect(pv).toBeLessThan(3000);
    expect(pv).toBeGreaterThan(2000);
  });

  it("returns the undiscounted sum at a zero discount rate", () => {
    const { pv } = discountedCashFlow([100, 100], 0);
    expect(pv).toBeCloseTo(200, 6);
  });

  it("returns zero terminal value when disabled", () => {
    expect(terminalValue(1000, 0.12, -0.1, 10, false)).toBe(0);
  });

  it("returns a positive, bounded terminal value when enabled", () => {
    const tv = terminalValue(1000, 0.12, -0.1, 10, true);
    expect(tv).toBeGreaterThan(0);
    // 1000 * 0.9 / 0.22 = 4090, discounted 10 years at 12% ≈ 1317
    expect(tv).toBeLessThan(2000);
  });

  it("guards against an unstable terminal value when the discount rate is below the decline rate", () => {
    expect(terminalValue(1000, 0.01, -0.001, 10, true)).toBeGreaterThanOrEqual(0);
    expect(Number.isFinite(terminalValue(1000, 0.01, -0.001, 10, true))).toBe(true);
  });

  it("selects a higher multiple for a higher quality score", () => {
    const bands = DEFAULT_ENGINE_CONFIG.multipleBands;
    const low = multipleForQuality(20, bands, 1).multiple;
    const mid = multipleForQuality(50, bands, 1).multiple;
    const high = multipleForQuality(90, bands, 1).multiple;
    expect(low).toBeLessThan(mid);
    expect(mid).toBeLessThan(high);
  });

  it("interpolates within a band rather than stepping", () => {
    const bands = DEFAULT_ENGINE_CONFIG.multipleBands;
    expect(multipleForQuality(79, bands, 1).multiple).toBeGreaterThan(multipleForQuality(61, bands, 1).multiple);
  });

  it("uses the most conservative multiple when quality is unknown", () => {
    const bands = DEFAULT_ENGINE_CONFIG.multipleBands;
    expect(multipleForQuality(null, bands, 1).multiple).toBe(bands[0].low);
  });
});

// ---------------------------------------------------------------------------
// Scoring helpers
// ---------------------------------------------------------------------------

describe("scoring helpers", () => {
  it("scales revenue logarithmically and clamps at both ends", () => {
    expect(scaleScore(null)).toBeNull();
    expect(scaleScore(0)).toBe(0);
    expect(scaleScore(1)).toBe(0);
    expect(scaleScore(50_000_000)).toBe(100);
    expect(scaleScore(100_000)!).toBeGreaterThan(scaleScore(10_000)!);
  });

  it("maps volatility to stability", () => {
    expect(stabilityScore(null)).toBeNull();
    expect(stabilityScore(0)).toBe(100);
    expect(stabilityScore(1)).toBe(0);
    expect(stabilityScore(2)).toBe(0);
  });

  it("needs at least three dated releases spanning a year to judge consistency", () => {
    expect(releaseConsistency([])).toBeNull();
    expect(releaseConsistency([2020, 2021])).toBeNull();
    expect(releaseConsistency([2020, 2020, 2020])).toBeNull();
    const steady = releaseConsistency([2020, 2021, 2022, 2023, 2024])!;
    const gappy = releaseConsistency([2010, 2011, 2024])!;
    expect(steady).toBeGreaterThan(gappy);
  });
});

// ---------------------------------------------------------------------------
// End-to-end engine behaviour
// ---------------------------------------------------------------------------

describe("runValuation", () => {
  const growing = [
    withStreams(track({ spotifyId: "a", releaseDate: "2023-03-01" }), 25_000, series(120, 22_000, 0.0015)),
    withStreams(track({ spotifyId: "b", releaseDate: "2022-06-01" }), 9_000, series(120, 8_800, 0.0008)),
    withStreams(track({ spotifyId: "c", releaseDate: "2021-01-01" }), 4_000, series(120, 4_000, 0.0002)),
    withStreams(track({ spotifyId: "d", releaseDate: "2020-05-01" }), 1_500, series(120, 1_500, -0.0002)),
  ];

  it("produces a low ≤ base ≤ high range", () => {
    const r = run(growing);
    expect(r.headline.low).toBeLessThanOrEqual(r.headline.base);
    expect(r.headline.base).toBeLessThanOrEqual(r.headline.high);
    expect(r.headline.low).toBeGreaterThan(0);
  });

  it("keeps every headline figure finite and non-negative", () => {
    const r = run(growing);
    for (const v of [r.headline.low, r.headline.base, r.headline.high, r.grossCatalogValue.base, r.masterRightsValue.base, r.publishingRightsValue.base]) {
      expect(Number.isFinite(v)).toBe(true);
      expect(v).toBeGreaterThanOrEqual(0);
    }
  });

  it("splits gross value into master and publishing that sum back to gross", () => {
    const r = run(growing);
    expect(r.masterRightsValue.base + r.publishingRightsValue.base).toBeCloseTo(r.grossCatalogValue.base, 4);
  });

  it("values a partly-owned catalogue below a fully-owned one", () => {
    const full = run(growing);
    const half = run(growing, (a) => {
      a.ownership.masterOwnership = 0.5;
      a.ownership.publishingOwnership = 0.5;
    });
    expect(half.headline.base).toBeLessThan(full.headline.base);
    // Gross is a property of the catalogue, not of who owns it.
    expect(half.grossCatalogValue.base).toBeCloseTo(full.grossCatalogValue.base, 2);
  });

  it("deducts an unrecouped advance and floors the result at zero", () => {
    const withAdvance = run(growing, (a) => {
      a.ownership.unrecoupedAdvance = 1e12;
    });
    expect(withAdvance.headline.base).toBe(0);
    expect(withAdvance.headline.low).toBe(0);
  });

  it("track values sum to the catalogue value in each scenario", () => {
    const r = run(growing);
    const sumBase = r.tracks.reduce((a, t) => a + (t.valueBase ?? 0), 0);
    const sumLow = r.tracks.reduce((a, t) => a + (t.valueLow ?? 0), 0);
    const sumHigh = r.tracks.reduce((a, t) => a + (t.valueHigh ?? 0), 0);
    expect(sumBase).toBeCloseTo(r.scenarios.base.hybridValue, 2);
    expect(sumLow).toBeCloseTo(r.scenarios.conservative.hybridValue, 2);
    expect(sumHigh).toBeCloseTo(r.scenarios.optimistic.hybridValue, 2);
  });

  it("values a growing catalogue above an identical declining one", () => {
    const declining = growing.map((t, i) =>
      withStreams(t, t.dailyStreams.value!, series(120, t.dailyStreams.value! * 1.4, -0.004 - i * 0.0002)),
    );
    const up = run(growing);
    const down = run(declining);
    // Compare per unit of current run rate, since the declining fixture starts higher.
    const upPerStream = up.headline.base / up.streams.daily!;
    const downPerStream = down.headline.base / down.streams.daily!;
    expect(upPerStream).toBeGreaterThan(downPerStream);
  });

  it("scales revenue linearly with the per-stream assumption", () => {
    const a = run(growing, (x) => {
      x.scenarios.base.revenuePerStream = 0.003;
    });
    const b = run(growing, (x) => {
      x.scenarios.base.revenuePerStream = 0.006;
    });
    expect(b.scenarios.base.annualGrossRevenue).toBeCloseTo(a.scenarios.base.annualGrossRevenue * 2, 4);
  });

  it("produces a lower value at a higher discount rate", () => {
    const low = run(growing, (a) => {
      a.scenarios.base.discountRate = 0.08;
    });
    const high = run(growing, (a) => {
      a.scenarios.base.discountRate = 0.25;
    });
    expect(high.scenarios.base.discountedValue).toBeLessThan(low.scenarios.base.discountedValue);
  });

  it("caps confidence when stream figures are modelled rather than observed", () => {
    const estimated = growing.map((t) => ({
      ...t,
      dailyStreams: metric(t.dailyStreams.value, "ESTIMATED", "popularity model", NOW.toISOString(), 0.35),
      history: null,
    }));
    const r = run(estimated);
    expect(r.headline.confidence).toBeLessThanOrEqual(DEFAULT_ENGINE_CONFIG.thresholds.estimatedDataConfidenceCap * 100);
    expect(r.streams.dailyProvenance).toBe("ESTIMATED");
  });

  it("caps confidence hard for mock data and warns about it", () => {
    const r = run(growing, undefined, true);
    expect(r.headline.confidence).toBeLessThanOrEqual(30);
    expect(r.containsMockData).toBe(true);
    expect(r.warnings.some((w) => /synthetic/i.test(w))).toBe(true);
  });

  it("excludes tracks with no stream figure and says so", () => {
    const mixed = [...growing, track({ spotifyId: "z", popularity: unavailable("none") })];
    const r = run(mixed);
    expect(r.catalogSize).toBe(5);
    expect(r.excludedTrackCount).toBe(1);
    expect(r.streams.coverage).toBeCloseTo(4 / 5, 6);
    expect(r.warnings.some((w) => /excluded/i.test(w))).toBe(true);
    const excluded = r.tracks.find((t) => t.trackId === "z")!;
    expect(excluded.valueBase).toBeNull();
    expect(excluded.dailyStreams).toBeNull();
  });

  it("handles an empty catalogue without throwing or inventing figures", () => {
    const r = run([]);
    expect(r.catalogSize).toBe(0);
    expect(r.streams.daily).toBeNull();
    expect(r.revenue.annualGross).toBeNull();
    expect(r.headline.base).toBe(0);
    expect(r.concentration.riskLabel).toBe("Insufficient data");
    expect(r.quality.score).not.toBeUndefined();
  });

  it("handles a catalogue where every track is dormant", () => {
    const dormant = [withStreams(track({ spotifyId: "q" }), 0), withStreams(track({ spotifyId: "w" }), 0)];
    const r = run(dormant);
    expect(Number.isFinite(r.headline.base)).toBe(true);
    expect(r.headline.base).toBeGreaterThanOrEqual(0);
  });

  it("reports momentum as insufficient data when no history exists", () => {
    const noHistory = growing.map((t) => ({ ...t, history: null }));
    const r = run(noHistory);
    expect(r.momentum.score).toBeNull();
    expect(r.momentum.label).toBe("Insufficient data");
    expect(r.momentum.historyDays).toBeNull();
    expect(r.risks.some((x) => /historical/i.test(x.label))).toBe(true);
  });

  it("does not extrapolate a spike into the ten-year projection", () => {
    const spiky = withStreams(
      track({ spotifyId: "spike", releaseDate: "2026-03-01" }),
      50_000,
      [...series(90, 2_000, 0), ...series(7, 50_000, 0)],
    );
    const r = run([spiky]);
    const t = r.tracks[0];
    expect(t.flags).toContain("VIRAL_SPIKE");
    // Year-1 streams must sit well below a naive 50k × 365 extrapolation.
    expect(t.annualStreams!).toBeLessThan(50_000 * 365);
  });

  it("keeps a single-track catalogue's concentration risk high", () => {
    const r = run([growing[0]]);
    expect(r.concentration.top1Percent).toBe(1);
    expect(r.concentration.diversificationScore).toBe(0);
    expect(r.risks.some((x) => /one track/i.test(x.label))).toBe(true);
  });

  it("respects a changed projection horizon", () => {
    const five = run(growing, (a) => {
      a.horizonYears = 5;
    });
    expect(five.scenarios.base.projection).toHaveLength(5);
    expect(five.tracks[0].projection).toHaveLength(5);
    const ten = run(growing);
    expect(five.scenarios.base.tenYearNetRevenue).toBeLessThan(ten.scenarios.base.tenYearNetRevenue);
  });

  it("increases value when residual value is switched on", () => {
    const without = run(growing);
    const withTv = run(growing, (a) => {
      a.includeTerminalValue = true;
    });
    expect(withTv.scenarios.base.discountedValue).toBeGreaterThan(without.scenarios.base.discountedValue);
    expect(without.scenarios.base.terminalValue).toBe(0);
  });

  it("produces a multi-platform view only when other-DSP revenue is supplied", () => {
    expect(run(growing).multiPlatform).toBeNull();
    const multi = run(growing, (a) => {
      a.otherDsp.appleMusic = 500;
      a.otherDsp.youtube = 300;
    });
    expect(multi.multiPlatform).not.toBeNull();
    expect(multi.multiPlatform!.otherMonthlyGross).toBe(800);
    expect(multi.multiPlatform!.value.base).toBeGreaterThan(multi.headline.base);
  });

  it("normalises hybrid weights so they need not sum to one", () => {
    const a = run(growing, (x) => {
      x.hybridWeights = { dcf: 1, multiple: 1, velocity: 1 };
    });
    const b = run(growing, (x) => {
      x.hybridWeights = { dcf: 10, multiple: 10, velocity: 10 };
    });
    expect(a.headline.base).toBeCloseTo(b.headline.base, 4);
  });

  it("falls back to equal weights when all weights are zero", () => {
    const r = run(growing, (x) => {
      x.hybridWeights = { dcf: 0, multiple: 0, velocity: 0 };
    });
    expect(Number.isFinite(r.headline.base)).toBe(true);
    expect(r.headline.base).toBeGreaterThan(0);
  });

  it("builds a complete methodology audit trail", () => {
    const r = run(growing);
    expect(r.methodology.length).toBeGreaterThanOrEqual(8);
    expect(r.methodology[0].formula).toContain("revenuePerStream");
    for (const step of r.methodology) {
      expect(step.output.value).toBeTruthy();
      expect(step.title.length).toBeGreaterThan(3);
    }
  });

  it("aggregates a catalogue-level daily series for charting", () => {
    const r = run(growing);
    expect(r.dailySeries.length).toBeGreaterThan(60);
    expect(r.dailySeriesTrackCount).toBe(4);
    const first = r.dailySeries[0];
    const last = r.dailySeries[r.dailySeries.length - 1];
    expect(first.date < last.date).toBe(true);
  });

  it("buckets the catalogue by age with shares summing to 1", () => {
    const r = run(growing);
    const total = r.ageDistribution.reduce((a, b) => a + (b.streamShare ?? 0), 0);
    expect(total).toBeCloseTo(1, 6);
    expect(r.ageDistribution.reduce((a, b) => a + b.trackCount, 0)).toBe(4);
  });

  it("survives a track with no release date", () => {
    const undated = [withStreams(track({ spotifyId: "u", releaseDate: null, releaseDatePrecision: "unknown" }), 5000, series(60, 5000, 0))];
    const r = run(undated);
    expect(Number.isFinite(r.headline.base)).toBe(true);
    expect(r.tracks[0].ageYears).toBeNull();
    expect(r.ageDistribution.some((b) => b.bucket === "Unknown")).toBe(true);
  });

  it("survives extreme stream counts without overflowing", () => {
    const huge = [withStreams(track({ spotifyId: "h" }), 50_000_000, series(120, 50_000_000, 0))];
    const r = run(huge);
    expect(Number.isFinite(r.headline.base)).toBe(true);
    expect(r.headline.base).toBeGreaterThan(0);
    expect(r.headline.base).toBeLessThan(1e15);
  });

  it("is deterministic — the same input yields the same output", () => {
    const a = run(growing);
    const b = run(growing);
    expect(a.headline).toEqual(b.headline);
    expect(a.tracks.map((t) => t.valueBase)).toEqual(b.tracks.map((t) => t.valueBase));
  });

  it("prefers the 30-day average over a noisy single-day figure", () => {
    // Same 30-day average, wildly different last observation.
    const stable = withStreams(track({ spotifyId: "s1" }), 999_999, series(120, 10_000, 0));
    const r = run([stable]);
    // The projection must follow the ~10k series, not the 999,999 point value.
    expect(r.tracks[0].annualStreams!).toBeLessThan(10_000 * 365.25 * 1.5);
  });
});

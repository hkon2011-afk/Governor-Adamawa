/**
 * Core domain types for the CatalogValue valuation engine.
 *
 * Design rule that governs this whole file: every numeric metric that leaves
 * the engine carries provenance. A number is either something a data source
 * actually reported (ACTUAL), something the engine derived from other data
 * under a stated model (ESTIMATED), or something the engine projects into the
 * future (PROJECTED). Anything we cannot obtain is `null` + UNAVAILABLE — never
 * a fabricated figure.
 */

export type Provenance = "ACTUAL" | "ESTIMATED" | "PROJECTED" | "USER_PROVIDED" | "UNAVAILABLE";

/** A single metric with its provenance, source and timestamp. */
export interface Metric<T = number> {
  value: T | null;
  provenance: Provenance;
  /** Human-readable source, e.g. "Spotify Web API", "Spotify for Artists CSV". */
  source: string;
  /** ISO-8601 timestamp of when the underlying observation was made/fetched. */
  observedAt: string | null;
  /** 0-1. How much weight downstream logic should place on this value. */
  reliability: number;
  /** Optional explanation shown in the UI tooltip. */
  note?: string;
}

export function metric<T>(
  value: T | null,
  provenance: Provenance,
  source: string,
  observedAt: string | null,
  reliability: number,
  note?: string,
): Metric<T> {
  return { value, provenance, source, observedAt, reliability, note };
}

export function unavailable<T = number>(reason: string): Metric<T> {
  return {
    value: null,
    provenance: "UNAVAILABLE",
    source: "—",
    observedAt: null,
    reliability: 0,
    note: reason,
  };
}

// ---------------------------------------------------------------------------
// Catalogue input shapes (produced by the data-provider layer)
// ---------------------------------------------------------------------------

export interface ArtistProfile {
  spotifyId: string;
  name: string;
  /** Spotify Web API: followers.total — ACTUAL when the API is used. */
  followers: Metric<number>;
  /** Spotify Web API: 0-100 artist popularity index — ACTUAL. */
  popularity: Metric<number>;
  /**
   * NOT provided by the Spotify Web API. Only populated when a licensed
   * streaming-data provider or a user upload supplies it.
   */
  monthlyListeners: Metric<number>;
  genres: string[];
  imageUrl: string | null;
  externalUrl: string;
  /** ISO timestamp this profile snapshot was fetched. */
  fetchedAt: string;
}

/** A daily observation of a track's streams. */
export interface DailyStreamPoint {
  /** ISO date, YYYY-MM-DD. */
  date: string;
  streams: number;
}

export interface TrackStreamHistory {
  points: DailyStreamPoint[];
  source: string;
  provenance: Provenance;
  reliability: number;
}

export interface CatalogTrack {
  spotifyId: string;
  name: string;
  albumId: string | null;
  albumName: string | null;
  albumType: "album" | "single" | "compilation" | "unknown";
  /** ISO date (may be year- or month-precision — see releaseDatePrecision). */
  releaseDate: string | null;
  releaseDatePrecision: "day" | "month" | "year" | "unknown";
  durationMs: number | null;
  /** Spotify Web API: 0-100 track popularity — ACTUAL when API is used. */
  popularity: Metric<number>;
  isrc: string | null;
  explicit: boolean;
  availableMarketCount: Metric<number>;
  /**
   * Current daily streams. ACTUAL only when a streaming-data provider or a
   * Spotify for Artists export supplies it; otherwise ESTIMATED from the
   * popularity model, or UNAVAILABLE.
   */
  dailyStreams: Metric<number>;
  /** Lifetime streams to date, when a source provides it. */
  totalStreams: Metric<number>;
  /** Daily series used for momentum/volatility. Empty when unavailable. */
  history: TrackStreamHistory | null;
}

export interface CatalogSnapshot {
  artist: ArtistProfile;
  tracks: CatalogTrack[];
  /** Provider identifiers actually used, for the data-freshness panel. */
  sources: DataSourceRecord[];
  /** True when any part of this snapshot is synthetic development data. */
  containsMockData: boolean;
  fetchedAt: string;
}

export interface DataSourceRecord {
  id: string;
  label: string;
  kind: "catalog" | "streaming-history" | "market" | "social";
  provenance: Provenance;
  fetchedAt: string;
  /** Metrics this source was able to supply. */
  supplies: string[];
  /** Metrics this source cannot supply, surfaced honestly in the UI. */
  missing: string[];
  isMock: boolean;
}

// ---------------------------------------------------------------------------
// Assumptions
// ---------------------------------------------------------------------------

export type ScenarioName = "conservative" | "base" | "optimistic";

/** Per-scenario economic + curve assumptions. */
export interface ScenarioAssumptions {
  /**
   * All-in rights-holder revenue per Spotify stream, in USD. This is an
   * assumption, not a Spotify rate card — Spotify pays a pro-rata share of a
   * revenue pool, so realised per-stream revenue varies by territory, plan
   * mix, and the contracts between the rights holder and their distributor.
   */
  revenuePerStream: number;
  /** Annual discount rate applied to projected cash flows. */
  discountRate: number;
  /** Decay curve exponent: higher = faster decline. */
  decayExponent: number;
  /** Decay timescale in years. */
  decayTimescale: number;
  /** Long-run share of debut-year run rate that persists (evergreen floor). */
  evergreenFloor: number;
  /** Cap on the near-term growth overlay derived from momentum (e.g. 0.6 = +60%). */
  maxGrowthOverlay: number;
  /** Haircut applied to run rates that look like a short-lived viral spike. */
  spikeNormalisation: number;
  /** Multiplier applied to the quality-derived revenue multiple. */
  multipleAdjustment: number;
}

/** Ownership + deal terms. Defaults are deliberately neutral, never 100%. */
export interface OwnershipAssumptions {
  /**
   * Split of the all-in per-stream rights-holder revenue between the master
   * (recording) side and the publishing (composition) side. Must sum to 1.
   */
  masterRevenueShare: number;
  publishingRevenueShare: number;

  /** 0-1. Share of the master rights the valuation subject owns. */
  masterOwnership: number;
  /** 0-1. Share of the publishing rights the valuation subject owns. */
  publishingOwnership: number;

  /** 0-1. Distributor/label commission taken off master revenue. */
  distributionCommission: number;
  /** 0-1. Publishing administration fee taken off publishing revenue. */
  publishingAdminFee: number;
  /** 0-1. Management commission. */
  managementCommission: number;
  /** Whether management commission applies after distribution/admin fees. */
  managementAppliesToNet: boolean;

  /**
   * Unrecouped advance / existing catalogue sale proceeds already taken, in
   * USD. Subtracted from the owner's economic interest (floored at zero).
   */
  unrecoupedAdvance: number;
}

/** Optional user-supplied revenue from platforms other than Spotify. */
export interface OtherDspInput {
  /** Monthly USD revenue, as reported by the user. */
  appleMusic: number | null;
  youtube: number | null;
  amazonMusic: number | null;
  deezer: number | null;
  tidal: number | null;
  tiktok: number | null;
  otherDsps: number | null;
  /** Publishing revenue collected outside the DSP split (PROs, sync, etc.). */
  publishing: number | null;
}

export interface ValuationAssumptions {
  scenarios: Record<ScenarioName, ScenarioAssumptions>;
  ownership: OwnershipAssumptions;
  otherDsp: OtherDspInput;
  /** Projection horizon in whole years. */
  horizonYears: number;
  /** Include a residual (terminal) value beyond the explicit horizon. */
  includeTerminalValue: boolean;
  /** Perpetual decline rate used for the residual value, e.g. -0.10. */
  terminalDeclineRate: number;
  /** Weights for the hybrid valuation. Normalised before use. */
  hybridWeights: { dcf: number; multiple: number; velocity: number };
  /** Quality-score → revenue-multiple bands. */
  multipleBands: MultipleBand[];
  /** Weights used to build the catalogue quality score. Normalised before use. */
  qualityWeights: QualityWeights;
}

export interface MultipleBand {
  /** Inclusive lower bound of the quality score for this band. */
  minQuality: number;
  low: number;
  high: number;
  label: string;
}

export interface QualityWeights {
  scale: number;
  diversification: number;
  momentum: number;
  stability: number;
  evergreen: number;
  depth: number;
  releaseConsistency: number;
  dataQuality: number;
}

// ---------------------------------------------------------------------------
// Engine output
// ---------------------------------------------------------------------------

export interface YearProjection {
  year: number;
  /** Calendar year label for charts. */
  label: string;
  streams: number;
  grossRevenue: number;
  netRevenue: number;
  discountFactor: number;
  presentValue: number;
}

export interface TrackValuation {
  trackId: string;
  name: string;
  releaseDate: string | null;
  ageYears: number | null;
  popularity: number | null;
  /** Provenance of the daily-stream figure driving this track's valuation. */
  streamsProvenance: Provenance;
  dailyStreams: number | null;
  sevenDayAverage: number | null;
  thirtyDayAverage: number | null;
  ninetyDayAverage: number | null;
  monthlyStreams: number | null;
  annualStreams: number | null;
  fiveYearStreams: number | null;
  tenYearStreams: number | null;
  annualGrossRevenue: number | null;
  annualNetRevenue: number | null;
  tenYearGrossRevenue: number | null;
  tenYearNetRevenue: number | null;
  /** Present value of this track's net cash flows, base scenario. */
  valueBase: number | null;
  valueLow: number | null;
  valueHigh: number | null;
  momentumScore: number | null;
  momentumLabel: MomentumLabel;
  valueScore: number | null;
  confidence: number;
  /** Share of total catalogue streams. */
  streamShare: number | null;
  flags: TrackFlag[];
  decayProfile: { exponent: number; timescale: number; floor: number; growthOverlay: number };
  projection: YearProjection[];
  /** Last 30 observed daily values, for the in-table sparkline. Empty when none. */
  recentSeries: number[];
}

export type MomentumLabel =
  | "Accelerating"
  | "Growing"
  | "Stable"
  | "Declining"
  | "Falling sharply"
  | "Insufficient data";

export type TrackFlag =
  | "EVERGREEN"
  | "NEW_RELEASE"
  | "VIRAL_SPIKE"
  | "SEASONAL"
  | "HIGH_VOLATILITY"
  | "LOW_DATA"
  | "DORMANT"
  | "ACCELERATING";

export interface ConcentrationMetrics {
  top1Percent: number | null;
  top5Percent: number | null;
  top10Percent: number | null;
  /** Share of tracks above the "meaningful revenue" daily-stream threshold. */
  meaningfulTrackPercent: number | null;
  meaningfulTrackCount: number | null;
  /** Herfindahl-Hirschman Index of stream shares, 0-1. */
  hhi: number | null;
  /** 1/HHI — the "effective number" of revenue-generating tracks. */
  effectiveTrackCount: number | null;
  diversificationScore: number | null;
  riskLabel: "Low" | "Moderate" | "Elevated" | "High" | "Insufficient data";
}

export interface ScoreBreakdownItem {
  key: string;
  label: string;
  score: number | null;
  weight: number;
  /** Explanation of how this sub-score was produced. */
  detail: string;
}

export interface ScoreResult {
  score: number | null;
  breakdown: ScoreBreakdownItem[];
  /** Sub-scores that could not be computed from available data. */
  unavailable: string[];
}

export interface MethodResult {
  method: "dcf" | "multiple" | "velocity";
  label: string;
  value: number;
  weight: number;
  explanation: string;
  inputs: Record<string, number | string>;
}

export interface ScenarioResult {
  scenario: ScenarioName;
  assumptions: ScenarioAssumptions;
  annualStreams: number;
  annualGrossRevenue: number;
  annualNetRevenue: number;
  tenYearGrossRevenue: number;
  tenYearNetRevenue: number;
  discountedValue: number;
  terminalValue: number;
  multipleValue: number;
  velocityValue: number;
  appliedMultiple: number;
  hybridValue: number;
  methods: MethodResult[];
  projection: YearProjection[];
}

export interface ValuationDriver {
  label: string;
  detail: string;
  /** Positive = increases value; negative = reduces value. */
  impact: "positive" | "negative";
  /** Rough magnitude 1-3 for UI emphasis. */
  magnitude: 1 | 2 | 3;
}

export interface ValuationResult {
  id: string;
  createdAt: string;
  artist: ArtistProfile;
  /** Number of tracks the valuation covers. */
  catalogSize: number;
  /** Tracks excluded because no usable stream figure existed. */
  excludedTrackCount: number;

  headline: {
    low: number;
    base: number;
    high: number;
    confidence: number;
    currency: "USD";
  };

  /** Gross (100% of rights) versus the owner's net economic interest. */
  grossCatalogValue: { low: number; base: number; high: number };
  masterRightsValue: { low: number; base: number; high: number };
  publishingRightsValue: { low: number; base: number; high: number };
  ownerEconomicInterest: { low: number; base: number; high: number };

  revenue: {
    dailyGross: number | null;
    monthlyGross: number | null;
    annualGross: number | null;
    annualNet: number | null;
    tenYearGross: number | null;
    tenYearNet: number | null;
  };

  streams: {
    daily: number | null;
    dailyProvenance: Provenance;
    monthly: number | null;
    annual: number | null;
    tenYear: number | null;
    /** Coverage: share of tracks with a usable stream figure. */
    coverage: number;
  };

  scenarios: Record<ScenarioName, ScenarioResult>;
  tracks: TrackValuation[];
  concentration: ConcentrationMetrics;
  momentum: ScoreResult & { label: MomentumLabel; historyDays: number | null };
  quality: ScoreResult;
  confidence: ScoreResult;
  drivers: ValuationDriver[];
  risks: ValuationDriver[];
  assumptions: ValuationAssumptions;
  sources: DataSourceRecord[];
  /** Multi-platform view, present only when the user supplied other-DSP data. */
  multiPlatform: MultiPlatformResult | null;
  /** Human-readable audit trail of the calculation. */
  methodology: MethodologyStep[];
  warnings: string[];
  containsMockData: boolean;
  ageDistribution: { bucket: string; trackCount: number; streamShare: number | null }[];
  /**
   * Catalogue-level observed daily series, summed across every track that has
   * history. Empty when no source supplied a daily series — the UI then says so
   * rather than drawing an empty axis.
   */
  dailySeries: DailyStreamPoint[];
  /** How many tracks contributed to `dailySeries`. */
  dailySeriesTrackCount: number;
}

export interface MultiPlatformResult {
  /** Monthly USD figures the user entered, echoed back. */
  inputs: OtherDspInput;
  spotifyMonthlyGross: number | null;
  otherMonthlyGross: number;
  totalMonthlyGross: number;
  totalAnnualGross: number;
  /** Spotify's share of the total, useful context for the user. */
  spotifyShareOfTotal: number | null;
  /**
   * Catalogue value scaled by the total-digital / Spotify-only ratio. Uses the
   * same curve as the Spotify projection because we have no independent decay
   * data for other platforms — stated explicitly in the UI.
   */
  value: { low: number; base: number; high: number };
  note: string;
}

export interface MethodologyStep {
  step: number;
  title: string;
  formula: string;
  inputs: { label: string; value: string }[];
  output: { label: string; value: string };
  note?: string;
}
